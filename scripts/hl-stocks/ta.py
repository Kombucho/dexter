"""TA card: chart patterns, volume, RSI, Ichimoku, MACD, ADX and MA structure on one daily series, all causal.
Each element votes +1 (bullish), -1 (bearish) or 0, rules fixed up front (no fitting). card(d,i) returns the votes
with a one-line reason each, plus support/resistance from confirmed pivots. Votes are a read, not an edge:
ta_test.py checks whether more agreement made the playbook's historical setups any better."""
import numpy as np
_SC=1.0  # local-listing -> perp price scale for text (set by card)
def F(x): return f"{x*_SC:,.2f}"
from indicators import ema, sma, shift, rsi, ichimoku, resample, rmax, rmin

def _ema(x, p):  # nan-tolerant ema (starts at the first finite value)
    o = np.full(len(x), np.nan); a = 2/(p+1); s = None
    for i, v in enumerate(x):
        if np.isnan(v): continue
        s = v if s is None else a*v+(1-a)*s; o[i] = s
    return o

def _wilder(x, p):
    o = np.full(len(x), np.nan); s = None; n = 0; acc = 0.
    for i, v in enumerate(x):
        if np.isnan(v): continue
        if s is None:
            acc += v; n += 1
            if n == p: s = acc/p; o[i] = s
        else: s = (s*(p-1)+v)/p; o[i] = s
    return o

def adx(h, l, c, p=14):
    up = h-shift(h, 1); dn = shift(l, 1)-l
    pdm = np.where((up > dn) & (up > 0), up, 0.); mdm = np.where((dn > up) & (dn > 0), dn, 0.)
    pc = shift(c, 1); tr = np.fmax(h-l, np.fmax(np.abs(h-pc), np.abs(l-pc)))
    pdm[0] = mdm[0] = np.nan; tr[0] = np.nan
    st = _wilder(tr, p); pdi = 100*_wilder(pdm, p)/st; mdi = 100*_wilder(mdm, p)/st
    dx = 100*np.abs(pdi-mdi)/(pdi+mdi)
    return _wilder(dx, p), pdi, mdi

def prep_ta(d):
    """Add the indicator arrays the card needs to a strategies.prep() dict (once)."""
    if 'r14' in d: return d
    o, h, l, c, v = d['o'], d['h'], d['l'], d['c'], d['v']
    d['r14'] = rsi(c, 14)
    m = _ema(c, 12)-_ema(c, 26); d['mh'] = m-_ema(m, 9)
    d['adx'], d['pdi'], d['mdi'] = adx(h, l, c)
    d['ib'], d['ia'], *_ = ichimoku(h, l, c)
    wh, wl, wc, wv, wi = resample(d['ts'], o, h, l, c, v, '%G-%V')
    wb, wa, *_ = ichimoku(wh, wl, wc)
    d['wib'] = np.array([wb[k] if k >= 0 else -1 for k in wi]); d['wia'] = np.array([wa[k] if k >= 0 else -1 for k in wi])
    if 'A' not in d:
        from indicators import atr; d['A'] = atr(h, l, c)
    return d

def pivots(h, l, i, look=120, w=3):
    """Confirmed swing highs/lows in (i-look, i-w]: a pivot needs w bars on each side, so none is newer than i-w."""
    PH, PL = [], []
    for j in range(max(w, i-look), i-w+1):
        if h[j] == max(h[j-w:j+w+1]): PH.append((j, h[j]))
        if l[j] == min(l[j-w:j+w+1]): PL.append((j, l[j]))
    return PH, PL

def patterns(d, i):
    """Classic patterns from pivots and price, each (name, vote). Only confirmed breaks vote on reversal patterns."""
    h, l, c, v, A = d['h'], d['l'], d['c'], d['v'], d['A'][i]
    out = []
    if np.isnan(A) or i < 70: return out
    PH, PL = pivots(h, l, i, 60)
    tol = 0.6*A
    # double top / bottom: last two swing highs (lows) within 0.6 ATR, >=8 bars apart; votes once price breaks the neckline
    if len(PH) >= 2:
        (j1, p1), (j2, p2) = PH[-2], PH[-1]
        if j2-j1 >= 8 and abs(p1-p2) <= tol and c[i] < min(p1, p2):
            neck = min(l[j1:j2+1])
            if c[i] < neck: out.append((f"double top broke neckline {F(neck)}", -1))
            elif c[i] < neck+1.5*A: out.append((f"double top forming (tops {F(p1)}/{F(p2)}, neckline {F(neck)})", 0))
    if len(PL) >= 2:
        (j1, p1), (j2, p2) = PL[-2], PL[-1]
        if j2-j1 >= 8 and abs(p1-p2) <= tol and c[i] > max(p1, p2):
            neck = max(h[j1:j2+1])
            if c[i] > neck: out.append((f"double bottom broke neckline {F(neck)}", 1))
            elif c[i] > neck-1.5*A: out.append((f"double bottom forming (lows {F(p1)}/{F(p2)}, neckline {F(neck)})", 0))
    # head and shoulders / inverse: middle swing beyond both shoulders by >=1 ATR, shoulders within 1 ATR of each other
    if len(PH) >= 3:
        (a, pa), (b, pb), (e, pe) = PH[-3:]
        if pb-max(pa, pe) >= A and abs(pa-pe) <= A:
            neck = min(min(l[a:b+1]), min(l[b:e+1]))
            if c[i] < neck: out.append((f"head & shoulders broke neckline {F(neck)}", -1))
            elif c[i] < pe: out.append((f"head & shoulders forming (neckline {F(neck)})", 0))
    if len(PL) >= 3:
        (a, pa), (b, pb), (e, pe) = PL[-3:]
        if min(pa, pe)-pb >= A and abs(pa-pe) <= A:
            neck = max(max(h[a:b+1]), max(h[b:e+1]))
            if c[i] > neck: out.append((f"inverse H&S broke neckline {F(neck)}", 1))
            elif c[i] > pe: out.append((f"inverse H&S forming (neckline {F(neck)})", 0))
    # flags: a >=3 ATR pole in <=12 bars, then 3-12 bars giving back <=50% on lighter volume
    for side in (1, -1):
        seg = h[i-15:i+1] if side == 1 else -l[i-15:i+1]
        jm = i-15+int(np.argmax(seg)); fl = i-jm
        if 3 <= fl <= 12 and jm-12 >= 0:
            if side == 1:
                base = min(l[jm-12:jm+1]); pole = h[jm]-base; back = h[jm]-min(l[jm+1:i+1])
            else:
                base = max(h[jm-12:jm+1]); pole = base-l[jm]; back = max(h[jm+1:i+1])-l[jm]
            if pole >= 3*A and back <= 0.5*pole and np.mean(v[jm+1:i+1]) < np.mean(v[jm-5:jm+1]):
                lvl = max(h[jm+1:i]) if side == 1 else min(l[jm+1:i])
                out.append(((f"bull flag (pole {pole/A:.1f} ATR, trigger {F(lvl)})" if side == 1 else f"bear flag (pole {pole/A:.1f} ATR, trigger {F(lvl)})"), side))
    # triangles from the last 20 bars of swings (w=2 pivots for resolution)
    ph, pl = pivots(h, l, i, 25, 2)
    if len(ph) >= 2 and len(pl) >= 2:
        sh = np.polyfit([j for j, _ in ph], [p for _, p in ph], 1)[0]*20/A
        sl = np.polyfit([j for j, _ in pl], [p for _, p in pl], 1)[0]*20/A
        top, bot = ph[-1][1], pl[-1][1]
        if sh < -0.5 and sl > 0.5: out.append(("symmetrical triangle" + (" broke UP" if c[i] > top else " broke DOWN" if c[i] < bot else f" (break {F(bot)}-{F(top)})"), 1 if c[i] > top else -1 if c[i] < bot else 0))
        elif abs(sh) <= 0.5 and sl > 0.5: out.append((f"ascending triangle (flat top {F(top)})", 1))
        elif sh < -0.5 and abs(sl) <= 0.5: out.append((f"descending triangle (flat floor {F(bot)})", -1))
    # tight base / range (20 bars inside 3.5 ATR) and its break
    hi, lo = max(h[i-20:i]), min(l[i-20:i])
    if hi-lo <= 3.5*A:
        rv = v[i]/d['v50'][i] if d['v50'][i] else np.nan
        if c[i] > hi: out.append((f"broke a 20-day base {F(lo)}-{F(hi)} UP (volume {rv:.1f}x)", 1))
        elif c[i] < lo: out.append((f"broke a 20-day base {F(lo)}-{F(hi)} DOWN (volume {rv:.1f}x)", -1))
        else: out.append((f"inside a 20-day base {F(lo)}-{F(hi)}", 0))
    return out

def rsi_div(d, i):
    """Regular divergence on the last two confirmed swings within 40 bars."""
    h, l, r = d['h'], d['l'], d['r14']
    PH, PL = pivots(h, l, i, 40)
    if len(PH) >= 2:
        (a, pa), (b, pb) = PH[-2:]
        if pb > pa and r[b] < r[a]-2 and i-b <= 15: return ("bearish RSI divergence (higher high, lower RSI)", -1)
    if len(PL) >= 2:
        (a, pa), (b, pb) = PL[-2:]
        if pb < pa and r[b] > r[a]+2 and i-b <= 15: return ("bullish RSI divergence (lower low, higher RSI)", 1)
    return ("no RSI divergence", 0)

def card(d, i, h4=None, sc=1.0, px=None):
    """Votes for bar i. h4 = optional 4h Ichimoku dict from scan.json (live only); sc scales text to perp prices;
    px = live price (perp units) for support/resistance."""
    global _SC; _SC = sc
    prep_ta(d)
    c, A = d['c'], d['A']; V = []
    def ich(lbl, b, a):
        if b < 0: return (f"{lbl} Ichimoku n/a", 0)
        return (f"{lbl} Ichimoku {b}/5 bull, {a}/5 bear", 1 if b >= 4 else -1 if a >= 4 else 0)
    V.append(('Ichimoku D',) + ich('daily', int(d['ib'][i]), int(d['ia'][i])))
    V.append(('Ichimoku W',) + ich('weekly', int(d['wib'][i]), int(d['wia'][i])))
    if h4: V.append(('Ichimoku 4h', f"4h Ichimoku {h4['score']}/5 bull, {h4['bear']}/5 bear", 1 if h4['score'] >= 4 else -1 if h4['bear'] >= 4 else 0))
    s50, s200 = d['s50'][i], d['s200'][i]
    ma = 1 if c[i] > s50 > s200 else -1 if c[i] < s50 < s200 else 0
    V.append(('MAs', f"close {'>' if c[i] > s50 else '<'} SMA50 {F(s50)}, SMA50 {'>' if s50 > s200 else '<'} SMA200 {F(s200)}" if not np.isnan(s200) else 'SMA200 n/a', ma))
    r = d['r14'][i]
    V.append(('RSI14', f"RSI14 {r:.0f}" + (" (overbought)" if r > 70 else " (oversold)" if r < 30 else ""), 1 if r > 55 else -1 if r < 45 else 0))
    t, vt = rsi_div(d, i); V.append(('RSI div', t, vt))
    mh = d['mh']; mv = 1 if mh[i] > 0 and mh[i] > mh[i-1] else -1 if mh[i] < 0 and mh[i] < mh[i-1] else 0
    V.append(('MACD', f"MACD histogram {mh[i]*_SC:+.2f} ({'rising' if mh[i] > mh[i-1] else 'falling'})", mv))
    ax, pd_, md_ = d['adx'][i], d['pdi'][i], d['mdi'][i]
    V.append(('ADX', f"ADX {ax:.0f} ({'trending' if ax > 20 else 'no trend'}), +DI {pd_:.0f} / -DI {md_:.0f}", (1 if pd_ > md_ else -1) if ax > 20 else 0))
    up = d['c'][i-19:i+1] > d['c'][i-20:i]; vv = d['v'][i-19:i+1]
    ud = vv[up].sum()/max(vv[~up].sum(), 1e-9) if vv.sum() > 0 else np.nan
    rv = d['v'][i]/d['v50'][i] if d['v50'][i] else np.nan
    V.append(('Volume', f"20d up/down volume {ud:.2f} ({'accumulation' if ud > 1.2 else 'distribution' if ud < 0.8 else 'balanced'}), today {rv:.1f}x avg" if not np.isnan(ud) else 'volume n/a', 1 if ud > 1.2 else -1 if ud < 0.8 else 0))
    P = patterns(d, i)
    pv = int(np.sign(sum(x for _, x in P)))
    V.append(('Pattern', '; '.join(t for t, _ in P) if P else 'no pattern', pv))
    PH, PL = pivots(d['h'], d['l'], i, 120)
    ref = px/sc if px else c[i]
    res = min([p for _, p in PH if p > ref], default=None); sup = max([p for _, p in PL if p < ref], default=None)
    return dict(votes=V, sup=sup*sc if sup else None, res=res*sc if res else None)

def agree(cd, side):
    """(agreeing, voting) for side +1 long / -1 short."""
    vs = [x for *_, x in cd['votes'] if x != 0]
    return sum(1 for x in vs if x == side), len(vs)

def fmt(cd, side, P=lambda x: f"{x:,.2f}"):  # sup/res are already in perp prices
    a, n = agree(cd, side); tot = len(cd['votes'])
    lines = [f"TA {a}/{tot} agree, {n-a} against, {tot-n} neutral" + (f"  ·  support {P(cd['sup'])}" if cd['sup'] else '') + (f"  ·  resistance {P(cd['res'])}" if cd['res'] else '')]
    for k, t, x in cd['votes']:
        mark = '·' if x == 0 else ('+' if x == side else '-')
        lines.append(f"{mark} {t}")
    return lines
