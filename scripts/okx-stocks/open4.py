"""Trading-the-open, 4 steps (YouTube 'LCE model', pasted by Pedro 19 Nov 2026), on OKX stock perps 5m.
Rules fixed before looking at results:
 1. No entries in the first 10 min after 9:30 ET (control: from 9:30).
 2. Levels = volume profile of the 20 days before the open (perp trades 24/7), 0.1% bins, 3-bin smoothing,
    volume peaks (local max over +-5 bins, above the median), each widened while volume stays >= 50% of the peak.
    (Drafts with 5 days / top-30% bins gave ~1 level a day and no level above trending opens: fixed on mechanics,
    before reading any P&L.) Open inside a level: triggers at its
    edges. Open between levels: triggers at the near edge of the level above / below ("enter the next level").
 3. Confirmation at the touch, from closed bars only: long needs the 5m EMA 34/50 cloud rising (both EMAs above
    3 bars ago) and the 1h cloud bullish (EMA34 > EMA50 on the last closed hour). Short mirrors. First touch of
    the day decides; unconfirmed = no trade (control: take it anyway).
 4. Enter at the touch (stop order, gap = fill at open). Target = 25% into the next level beyond the trigger level.
    Stop = 30-min swing low/high (variant: beyond the 5m cloud). Breakeven once price is halfway to target
    (applied from the next bar). Flat at 16:00 ET.
    5m bars can't say whether the touch came before or after the bar's other extreme, so entry at the touch is run
    pessimistic (in the entry bar only the stop counts) and optimistic (everything counts); the unbiased version
    enters at the trigger bar's close (default). A side with no level beyond its trigger is off that day. Same-bar stop+target counts as the stop.
Window 9:30-12:00 ET entries, US trading days. Fees 0.05% per side, funding ignored (intraday)."""
import glob, json, os, sys
from datetime import datetime, date
from zoneinfo import ZoneInfo
import numpy as np

ET = ZoneInfo('America/New_York')
HOL = {date(2026, m, d) for m, d in [(1, 1), (1, 19), (2, 16), (4, 3), (5, 25), (6, 19), (7, 3), (9, 7), (11, 26), (12, 25)]}
FEE = 0.0005
DIR = os.path.join(os.path.dirname(__file__), '../../data/okx-stocks/5m')


def ema(x, n):
    a, out, m = 2 / (n + 1), np.empty(len(x)), x[0]
    for i, v in enumerate(x):
        m = a * v + (1 - a) * m
        out[i] = m
    return out


def levels(h, l, v, px):
    w = px * 0.001
    lo0 = l.min()
    nb = int((h.max() - lo0) / w) + 1
    if nb < 5 or nb > 20000:
        return []
    prof = np.zeros(nb)
    for hh, ll, vv in zip(h, l, v):
        a, b = int((ll - lo0) / w), int((hh - lo0) / w)
        prof[a:b + 1] += vv / (b - a + 1)
    sm = np.convolve(prof, np.ones(3) / 3, 'same')
    med = np.median(sm)
    peaks = [i for i in range(nb) if sm[i] >= med and sm[i] == sm[max(0, i - 5):i + 6].max()]
    out = []
    for p in peaks:
        a = b = p
        while a - 1 >= 0 and sm[a - 1] >= 0.5 * sm[p] and sm[a - 1] <= sm[a]:
            a -= 1
        while b + 1 < nb and sm[b + 1] >= 0.5 * sm[p] and sm[b + 1] <= sm[b]:
            b += 1
        z = (lo0 + a * w, lo0 + (b + 1) * w)
        if out and z[0] <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], z[1]))
        else:
            out.append(z)
    return out


def setup(d, idx):
    """The day's opening level: (p0, U, D, tgt_up, tgt_dn), a side with no level beyond is off (inf). None = no trade day."""
    t, o, h, l, v = d['t'], d['o'], d['h'], d['l'], d['v']
    i0 = idx[0]                          # 9:30 bar
    hist = (t >= t[i0] - 20 * 86400_000) & (t < t[i0])
    if hist.sum() < 2000:
        return None
    lv = levels(h[hist], l[hist], v[hist], o[i0])
    if len(lv) < 3:
        return None
    p0 = o[i0]
    ins = [k for k, (a, b) in enumerate(lv) if a <= p0 <= b]
    if ins:
        k = ins[0]
        U, D, up_t, dn_t = lv[k][1], lv[k][0], k + 1, k - 1
    else:
        above = [k for k, (a, b) in enumerate(lv) if a > p0]
        below = [k for k, (a, b) in enumerate(lv) if b < p0]
        U, up_t = (lv[above[0]][0], above[0] + 1) if above else (np.inf, len(lv))
        D, dn_t = (lv[below[-1]][1], below[-1] - 1) if below else (-np.inf, -1)
    tgt_up = lv[up_t][0] + 0.25 * (lv[up_t][1] - lv[up_t][0]) if 0 <= up_t < len(lv) else None
    tgt_dn = lv[dn_t][1] - 0.25 * (lv[dn_t][1] - lv[dn_t][0]) if 0 <= dn_t < len(lv) else None
    if tgt_up is None:                   # no level beyond: that side has nothing to target, switch it off
        U = np.inf
    if tgt_dn is None:
        D = -np.inf
    if U == np.inf and D == -np.inf:
        return None
    return p0, U, D, tgt_up, tgt_dn


def sim(d, k, s, e, st, tg, last, mode):
    """Walk bars k..last. mode 'full': entry at/before bar k's open, the whole bar counts (stop before target).
    'touch': entry mid-bar k, only its stop can count (pessimistic). 'touch_opt': bar k counts in full (optimistic)."""
    o, h, l, c, t = d['o'], d['h'], d['l'], d['c'], d['t']
    R0, be, px, j = abs(e - st), False, None, k
    for j in range(k, last + 1):
        mid = j == k and mode != 'full'
        if (l[j] <= st) if s > 0 else (h[j] >= st):
            px = st if mid else (min(o[j], st) if s > 0 else max(o[j], st))
            break
        if j == k and mode == 'touch':
            continue
        if (h[j] >= tg) if s > 0 else (l[j] <= tg):
            px = tg if (mid or j > k or mode == 'full') else tg
            if mode == 'full' and j == k and (o[j] >= tg if s > 0 else o[j] <= tg):
                px = o[j]
            break
        if not be and s * ((h[j] if s > 0 else l[j]) - (e + 0.5 * (tg - e))) >= 0:
            st, be = e, True
    if px is None:
        px, j = c[last], last
    net = s * (px - e) / e - 2 * FEE
    return {'side': s, 'e': e, 'px': px, 'net': net, 'R': net * e / R0, 'win': net > 0, 'rr': abs(tg - e) / R0,
            'tk': int(t[k]), 'tj': int(t[j])}


def day_trades(sym, d, wait_min, confirm, stop_kind, entry='close'):
    """entry 'close' = at the trigger bar's close (no intrabar ambiguity), 'touch' / 'touch_opt' = at the level."""
    t, o, h, l, c = d['t'], d['o'], d['h'], d['l'], d['c']
    out = []
    for day, idx in d['days']:
        su = setup(d, idx)
        if su is None:
            continue
        p0, U, D, tgt_up, tgt_dn = su
        i0, last = idx[0], idx[-1]
        for k in range(i0 + wait_min // 5, last):
            if t[k] >= d['noon'][day]:
                break
            up, dn = h[k] >= U, l[k] <= D
            if up and dn:
                break
            if not (up or dn):
                continue
            s = 1 if up else -1
            tg = tgt_up if up else tgt_dn
            e5, f5 = d['e34'][k - 1], d['e50'][k - 1]
            ok5 = (s * (e5 - d['e34'][k - 4]) > 0) and (s * (f5 - d['e50'][k - 4]) > 0)
            ok1 = s * (d['h34'][k] - d['h50'][k]) > 0
            if confirm and not (ok5 and ok1):
                break
            if stop_kind == 'swing':
                st = l[k - 6:k].min() if up else h[k - 6:k].max()
            else:
                st = min(e5, f5) if up else max(e5, f5)
            if entry == 'close':
                e, k0, mode = c[k], k + 1, 'full'
            else:
                e, k0, mode = (max(o[k], U) if up else min(o[k], D)), k, entry
            if s * (e - st) <= 0 or s * (tg - e) <= 0:
                break
            out.append({'sym': sym, 'day': str(day), **sim(d, k0, s, e, st, tg, last, mode)})
            break
    return out


def load(p):
    a = np.array(json.load(open(p)))
    t = a[:, 0].astype(np.int64)
    d = {'t': t, 'o': a[:, 1], 'h': a[:, 2], 'l': a[:, 3], 'c': a[:, 4], 'v': a[:, 5]}
    d['e34'], d['e50'] = ema(d['c'], 34), ema(d['c'], 50)
    # 1h EMAs on closed hours, mapped back to each 5m bar (value of the last hour that closed before the bar opens)
    hr = t // 3600_000
    last = np.r_[hr[1:] != hr[:-1], True]
    hc, hh = d['c'][last], hr[last]
    h34, h50 = ema(hc, 34), ema(hc, 50)
    pos = np.searchsorted(hh, hr, 'left') - 1
    d['h34'] = np.where(pos >= 0, h34[np.maximum(pos, 0)], np.nan)
    d['h50'] = np.where(pos >= 0, h50[np.maximum(pos, 0)], np.nan)
    days, noon = {}, {}
    for i, ms in enumerate(t):
        x = datetime.fromtimestamp(ms / 1000, ET)
        if x.weekday() > 4 or x.date() in HOL:
            continue
        mins = x.hour * 60 + x.minute
        if 570 <= mins < 960:
            days.setdefault(x.date(), []).append(i)
            if mins == 720:
                noon[x.date()] = ms
    d['days'] = [(k, v) for k, v in sorted(days.items()) if len(v) >= 70 and datetime.fromtimestamp(t[v[0]] / 1000, ET).hour == 9
                 and datetime.fromtimestamp(t[v[0]] / 1000, ET).minute == 30 and k in noon]
    d['noon'] = noon
    return d


def rep(name, tr):
    if not tr:
        print(f'{name:44s} n=0')
        return
    R = np.array([x['R'] for x in tr])
    net = np.array([x['net'] for x in tr])
    tt = R.mean() / (R.std(ddof=1) / np.sqrt(len(R))) if len(R) > 2 else float('nan')
    half = len(tr) // 2
    srt = sorted(tr, key=lambda x: x['day'])
    a, b = np.mean([x['R'] for x in srt[:half]]), np.mean([x['R'] for x in srt[half:]])
    print(f'{name:44s} n={len(R):4d} win={np.mean(net > 0):.0%} avgR={R.mean():+.3f} t={tt:+.1f} '
          f'net/trade={net.mean() * 100:+.3f}% halves R {a:+.2f}/{b:+.2f} planned RR {np.median([x["rr"] for x in tr]):.2f}')


if __name__ == '__main__':
    data = {os.path.basename(p)[:-5]: load(p) for p in sorted(glob.glob(f'{DIR}/*.json'))}
    print(f'{len(data)} OKX stock perps, {sum(len(d["days"]) for d in data.values())} symbol-days')
    res = {}
    for ent in ('touch', 'touch_opt'):
        rep(f'4 steps, entry at the touch ({ent})', [x for s, d in data.items() for x in day_trades(s, d, 10, True, 'swing', ent)])
    for name, w, cf, sk in [('4 steps (wait 10m, cloud confirm, swing stop)', 10, True, 'swing'),
                            ('  no cloud confirm', 10, False, 'swing'),
                            ('  no 10-min wait', 0, True, 'swing'),
                            ('  wait 15m', 15, True, 'swing'),
                            ('  stop behind 5m cloud', 10, True, 'cloud'),
                            ('  no wait, no confirm (raw level break)', 0, False, 'swing')]:
        tr = [x for s, d in data.items() for x in day_trades(s, d, w, cf, sk)]
        res[name] = tr
        rep(name, tr)
        if name.startswith('4 steps'):
            for side in (1, -1):
                rep(f'    {"longs" if side > 0 else "shorts"}', [x for x in tr if x['side'] == side])
    tr = res['4 steps (wait 10m, cloud confirm, swing stop)']
    print('\nper symbol (4 steps):')
    for s in sorted(data):
        rep(f'    {s}', [x for x in tr if x['sym'] == s])
    json.dump({k: v for k, v in res.items()}, open(os.path.join(DIR, '../open4_trades.json'), 'w'), default=float)
