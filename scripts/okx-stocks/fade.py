"""Fade the opening-level break (follow-up to open4.py, 19 Nov 2026: the raw break lost -0.26R t-7.2 n2017).
Rules fixed before running, same levels/triggers as open4 (no wait, no cloud filter, first touch of the day):
 F1 fade the touch: enter against the break (at the trigger bar's close; at-the-touch run pessimistic and
    optimistic as bounds, see open4), target = the 9:30 open,
    stop = where the breakout would have taken profit (25% into the next level).
 F2 failed breakout: after the touch, a 5m close back inside the opening level within 6 bars; enter at the next
    open against the break, stop = extreme since the touch (+0.05%), target = the 9:30 open.
Both: breakeven at halfway from the next bar, flat 16:00 ET, 0.05% fee per side, same-bar stop+target = stop.
Excess = trade return minus the equal-weight 20-name move over the same minutes in the trade's direction.
Also re-scores open4's 4-step trades and raw breaks against the same drift control."""
import glob, os
import numpy as np
from open4 import load, setup, sim, DIR, day_trades


def universe(data):
    """Equal-weight log index of the 20 names on the 5m grid: avg 5m log return of names that traded that bar."""
    rets = {}
    for d in data.values():
        r = np.diff(np.log(d['c']))
        for tt, x in zip(d['t'][1:], r):
            a = rets.setdefault(int(tt), [0.0, 0])
            a[0] += x
            a[1] += 1
    ts = np.array(sorted(rets))
    lvl = np.cumsum([rets[x][0] / rets[x][1] for x in ts])
    return ts, lvl


def mkt_move(U, t0, t1):
    ts, lvl = U
    i0 = max(np.searchsorted(ts, t0, 'right') - 1, 0)   # index level at the bar before entry closes ~ entry
    i1 = max(np.searchsorted(ts, t1, 'right') - 1, 0)
    return np.exp(lvl[i1] - lvl[i0]) - 1


def fades(sym, d, f1_entry='close'):
    t, o, h, l, c = d['t'], d['o'], d['h'], d['l'], d['c']
    f1, f2 = [], []
    for day, idx in d['days']:
        su = setup(d, idx)
        if su is None:
            continue
        p0, U, D, tgt_up, tgt_dn = su
        i0, last = idx[0], idx[-1]
        for k in range(i0, last):
            if t[k] >= d['noon'][day]:
                break
            up, dn = h[k] >= U, l[k] <= D
            if up and dn:
                break
            if not (up or dn):
                continue
            b = 1 if up else -1          # break direction; fades go -b
            edge = U if up else D
            # F1: fade the touch, stop where the breakout would have paid
            st = tgt_up if up else tgt_dn
            if f1_entry == 'close':
                e, k0, mode = c[k], k + 1, 'full'
            else:
                e, k0, mode = (max(o[k], U) if up else min(o[k], D)), k, f1_entry
            if -b * (p0 - e) > 0 and b * (st - e) > 0:
                f1.append({'sym': sym, 'day': str(day), **sim(d, k0, -b, e, st, p0, last, mode)})
            # F2: close back inside within 6 bars, enter next open
            ext = h[k] if up else l[k]
            for m in range(k, min(k + 6, last)):
                ext = max(ext, h[m]) if up else min(ext, l[m])
                if (c[m] < edge) if up else (c[m] > edge):
                    e2 = o[m + 1]
                    st2 = ext * (1 + 0.0005 * b)
                    if -b * (p0 - e2) > 0 and b * (st2 - e2) > 0:
                        f2.append({'sym': sym, 'day': str(day), **sim(d, m + 1, -b, e2, st2, p0, last, 'full')})
                    break
            break
    return f1, f2


def rep(name, tr, U):
    if not tr:
        print(f'{name:40s} n=0')
        return
    R = np.array([x['R'] for x in tr])
    net = np.array([x['net'] for x in tr])
    ex = np.array([x['net'] - x['side'] * mkt_move(U, x['tk'], x['tj']) for x in tr])
    tR = R.mean() / (R.std(ddof=1) / np.sqrt(len(R)))
    tx = ex.mean() / (ex.std(ddof=1) / np.sqrt(len(ex)))
    srt = sorted(tr, key=lambda x: x['day'])
    hh = len(srt) // 2
    a, b = np.mean([x['R'] for x in srt[:hh]]), np.mean([x['R'] for x in srt[hh:]])
    print(f'{name:40s} n={len(R):4d} win={np.mean(net > 0):.0%} avgR={R.mean():+.3f} t={tR:+.1f} net={net.mean() * 100:+.3f}% '
          f'excess={ex.mean() * 100:+.3f}% t={tx:+.1f} halves R {a:+.2f}/{b:+.2f} RR {np.median([x["rr"] for x in tr]):.2f}')


if __name__ == '__main__':
    data = {os.path.basename(p)[:-5]: load(p) for p in sorted(glob.glob(f'{DIR}/*.json'))}
    U = universe(data)
    print(f'{len(data)} OKX stock perps; excess = vs equal-weight 20-name move over the same minutes\n')
    for ent in ('touch', 'touch_opt', 'close'):
        rep(f'open4 4 steps [{ent}]', [x for s, d in data.items() for x in day_trades(s, d, 10, True, 'swing', ent)], U)
    for ent in ('touch', 'touch_opt', 'close'):
        rep(f'open4 raw level break [{ent}]', [x for s, d in data.items() for x in day_trades(s, d, 0, False, 'swing', ent)], U)
    for ent in ('touch', 'touch_opt'):
        rep(f'F1 fade [{ent}]', [x for s, d in data.items() for x in fades(s, d, ent)[0]], U)
    F1, F2 = [], []
    for s, d in data.items():
        a, b = fades(s, d, 'close')
        F1 += a
        F2 += b
    for name, tr in (('F1 fade [close]', F1), ('F2 failed breakout [next open]', F2)):
        rep(name, tr, U)
        for side, lab in ((1, 'long (fading a down-break)'), (-1, 'short (fading an up-break)')):
            rep(f'    {lab}', [x for x in tr if x['side'] == side], U)
    print('\nF2 per symbol:')
    for s in sorted(data):
        rep(f'    {s}', [x for x in F2 if x['sym'] == s], U)
