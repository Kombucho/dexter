"""Zone-rejection setups from Pedro's research notes (19 Nov 2026): @TraderMorin's 7 patterns ('Strategies to test.md')
and @bull_genius's auction-market read ('Strategies to test (2).md'). 10y Yahoo daily of the stock-perp underlyings,
same engine as strategies.py (next-open entries, 0.1% fees, 5.5%/yr funding, excess vs equal-weight universe, t by
month). Rules are the notes' own proposals, fixed before running; the notes' 4h triggers become daily bars.

S2 Rounded Retest short: supply zone = 2-6 bars each < 0.7 ATR, then a >= 2.5 ATR drop within 3 bars. Fresh zone, price
   back into it >= 10 bars later (no bar > 1.5 ATR in the 5 bars before), 1st test rejected (close under the zone or a
   lower close next day), then 3-30 bars later an internal sweep: high above the 1st-test high (not > zone top +
   0.25 ATR) closing back under it. Short next open, stop max(zone top, sweep high) + 0.25 ATR, target the rally low,
   exit on a close above the zone, 40-day max. Variant: only under the SMA50 (HTF downtrend).
S6 Rounded Retest long: the mirror on demand zones. Variant: only above the SMA50.
B3 value-edge rejection short: prior calendar month's volume profile (daily bars spread over their range, 0.5% rows,
   70% value area). Acceptance below its VAL = 2 closes under it; then within 30 days the first test back up to the
   VAL closes back under it -> short next open, stop POC + 0.25 ATR, target the low since the breakdown, 10-day max.
B1 balance breakdown: the acceptance itself is the short (next open). Gap version: the next volume peak of the 6-month
   profile below the VAL is >= 3 ATR away and the rows between average <= 25% of the median row. Stop prior POC +
   0.25 ATR, exit on a close back above VAL + 0.25 ATR, target that next peak, 5-day time stop unless half the gap
   is done (then 20 days). Bars to the half-gap point reported (does price move fast through the gap?)."""
import numpy as np
from strategies import T, report, trade, sma


def sim(d, k, side, e, st, tg, maxhold, kill=None):
    o, h, l, c = d['o'], d['h'], d['l'], d['c']
    n, j = len(c), k
    while j < n:
        if side < 0 and h[j] >= st:
            px = max(o[j], st); break
        if side > 0 and l[j] <= st:
            px = min(o[j], st); break
        if tg is not None and ((l[j] <= tg) if side < 0 else (h[j] >= tg)):
            px = min(o[j], tg) if side < 0 else max(o[j], tg); break
        if (kill and kill(j)) or j - k + 1 >= maxhold:
            px = c[j]; break
        j += 1
    else:
        return None
    r = trade(d, k, side, e, j, px)
    r['R'] = side * (px - e) / abs(e - st)
    return r


def zones(h, l, A):
    rg, n, out, last = h - l, len(h), [], {1: -99, -1: -99}
    for b in range(20, n - 4):
        for w in range(2, 7):
            a = b - w + 1
            if not np.all(rg[a:b + 1] < 0.7 * A[b]):
                break
            zlo, zhi = l[a:b + 1].min(), h[a:b + 1].max()
            side = -1 if l[b + 1:b + 4].min() <= zlo - 2.5 * A[b] else (1 if h[b + 1:b + 4].max() >= zhi + 2.5 * A[b] else 0)
            if side and b > last[side] + 6:
                out.append((b + 3, zlo, zhi, side))
                last[side] = b
            if side:
                break
    return out


def retest(h, l, c, A, cb, zlo, zhi):
    """Supply-side logic (S2). Returns (signal bar m, stop, target) or None. Long side calls it on negated prices."""
    n, rg, i = len(c), h - l, cb + 1
    while i < n and h[i] < zlo:
        i += 1
    if i >= n - 2 or i - cb < 10 or h[i] > zhi + 0.25 * A[i] or c[i] > zhi:
        return None
    if np.any(rg[i - 5:i] > 1.5 * A[i]) or not (c[i] < zlo or c[i + 1] < c[i]):
        return None
    H1, rally_low = h[i], l[cb:i].min()
    for m in range(i + 1, min(i + 31, n - 1)):
        if c[m] > zhi:
            return None
        if h[m] > H1:
            if m - i >= 3 and h[m] <= zhi + 0.25 * A[m] and c[m] < H1:
                return m, max(zhi, h[m]) + 0.25 * A[m], rally_low
            return None
    return None


def profile(h, l, v, step):
    lo = l.min()
    nb = int((h.max() - lo) / step) + 1
    p = np.zeros(nb)
    for hh, ll, vv in zip(h, l, v):
        a, b = int((ll - lo) / step), int((hh - lo) / step)
        p[a:b + 1] += vv / (b - a + 1)
    return lo, p


def value_area(lo, p, step):
    poc = int(p.argmax()); a = b = poc; tot = p[poc]
    while tot < 0.7 * p.sum():
        up = p[b + 1] if b + 1 < len(p) else -1
        dn = p[a - 1] if a > 0 else -1
        if up >= dn:
            b += 1; tot += up
        else:
            a -= 1; tot += dn
    return lo + a * step, lo + (poc + 0.5) * step, lo + (b + 1) * step     # VAL, POC, VAH


S = {}
with np.errstate(invalid='ignore', divide='ignore'):
    for d in T:
        o, h, l, c, v, A = d['o'], d['h'], d['l'], d['c'], d['v'], d['A']
        s50, n = d['s50'], len(c)
        # S2 / S6
        for cb, zlo, zhi, side in zones(h, l, A):
            if side == -1:
                r = retest(h, l, c, A, cb, zlo, zhi)
                if not r: continue
                m, st, tg = r
            else:
                r = retest(-l, -h, -c, A, cb, -zhi, -zlo)
                if not r: continue
                m, st, tg = r[0], -r[1], -r[2]
            e = o[m + 1]
            sd = -1 if side == -1 else 1
            if sd * (e - st) <= 0 or sd * (tg - e) <= 0:
                continue
            kill = (lambda j, z=zhi: c[j] > z) if sd < 0 else (lambda j, z=zlo: c[j] < z)
            t = sim(d, m + 1, sd, e, st, tg, 40, kill)
            if not t: continue
            name = 'S2 rounded retest short' if sd < 0 else 'S6 rounded retest long'
            S.setdefault(name, []).append(t)
            if (sd < 0 and c[m] < s50[m]) or (sd > 0 and c[m] > s50[m]):
                S.setdefault(name + (' | <SMA50' if sd < 0 else ' | >SMA50'), []).append(t)
        # monthly profiles (B3, B1)
        mon = np.array([x[:7] for x in d['day']])
        months = sorted(set(mon))
        prof = {}
        for a_, b_ in zip(months[:-1], months[1:]):
            idx = np.where(mon == a_)[0]
            if len(idx) < 15: continue
            step = np.median(c[idx]) * 0.005
            lo, p = profile(h[idx], l[idx], v[idx], step)
            prof[b_] = value_area(lo, p, step)                    # usable during month b_
        used = set()
        for i in range(130, n - 2):
            P = prof.get(mon[i])
            if not P or mon[i] in used: continue
            val, poc, vah = P
            if not (c[i] < val and c[i - 1] < val): continue
            used.add(mon[i])
            # B1 at the acceptance
            e = o[i + 1]
            st = poc + 0.25 * A[i]
            step = c[i] * 0.005
            lo, p = profile(h[i - 126:i], l[i - 126:i], v[i - 126:i], step)
            sm = np.convolve(p, np.ones(3) / 3, 'same')
            med = np.median(sm[sm > 0]) if np.any(sm > 0) else 0
            vrow = int((val - lo) / step)
            peaks = [k for k in range(min(vrow, len(sm))) if sm[k] >= med and sm[k] == sm[max(0, k - 3):k + 4].max()]
            if e < st:
                kill = lambda j, z=val + 0.25 * A[i]: c[j] > z
                t = sim(d, i + 1, -1, e, st, None, 5, kill)
                if t: S.setdefault('B1 VAL acceptance short (no gap filter)', []).append(t)
                if peaks:
                    hv = lo + (peaks[-1] + 0.5) * step
                    rows = sm[peaks[-1] + 1:vrow] if vrow > peaks[-1] + 1 else np.array([0.0])
                    if val - hv >= 3 * A[i] and rows.mean() <= 0.25 * med and hv < e:
                        half = val - 0.5 * (val - hv)
                        # 5-day time stop unless half the gap is done by then (then 20)
                        k1 = i + 1
                        hit = next((j for j in range(k1, min(k1 + 20, n)) if l[j] <= half), None)
                        mh = 20 if hit is not None and hit - k1 < 5 else 5
                        t = sim(d, k1, -1, e, st, hv, mh, kill)
                        if t:
                            t['to_half'] = (hit - k1 + 1) if hit is not None else None
                            S.setdefault('B1 VAL acceptance short + LVN gap', []).append(t)
            # B3: first test back to VAL within 30 days, rejected
            low = l[i]
            for m in range(i + 1, min(i + 31, n - 1)):
                if h[m] >= val:
                    if c[m] < val:
                        e, st, tg = o[m + 1], poc + 0.25 * A[m], low
                        if e < st and tg < e:
                            t = sim(d, m + 1, -1, e, st, tg, 10)
                            if t:
                                S.setdefault('B3 value-edge rejection short', []).append(t)
                                if c[m] < s50[m]:
                                    S.setdefault('B3 value-edge rejection short | <SMA50', []).append(t)
                    break
                low = min(low, l[m])

print(f"{len(T)} tickers 10y daily; after 0.1% fees + 5.5%/yr funding; excess = vs equal-weight universe; t by month")
for k in sorted(S):
    report(k, S[k])
    R = np.array([x['R'] for x in S[k]])
    print(f"{'':34}avg R {R.mean():+.2f}  win {np.mean(R > 0) * 100:.0f}%  worst {R.min():+.1f}R")
g = [x['to_half'] for x in S.get('B1 VAL acceptance short + LVN gap', []) if x.get('to_half')]
if g:
    print(f"B1 gap: half-gap reached in {len(g)} of {len(S['B1 VAL acceptance short + LVN gap'])}, median {np.median(g):.0f} bars")
