"""Research file 4 (Downloads/okx-stock-perp-strategies.md, 19 Nov 2026): the rules that run on OKX bars. Rules fixed
before the first run; fixes on mechanics only. Prices: "price at HH:MM ET" = close of the 5m perp bar that ENDS at
HH:MM (opens 5 min earlier). Sessions = NYSE days with a full 09:30-16:00 5m tape (open4.load). Costs 0.05% taker per
side; slippage stress +0.05%/side intraday, +0.10%/side for weekend fills. Excess = trade return minus the equal-weight
move of all cached names over the same window, in the trade's direction.

#5 last-30-min momentum (Gao et al. 2018; Shum et al. 2016), every cached name, flat by 16:00, no stop:
  G1  r1 = price(10:00) / price(16:00 prior session) - 1; at 15:30 go sign(r1); exit 16:00.
  G2  G1 only when r12 = price(15:30)/price(15:00) - 1 has the same sign as r1, else flat.
  S1  index big day: QQQ perp at 14:45 >= +2% or <= -2% vs its prior 16:00 -> every name trades the sign of ITS OWN
      move since prior 16:00 (so SQQQ/SOXS go the other way), 14:45 -> 16:00.
  S2  own big day: name's own move prior 16:00 -> 14:45 beyond +/- 1 daily ATR14 (RTH, prior 14 sessions) -> same
      direction 14:45 -> 16:00.
  Lag check on S1/S2 days: signed return 15:55->16:00 and 16:00->16:30 (does the perp keep moving after the cash close).
  Equity path: $200 notional per trade on $400 (the 0.5% risk / 1% stop size), all same-day trades summed.

#9 weekend dislocation (no peer-reviewed source; plausible idea only):
  w = price(Sun 20:00) / price(Fri 16:00) - 1, in ATR units (daily RTH ATR14 / Fri price). Needs a Friday session and
  a Monday session (holiday weekends skipped).
  W1 fade when |w| > 2 ATR: enter at Sun 20:00 against the move, stop 1 ATR further in the move's direction (checked on
     every 5m bar, gap fills at the bar open), exit Mon 09:35. R = pnl / 1 ATR. Equity at 0.5% risk of $400 per trade.
  Raw table: every weekend by |w| bucket, mean signed continuation Sun 20:00 -> Mon 09:35 and -> Mon 16:00.

#9 funding (OKX funding-rate-history, ~3 months, 8h settlements; fetch_funding.py):
  levels per name: median and p95 rate per 8h, annualized (x 3 x 365), cost of a 5-day hold (15 settlements).
  F1 crowded-long veto: day d is "crowded long" when its max settled rate >= the 95th pct of the name's prior 90
     settlements (30 days), strictly and beyond zero (most settlements are exactly 0). Next 1-day and 5-day returns (1Dutc closes) after crowded-long days vs all others, raw
     and minus the equal-weight universe. Mirror: crowded short (min rate <= 5th pct). The perp-premium >= 1% leg of
     the rule can't be tested: OKX serves no premium history.

Gates (signal-quant-role): mean net > 0 and excess > 0, t >= 2 clustered by day, both halves positive, survives
dropping the best 10, survives slippage, equity path maxDD / losing streak at the planned size.
python3 research4.py"""
import glob, json, os
from datetime import datetime, timedelta, timezone
import numpy as np
from open4 import load, ET, HOL, DIR
from orb import daily as rth_daily

FEE, SLIP_I, SLIP_W = 0.0005, 0.0005, 0.0010
FUND = os.path.join(DIR, '../funding')
D1 = os.path.join(DIR, '../1d')


def et(ms):
    return datetime.fromtimestamp(ms / 1000, ET)


# ---------- data ----------
data = {os.path.basename(p)[:-5]: load(p) for p in sorted(glob.glob(f'{DIR}/*.json'))}
data = {s: d for s, d in data.items() if len(d['days']) >= 30}
print(f'{len(data)} names with >= 30 full sessions')
end_close = {s: {int(t) + 300_000: float(c) for t, c in zip(d['t'], d['c'])} for s, d in data.items()}   # bar END ms -> close


def px(s, dt):
    """perp price at ET datetime dt = close of the 5m bar ending then; falls back up to 15 min earlier."""
    ms = int(dt.timestamp() * 1000)
    for k in range(4):
        v = end_close[s].get(ms - k * 300_000)
        if v is not None:
            return v
    return None


# equal-weight universe index on bar-end times
rets = {}
for s, d in data.items():
    r = np.diff(np.log(d['c']))
    for tt, x in zip(d['t'][1:] + 300_000, r):
        a = rets.setdefault(int(tt), [0.0, 0]); a[0] += x; a[1] += 1
UT = np.array(sorted(rets)); UL = np.cumsum([rets[x][0] / rets[x][1] for x in UT])


def umove(t0, t1):
    i0 = max(np.searchsorted(UT, int(t0.timestamp() * 1000), 'right') - 1, 0)
    i1 = max(np.searchsorted(UT, int(t1.timestamp() * 1000), 'right') - 1, 0)
    return np.exp(UL[i1] - UL[i0]) - 1


def at(day, hh, mm):
    return datetime(day.year, day.month, day.day, hh, mm, tzinfo=ET)


# ---------- gates ----------
def gates(name, tr, slip, size_note, R=False):
    """tr: list of dicts day, net (fraction or R), exc (fraction or None), gross. Prints the gate line."""
    if not tr:
        print(f'{name:38s} n 0'); return
    u = '' if R else '%'
    k = 1 if R else 100
    net = np.array([x['net'] for x in tr])
    days = sorted({x['day'] for x in tr})
    byday = {}
    for x in tr:
        byday.setdefault(x['day'], []).append(x['net'])
    dm = np.array([np.mean(v) for v in byday.values()])
    t_day = dm.mean() / (dm.std(ddof=1) / np.sqrt(len(dm))) if len(dm) > 2 and dm.std() > 0 else float('nan')
    mid = days[len(days) // 2]
    h1 = np.mean([x['net'] for x in tr if x['day'] < mid]) if any(x['day'] < mid for x in tr) else float('nan')
    h2 = np.mean([x['net'] for x in tr if x['day'] >= mid])
    drop10 = np.sort(net)[:-10].mean() if len(net) > 10 else float('nan')
    sl = net - (2 * slip / (x_risk := 1)) if not R else np.array([x['net'] - 2 * slip / x['risk'] for x in tr])
    exc = [x['exc'] for x in tr if x.get('exc') is not None]
    # equity path: per-day sums in $
    dollars = [sum(x['usd'] for x in tr if x['day'] == dd) for dd in days]
    eq = np.cumsum(dollars); dd_ = (eq - np.maximum.accumulate(np.r_[0, eq])[1:]).min()
    streak = cur = 0
    for x in sorted(tr, key=lambda z: z['day']):
        cur = cur + 1 if x['net'] <= 0 else 0; streak = max(streak, cur)
    print(f"{name:38s} n {len(tr):4d} days {len(days):3d} | net {net.mean() * k:+.3f}{u} win {np.mean(net > 0) * 100:3.0f}% "
          f"t_day {t_day:+.1f} | halves {h1 * k:+.3f}/{h2 * k:+.3f} | drop10 {drop10 * k:+.3f} | slip {sl.mean() * k:+.3f}"
          + (f" | excess {np.mean(exc) * 100:+.3f}% t {np.mean(exc) / (np.std(exc, ddof=1) / np.sqrt(len(exc))):+.1f}" if len(exc) > 2 else '')
          + f" | ${eq[-1]:+.2f} maxDD ${dd_:.2f} streak {streak} ({size_note})")


# ---------- #5 last 30 minutes ----------
def intraday():
    print('\n#5 last-30-min momentum (net of 0.10% round trip; slip = another 0.10%; $200 per trade)')
    G1, G2, S1, S2, lag = [], [], [], [], {'S1': [], 'S2': []}
    qqq = {day: (px('QQQ', at(day, 14, 45)), None) for day, _ in data['QQQ']['days']} if 'QQQ' in data else {}
    for s, d in data.items():
        sess = [day for day, _ in d['days']]
        D = rth_daily(d)
        for j in range(1, len(sess)):
            day, prev = sess[j], sess[j - 1]
            if (day - prev).days > 4:
                continue
            p0 = px(s, at(prev, 16, 0))
            p10, p1445, p15, p1530, p1555, p16, p1630 = (px(s, at(day, h, m)) for h, m in
                                                         [(10, 0), (14, 45), (15, 0), (15, 30), (15, 55), (16, 0), (16, 30)])
            if None in (p0, p10, p1445, p15, p1530, p16):
                continue

            def trade(side, e, x, t0, t1):
                g = side * (x / e - 1)
                n = g - 2 * FEE
                return {'day': day, 'gross': g, 'net': n, 'exc': n - side * umove(t0, t1), 'usd': 200 * n, 'sym': s}

            r1 = p10 / p0 - 1
            if r1 != 0:
                side = 1 if r1 > 0 else -1
                tr = trade(side, p1530, p16, at(day, 15, 30), at(day, 16, 0))
                G1.append(tr)
                r12 = p1530 / p15 - 1
                if np.sign(r12) == side:
                    G2.append(tr)
            own = p1445 / p0 - 1
            side = 1 if own > 0 else -1
            big_idx = False
            if 'QQQ' in data:
                q0, q1 = px('QQQ', at(prev, 16, 0)), px('QQQ', at(day, 14, 45))
                big_idx = q0 and q1 and abs(q1 / q0 - 1) >= 0.02
            atr = None
            if j >= 15:
                tr_ = [max(D[i][2], D[i - 1][4]) - min(D[i][3], D[i - 1][4]) for i in range(j - 14, j)]
                atr = np.mean(tr_) / p0
            for key, cond, lst in (('S1', big_idx, S1), ('S2', atr is not None and abs(own) >= atr, S2)):
                if cond:
                    lst.append(trade(side, p1445, p16, at(day, 14, 45), at(day, 16, 0)))
                    if p1555 and p1630:
                        lag[key].append((side * (p16 / p1555 - 1), side * (p1630 / p16 - 1)))
    gates('G1 Gao sign(r1), 15:30->16:00', G1, SLIP_I, '$200/trade')
    gates('G2 Gao + r12 same sign', G2, SLIP_I, '$200/trade')
    gates('S1 QQQ +/-2% at 14:45, own direction', S1, SLIP_I, '$200/trade')
    for grp in (['QQQ', 'SPY'], ['TQQQ', 'SQQQ', 'SOXL', 'SOXS']):
        gates(f"S1 only {'/'.join(grp)}", [x for x in S1 if x['sym'] in grp], SLIP_I, '$200/trade')
    gates('S2 own move >= 1 ATR at 14:45', S2, SLIP_I, '$200/trade')
    print(f"   S1 index big days: {len({x['day'] for x in S1})}")
    for k, v in lag.items():
        if v:
            a = np.array(v)
            print(f"   lag {k}: signed 15:55->16:00 {a[:, 0].mean() * 100:+.3f}%  16:00->16:30 {a[:, 1].mean() * 100:+.3f}% "
                  f"(t {a[:, 1].mean() / (a[:, 1].std(ddof=1) / np.sqrt(len(a))):+.1f}, n {len(a)})")


# ---------- #9 weekend ----------
def weekend():
    print('\n#9 weekend dislocation (Fri 16:00 -> Sun 20:00 ET move in daily ATR units)')
    raw, W1 = [], []
    for s, d in data.items():
        sess = [day for day, _ in d['days']]
        D = rth_daily(d)
        t5, h5, l5, o5 = d['t'], d['h'], d['l'], d['o']
        for j in range(15, len(sess)):
            fri = sess[j]
            if fri.weekday() != 4 or j + 1 >= len(sess):
                continue
            mon = sess[j + 1]
            if (mon - fri).days != 3:
                continue
            sun = fri + timedelta(days=2)
            pf, ps, pm, pmc = px(s, at(fri, 16, 0)), px(s, at(sun, 20, 0)), px(s, at(mon, 9, 35)), px(s, at(mon, 16, 0))
            if None in (pf, ps, pm, pmc):
                continue
            tr_ = [max(D[i][2], D[i - 1][4]) - min(D[i][3], D[i - 1][4]) for i in range(j - 13, j + 1)]
            A = float(np.mean(tr_))
            w = (ps - pf) / A
            sg = 1 if w > 0 else -1
            raw.append((s, fri, w, sg * (pm - ps) / A, sg * (pmc - ps) / A, sg * (pm / ps - 1),
                        sg * umove(at(sun, 20, 0), at(mon, 9, 35))))
            if abs(w) > 2:
                side = -sg
                e = ps * (1 + side * SLIP_W * 0)          # slippage applied in the stress line, fee in net
                stop = e - side * A
                t0, t1 = int(at(sun, 20, 0).timestamp() * 1000), int(at(mon, 9, 35).timestamp() * 1000)
                k0, k1 = np.searchsorted(t5, t0), np.searchsorted(t5, t1 - 300_000, 'right')
                x, why = pm, 'mon 09:35'
                for k in range(k0, k1):
                    if (l5[k] <= stop) if side > 0 else (h5[k] >= stop):
                        x = min(o5[k], stop) if side > 0 else max(o5[k], stop); why = 'stop'; break
                risk = A / e
                g = side * (x / e - 1)
                n = g - 2 * FEE
                usd_risk = 2.0
                W1.append({'day': fri, 'gross': g / risk, 'net': n / risk, 'risk': risk, 'sym': s, 'why': why,
                           'exc': n - side * umove(at(sun, 20, 0), at(mon, 9, 35)), 'usd': usd_risk * n / risk})
    raw = np.array([r[2:] for r in raw], float)
    print(f'   {len(raw)} name-weekends')
    for lo, hi in [(0, 0.5), (0.5, 1), (1, 2), (2, 99)]:
        m = (np.abs(raw[:, 0]) >= lo) & (np.abs(raw[:, 0]) < hi)
        if m.sum():
            c1, c2 = raw[m, 1], raw[m, 2]
            print(f'   |w| {lo}-{hi} ATR  n {m.sum():4d}  continuation to Mon 09:35 {c1.mean():+.2f} ATR (t {c1.mean() / (c1.std(ddof=1) / np.sqrt(m.sum())) if m.sum() > 2 else 0:+.1f}) '
                  f'| to Mon 16:00 {c2.mean():+.2f} ATR | Sun->Mon 09:35 {raw[m, 3].mean() * 100:+.2f}% vs universe {(raw[m, 3] - raw[m, 4]).mean() * 100:+.2f}%')
    gates('W1 fade |w| > 2 ATR, stop 1 ATR, exit Mon 09:35', W1, SLIP_W, '0.5% risk = $2', R=True)
    if W1:
        print('   W1 exits:', {k: sum(x['why'] == k for x in W1) for k in ('stop', 'mon 09:35')},
              'names:', sorted({x['sym'] for x in W1}))


# ---------- #9 funding ----------
def funding():
    print('\n#9 funding (OKX stock perps, settled rate per 8h)')
    rows, ret = [], {}
    fund = {os.path.basename(p)[:-5]: json.load(open(p)) for p in sorted(glob.glob(f'{FUND}/*.json'))}
    lv = []
    for s, f in fund.items():
        r = np.array([x[1] for x in f])
        if len(r) < 60:
            continue
        lv.append((s, np.median(r), np.percentile(r, 95), r.mean(), np.percentile(r, 5)))
    a = np.array([x[1:] for x in lv])
    print(f'   {len(lv)} names, ~{np.median([len(f) for f in fund.values()]) / 3:.0f} days each')
    print(f'   median name: median {np.median(a[:, 0]) * 100:.4f}%/8h = {np.median(a[:, 0]) * 1095 * 100:.1f}%/yr, '
          f'p95 {np.median(a[:, 1]) * 100:.4f}%/8h, mean {np.median(a[:, 2]) * 100:.4f}%/8h -> 5-day long hold {np.median(a[:, 2]) * 15 * 100:.2f}%')
    lv.sort(key=lambda x: -x[3])
    print('   highest mean (longs pay): ' + ', '.join(f'{s} {m * 1095 * 100:.0f}%/yr (5d {m * 15 * 100:.2f}%)' for s, _, _, m, _ in lv[:6]))
    print('   lowest mean (shorts pay): ' + ', '.join(f'{s} {m * 1095 * 100:.0f}%/yr (5d {m * 15 * 100:.2f}%)' for s, _, _, m, _ in lv[-6:]))
    neg = np.mean(a[:, 2] < 0) * 100
    print(f'   names with negative mean funding (shorts pay longs): {neg:.0f}%')
    # crowded-long veto on daily 1Dutc closes
    closes = {}
    for s in fund:
        p = f'{D1}/{s}.json'
        if os.path.exists(p):
            closes[s] = {datetime.fromtimestamp(b[0] / 1000, timezone.utc).date(): b[4] for b in json.load(open(p)) if b[6]}
    allday = sorted({d for c in closes.values() for d in c})
    # equal-weight universe daily return
    uret = {}
    for s, c in closes.items():
        ks = sorted(c)
        for x, y in zip(ks, ks[1:]):
            uret.setdefault(y, []).append(c[y] / c[x] - 1)
    ucum, lvl = {}, 0.0
    for dd in allday:
        lvl += np.log1p(np.mean(uret.get(dd, [0])))
        ucum[dd] = lvl
    out = {'long': [], 'short': [], 'none': []}
    for s, f in fund.items():
        if s not in closes:
            continue
        c = closes[s]
        ks = sorted(c)
        r = np.array([x[1] for x in f]); t = [datetime.fromtimestamp(x[0] / 1000, timezone.utc) for x in f]
        byday = {}
        for i in range(90, len(r)):
            hist = r[i - 90:i]
            dd = (t[i] - timedelta(seconds=1)).date()       # settlement at 00:00 UTC belongs to the day before
            b = byday.setdefault(dd, 'none')
            # strict, and beyond zero: most settlements sit at exactly 0, so ties would flag every flat day
            if r[i] > max(np.percentile(hist, 95), 0):
                byday[dd] = 'long'
            elif r[i] < min(np.percentile(hist, 5), 0) and b != 'long':
                byday[dd] = 'short'
        for dd, lab in byday.items():
            if dd not in c:
                continue
            i = ks.index(dd)
            if i + 5 >= len(ks):
                continue
            r1, r5 = c[ks[i + 1]] / c[dd] - 1, c[ks[i + 5]] / c[dd] - 1
            u1, u5 = np.expm1(ucum[ks[i + 1]] - ucum[dd]), np.expm1(ucum[ks[i + 5]] - ucum[dd])
            out[lab].append((dd, r1, r5, r1 - u1, r5 - u5))
    for lab, v in out.items():
        if not v:
            continue
        x = np.array([y[1:] for y in v])
        dm = {}
        for y in v:
            dm.setdefault(y[0], []).append(y[4])
        dmv = np.array([np.mean(z) for z in dm.values()])
        tt = dmv.mean() / (dmv.std(ddof=1) / np.sqrt(len(dmv))) if len(dmv) > 2 else float('nan')
        print(f'   {lab:5s} crowded days n {len(v):4d}: next 1d {x[:, 0].mean() * 100:+.2f}% (excess {x[:, 2].mean() * 100:+.2f}%) '
              f'| next 5d {x[:, 1].mean() * 100:+.2f}% (excess {x[:, 3].mean() * 100:+.2f}%, t_day {tt:+.1f})')


if __name__ == '__main__':
    intraday()
    weekend()
    funding()
