"""Daily-bar tests of the research note okx-stock-perp-strategies.md (19 Nov 2026), 10y Yahoo daily, US-listed single
stocks of the HL/OKX universe (ETFs, leveraged ETFs and Asian listings out). Rules written here BEFORE the first run,
taken from the note; [our choice] parameters are the note's. Mechanics fixes only, never tuned on P&L.

Costs (strategies.py): 0.05% fee per side per leg (0.1% round trip), funding 5.5%/yr paid by longs / received by shorts
per calendar day (nets ~0 on pairs). Every entry is at the NEXT open after the signal close unless stated.
Gates, per trade: t clustered by ENTRY DAY; halves 2016-22 vs 2023-26; mean after dropping the best 10 trades;
+0.05%/side extra slippage per leg; equity path at 0.5% risk per trade (R = pnl / stop distance) -> max DD and
longest losing streak. Directional rules are judged on excess vs the equal-weight universe over the same bars;
market-neutral rules on net return with |beta| < 0.2 (beta of trade pnl on the market's return over the trade).

#1 No-news shock reversal, LONG (Savor 2012). r = close-to-close return; beta over the prior 60 days on the EW market;
   AR = r - beta*r_mkt. Trigger A: AR <= -3 x the stock's 20d sd of daily returns. Trigger B: AR <= -10%.
   Sector guard: the stock's sector EW basket (or the market for names without a sector) fell less than 3% that day.
   No news feed or earnings calendar is available (Yahoo chart API returns no earnings events, no yfinance), so the
   main run has NO news filter. Proxy variant [our choice]: skip shocks where the opening gap is at least half the
   day's drop (earnings and other overnight news arrive as gaps). Entry next open; stop 1.5 x ATR14 under entry;
   exit when price recovers 50% of the shock-day drop, or at the close of trading day 5. Stop and target on the
   same bar -> stop (pessimistic). One position per name.
#2 High-VIX within-sector reversal, market-neutral (Nagel 2012; Da, Liu & Schaumburg 2014). Regime: prior-day VIX
   close >= 25 (A) or >= its trailing 252-day 80th percentile (B). Sectors hand-mapped below, >= 4 names with data.
   Shares outstanding unavailable: the turnover filter is proxied by dropping the top third of the universe by
   20-day dollar volume. No earnings filter (no calendar). Signal at close: 5d return minus the sector EW 5d return;
   long the most negative, short the most positive in the same sector, equal dollars; max 3 pairs open (widest
   spread first), one per sector. Exit after 5 trading days, or at a close where the long leg's relative return is
   >= 0 and the short leg's <= 0. Pair stop: combined P&L <= -3% of one leg's notional, checked on closes
   (-$2.25 on $75 legs). P&L is per dollar of one leg; two legs of costs.
#3 Avellaneda-Lee residual s-score vs the sector EW basket of the OTHER names. 60-day window: OLS of stock returns on
   basket returns -> residuals; X = cumsum; AR(1) X[k+1] = a + b X[k]; kappa = -ln(b)*252 > 8.4; m = a/(1-b);
   sigma_eq = sqrt(var(zeta)/(1-b^2)); s = -(m - mean m across names that day)/sigma_eq (X ends at 0 by construction).
   Open long stock / short beta x basket when s < -1.25, short stock / long beta x basket when s > +1.25; close longs
   when s > -0.5, shorts when s < +0.75; time stop 5 trading days; pair stop -3% of stock-leg notional on closes.
   Hedge cost 0.1% x |beta| (a basket of perps costs at least that).
#4 Short-term momentum in high-turnover names (Medhat & Schmeling 2022). Weekly, at the week's last close: names in the
   top third by 20d dollar volume; signal 21d return (A) or return t-21..t-3 (B). Long the top 2, short the bottom 2:
   two pairs (1st vs last, 2nd vs 2nd-last), 5-day hold, pair stop -3% on closes. Long-only RS variant (C): when QQQ's
   21d return < 0, long the top 2 that beat QQQ over 21d, each hedged 1:1 with a QQQ short.
#6 Overnight tug of war (Lou, Polk & Skouras 2019). Overnight return = open / previous close - 1. At each close, the
   top quintile by the 21-day sum of overnight returns is bought at the close and sold at the next open; Fridays
   skipped [our choice]. One trade = that night's equal-weight basket; excess = minus the universe's overnight
   return the same night. R uses the names' 20d mean |overnight return| as the stop distance.
#7 Turn of month (McConnell & Xu 2008). Long at the close of the second-to-last trading day of the month, exit at the
   close of trading day +3 (4 daily returns). On the EW single-stock basket 2016-26 and on SPY 2006-26 (Yahoo max).
   Stop 1.5 x the instrument's ATR14 on closes. Gate: excess vs the instrument's average 4-day return on all days.
Skipped: #8 leveraged-ETF pair short (short-volatility payoff: small frequent wins, rare large losses, the opposite of
lose small / win big; the note itself says don't run it on $450). #10 earnings premium (no earnings calendar, and by
the note's own numbers 0.20% gross on large caps is below the 0.4% two-leg cost). #5 and #9 are intraday / OKX-only.
python3 research4.py"""
import json, time, urllib.request
import numpy as np
from data import universe, load
from indicators import atr

FEE, FUND, SLIP = 0.001, 0.055, 0.001     # round trip per leg; funding per year; slippage stress per leg round trip
NONUS = {'000660.KS', '005930.KS', '9984.T', '285A.T'}
ETF = {'EWY', 'EWJ', 'EWZ', 'SMH', 'DRAM', 'SOXL', 'KORU', 'SNXX', 'STRC', 'SKHY', 'SHAZ'}
SECTOR = {'semis': 'NVDA INTC AMD MU TSM ARM ASML AVGO QCOM AMAT MRVL LITE WDC',
          'tech': 'AAPL MSFT GOOGL AMZN META NFLX ORCL IBM DELL CRWD PLTR TTWO BB',
          'crypto': 'HOOD COIN MSTR CRCL IREN',
          'ai-infra': 'CRWV NBIS BE CBRS'}
SEC = {t: s for s, v in SECTOR.items() for t in v.split()}

# ---------- aligned panel on the QQQ calendar ----------
cal = [time.strftime('%Y-%m-%d', time.gmtime(b['t'])) for b in load('QQQ')]
D = len(cal); di = {d: i for i, d in enumerate(cal)}
names = [t for c, t in universe() if t not in NONUS | ETF and (load(t) or []) and len(load(t)) >= 80]
N = len(names)
O, H, L, C, V = (np.full((D, N), np.nan) for _ in range(5))
for k, t in enumerate(names):
    for b in load(t):
        i = di.get(time.strftime('%Y-%m-%d', time.gmtime(b['t'])))
        if i is not None:
            O[i, k], H[i, k], L[i, k], C[i, k], V[i, k] = b['o'], b['h'], b['l'], b['c'], b['v']
qqq = np.array([b['c'] for b in load('QQQ')])
vixd = {time.strftime('%Y-%m-%d', time.gmtime(b['t'])): b['c'] for b in load('^VIX')}
VIX = np.array([vixd.get(d, np.nan) for d in cal])
yr = np.array([int(d[:4]) for d in cal])
wd = np.array([time.strptime(d, '%Y-%m-%d').tm_wday for d in cal])
with np.errstate(invalid='ignore', divide='ignore'):
    R = np.vstack([np.full(N, np.nan), C[1:] / C[:-1] - 1])
    ON = np.vstack([np.full(N, np.nan), O[1:] / C[:-1] - 1])
    cnt = np.sum(~np.isnan(R), 1)
    RM = np.where(cnt >= 8, np.nanmean(R, 1), np.nan)
    ONM = np.where(cnt >= 8, np.nanmean(ON, 1), np.nan)
LVL = np.cumprod(np.nan_to_num(RM) + 1)
ATR = np.full((D, N), np.nan)
for k in range(N):
    ok = ~np.isnan(C[:, k])
    if ok.sum() > 20:
        ATR[ok, k] = atr(H[ok, k], L[ok, k], C[ok, k])
DV = np.full((D, N), np.nan)
for i in range(20, D):
    DV[i] = np.nanmean((C * V)[i - 19:i + 1], 0)
secidx = {s: [k for k, t in enumerate(names) if SEC.get(t) == s] for s in SECTOR}


with np.errstate(invalid='ignore'):
    OCM = np.nanmean(C / O - 1, 1)     # EW open->close return per day


def mkt(a, b):
    """EW market return from the OPEN after signal close a (our entry) to close b."""
    return (1 + OCM[a + 1]) * LVL[b] / LVL[a + 1] - 1


def rec(day, ret, side, legs, stop, a, b, mret=None):
    """One trade: entry signal index day, net return per leg-dollar, stop distance (fraction) for R."""
    m = mkt(a, b) if mret is None else mret
    return dict(day=day, yr=yr[day], pnl=ret, exc=ret - side * m if side else ret, legs=legs, R=ret / stop, m=m)


# ---------- #1 shock reversal ----------
def shock(trig, proxy):
    out = []
    busy = np.zeros(N, int)
    for i in range(61, D - 6):
        for k in range(N):
            if busy[k] > i or np.isnan(R[i, k]) or np.isnan(O[i + 1, k]):
                continue
            x, m = R[i - 60:i, k], RM[i - 60:i]
            ok = ~np.isnan(x) & ~np.isnan(m)
            if ok.sum() < 50 or np.isnan(RM[i]):
                continue
            beta = np.polyfit(m[ok], x[ok], 1)[0]
            ar = R[i, k] - beta * RM[i]
            sd = np.nanstd(R[i - 20:i, k], ddof=1)
            if not (ar <= -3 * sd if trig == 'A' else ar <= -0.10):
                continue
            s = SEC.get(names[k])
            peers = [j for j in secidx.get(s, []) if j != k and not np.isnan(R[i, j])]
            g = np.mean(R[i, peers]) if len(peers) >= 3 else RM[i]
            if g <= -0.03:
                continue
            if proxy and abs(O[i, k] / C[i - 1, k] - 1) >= 0.5 * abs(R[i, k]):
                continue
            e = O[i + 1, k]; st = e - 1.5 * ATR[i, k]
            tg = C[i, k] + 0.5 * (C[i - 1, k] - C[i, k])
            if st >= e:
                continue
            px, j = None, i + 1
            if e >= tg:
                px = e
            while px is None and j <= min(i + 5, D - 1):
                if np.isnan(L[j, k]):
                    j += 1; continue
                if L[j, k] <= st: px = min(O[j, k], st) if j > i + 1 else st; break
                if H[j, k] >= tg: px = max(O[j, k], tg) if j > i + 1 else tg; break
                if j == i + 5: px = C[j, k]; break
                j += 1
            if px is None or np.isnan(px):
                continue
            j = min(j, D - 1)
            ret = px / e - 1 - FEE - FUND * (j - i) * 1.4 / 365
            out.append(rec(i, ret, 1, 1, (e - st) / e, i, j))
            busy[k] = j + 1
    return out


# ---------- pair engine: legs = [(k or 'Q', side, weight)], closes-based exits ----------
def leg_px(k, idx, kind='C'):
    if k == 'Q':
        return qqq[idx]
    return (O if kind == 'O' else C)[idx, k]


def pair_ret(legs, e_idx, j, e_px):
    tot = 0
    for (k, s, w), ep in zip(legs, e_px):
        p = leg_px(k, j)
        if np.isnan(p):
            return np.nan
        tot += s * w * (p / ep - 1)
    return tot


def run_pair(i, legs, exit_fn, maxd=5, stop=0.03):
    """Enter at open i+1 (QQQ leg: close i, we have no QQQ opens in the panel), exit on closes."""
    e_px = [leg_px(k, i, 'C') if k == 'Q' else O[i + 1, k] for k, s, w in legs]
    if any(np.isnan(p) for p in e_px):
        return None
    cost = FEE * sum(abs(w) for k, s, w in legs)
    for j in range(i + 1, min(i + maxd, D - 1) + 1):
        r = pair_ret(legs, i + 1, j, e_px)
        if np.isnan(r):
            continue
        if r <= -stop or j == i + maxd or exit_fn(j):
            return j, r - cost, sum(abs(w) for k, s, w in legs)
    return None


def rel5(i, k, members):
    if i < 5 or np.isnan(C[i, k]) or np.isnan(C[i - 5, k]):
        return np.nan
    peers = [j for j in members if not np.isnan(C[i, j]) and not np.isnan(C[i - 5, j])]
    return C[i, k] / C[i - 5, k] - 1 - np.mean([C[i, j] / C[i - 5, j] - 1 for j in peers])


def vix_rev(variant):
    out, open_until = [], {}
    p80 = np.array([np.nanpercentile(VIX[max(0, i - 252):i], 80) if i > 20 else np.nan for i in range(D)])
    for i in range(253, D - 6):
        v = VIX[i - 1]
        if not (v >= 25 if variant == 'A' else v >= p80[i - 1]):
            continue
        dv = DV[i]; cut = np.nanpercentile(dv, 200 / 3) if np.sum(~np.isnan(dv)) >= 9 else np.inf
        cands = []
        for s, mem in secidx.items():
            if open_until.get(s, 0) > i:
                continue
            live = [k for k in mem if not np.isnan(C[i, k]) and not np.isnan(C[i - 5, k])]
            if len(live) < 4:
                continue
            rr = {k: rel5(i, k, live) for k in live if not dv[k] >= cut}
            rr = {k: x for k, x in rr.items() if not np.isnan(x)}
            if len(rr) < 2:
                continue
            lo, hi = min(rr, key=rr.get), max(rr, key=rr.get)
            cands.append((rr[hi] - rr[lo], s, lo, hi, live))
        n_open = sum(1 for s, u in open_until.items() if u > i)
        for spread, s, lo, hi, live in sorted(cands, reverse=True)[:max(0, 3 - n_open)]:
            ex = lambda j, lo=lo, hi=hi, live=live: rel5(j, lo, live) >= 0 and rel5(j, hi, live) <= 0
            r = run_pair(i, [(lo, 1, 1), (hi, -1, 1)], ex)
            if r:
                j, ret, legs = r
                out.append(rec(i, ret, 0, legs, 0.03, i, j)); open_until[s] = j + 1
    return out


def sscore():
    out = []
    busy = np.zeros(N, int)
    S = np.full((D, N), np.nan); B = np.full((D, N), np.nan); F = np.full((D, N), np.nan)
    for s, mem in secidx.items():
        for k in mem:
            oth = [j for j in mem if j != k]
            F[:, k] = np.where(np.sum(~np.isnan(R[:, oth]), 1) >= 3, np.nanmean(R[:, oth], 1), np.nan)
    for i in range(61, D):
        mm = {}
        for k in range(N):
            y, x = R[i - 59:i + 1, k], F[i - 59:i + 1, k]
            if np.isnan(y).any() or np.isnan(x).any():
                continue
            b1, a1 = np.polyfit(x, y, 1)
            X = np.cumsum(y - (a1 + b1 * x))
            b, a = np.polyfit(X[:-1], X[1:], 1)
            if not 0 < b < 1 or -np.log(b) * 252 <= 8.4:
                continue
            z = X[1:] - (a + b * X[:-1])
            mm[k] = (a / (1 - b), np.sqrt(np.var(z) / (1 - b * b)), b1)
        if len(mm) >= 5:
            mbar = np.mean([v[0] for v in mm.values()])
            for k, (m, sg, b1) in mm.items():
                S[i, k] = -(m - mbar) / sg; B[i, k] = b1
    # basket price index per stock (for the hedge leg), cumulative from F
    FP = np.cumprod(1 + np.nan_to_num(F), 0)
    for i in range(61, D - 6):
        for k in range(N):
            if busy[k] > i or np.isnan(S[i, k]) or np.isnan(O[i + 1, k]):
                continue
            side = 1 if S[i, k] < -1.25 else -1 if S[i, k] > 1.25 else 0
            if not side:
                continue
            beta = B[i, k]; e = O[i + 1, k]; fe = FP[i, k]   # hedge entered at the basket close i (no basket opens)
            res = None
            for j in range(i + 1, min(i + 5, D - 1) + 1):
                if np.isnan(C[j, k]):
                    continue
                r = side * (C[j, k] / e - 1) - side * beta * (FP[j, k] / fe - 1)
                sj = S[j, k]
                done = (side == 1 and sj > -0.5) or (side == -1 and sj < 0.75)
                if r <= -0.03 or j == i + 5 or done:
                    res = (j, r); break
            if res:
                j, r = res
                out.append(rec(i, r - FEE * (1 + abs(beta)), 0, 1 + abs(beta), 0.03, i, j)); busy[k] = j + 1
    return out


def momentum(variant):
    out = []
    last_of_week = [i for i in range(D - 1) if wd[i + 1] <= wd[i]] + [D - 1]
    for i in last_of_week:
        if i < 30 or i > D - 7:
            continue
        dv = DV[i]; ok = ~np.isnan(dv) & ~np.isnan(C[i]) & ~np.isnan(C[i - 21])
        if ok.sum() < 9:
            continue
        top = np.where(ok & (dv >= np.nanpercentile(dv[ok], 200 / 3)))[0]
        sig = {k: (C[i - 3 if variant == 'B' else i, k] / C[i - 21, k] - 1) for k in top}
        rk = sorted(sig, key=sig.get)
        if variant in 'AB':
            pairs = [[(rk[-1], 1, 1), (rk[0], -1, 1)], [(rk[-2], 1, 1), (rk[1], -1, 1)]]
        else:
            q21 = qqq[i] / qqq[i - 21] - 1
            if q21 >= 0:
                continue
            pairs = [[(k, 1, 1), ('Q', -1, 1)] for k in rk[::-1][:2] if sig[k] > q21]
        for legs in pairs:
            r = run_pair(i, legs, lambda j: False)
            if r:
                j, ret, n = r
                out.append(rec(i, ret, 0, n, 0.03, i, j))
    return out


def overnight():
    out = []
    S21 = np.full((D, N), np.nan); A20 = np.full((D, N), np.nan)
    for i in range(22, D):
        w = ON[i - 20:i + 1]
        S21[i] = np.where(np.sum(~np.isnan(w), 0) == 21, np.nansum(w, 0), np.nan)
        A20[i] = np.nanmean(np.abs(ON[i - 19:i + 1]), 0)
    for i in range(22, D - 1):
        if wd[i] == 4:
            continue
        ok = ~np.isnan(S21[i]) & ~np.isnan(ON[i + 1])
        if ok.sum() < 10:
            continue
        top = np.where(ok & (S21[i] >= np.nanpercentile(S21[i][ok], 80)))[0]
        g = np.mean(ON[i + 1, top])
        ret = g - FEE - FUND / 365
        out.append(dict(day=i, yr=yr[i], pnl=ret, gross=g, exc=ret - ONM[i + 1], legs=1, R=ret / np.mean(A20[i, top]), m=ONM[i + 1]))
    return out


def tom(px, cal_, label_years=None):
    out = []
    n = len(px)
    A = np.array([np.nan] * n)
    tr = np.abs(np.diff(px, prepend=px[0]))
    for i in range(14, n):
        A[i] = tr[i - 13:i + 1].mean()
    mo = [d[:7] for d in cal_]
    base4 = np.nanmean([px[i + 4] / px[i] - 1 for i in range(n - 4)])
    for i in range(1, n - 5):
        # i = second-to-last trading day: month changes between i+1 and i+2
        if mo[i] == mo[i + 1] and mo[i + 1] != mo[i + 2]:
            st = px[i] - 1.5 * A[i]
            j = i + 1
            while j < i + 4 and px[j] > st:
                j += 1
            r = px[j] / px[i] - 1 - FEE - FUND * (j - i) * 1.4 / 365
            out.append(dict(day=i, yr=int(cal_[i][:4]), pnl=r, exc=r - base4, legs=1, R=r / (1.5 * A[i] / px[i]), m=base4))
    return out


def report(name, T, neutral=False):
    if len(T) < 20:
        print(f'{name:44} n={len(T)} too few'); return None
    key = 'pnl' if neutral else 'exc'
    E = np.array([t[key] for t in T]); P = np.array([t['pnl'] for t in T])
    by = {}
    for t, e in zip(T, E):
        by.setdefault(t['day'], []).append(e)
    x = np.array([np.mean(v) for v in by.values()])
    tt = x.mean() / (x.std(ddof=1) / np.sqrt(len(x)))
    Y = np.array([t['yr'] for t in T])
    h1, h2 = E[Y <= 2022].mean() if (Y <= 2022).sum() >= 10 else np.nan, E[Y >= 2023].mean() if (Y >= 2023).sum() >= 10 else np.nan
    ex10 = np.sort(E)[:-10].mean()
    slip = (E - SLIP * np.array([t['legs'] for t in T])).mean()
    order = sorted(range(len(T)), key=lambda q: T[q]['day'])
    eq, peak, dd, streak, worst = 1.0, 1.0, 0, 0, 0
    for q in order:
        r = T[q]['R'] if np.isfinite(T[q]['R']) else 0
        eq *= 1 + 0.005 * max(r, -3)
        peak = max(peak, eq); dd = min(dd, eq / peak - 1)
        streak = streak + 1 if r < 0 else 0; worst = max(worst, streak)
    beta = np.polyfit([t['m'] for t in T], P, 1)[0] if neutral else np.nan
    gate = tt >= 2 and h1 > 0 and h2 > 0 and ex10 > 0 and slip > 0 and (not neutral or abs(beta) < 0.2)
    lead = E.mean() > 0 and tt >= 1
    v = 'PASS' if gate else 'LEAD' if lead else 'FAIL'
    print(f"{name:44}{len(T):5}  net {P.mean()*100:+6.3f}%  {'judged':6} {E.mean()*100:+6.3f}%  t {tt:+5.1f}  16-22 {h1*100:+6.3f}%  "
          f"23-26 {h2*100:+6.3f}%  ex10 {ex10*100:+6.3f}%  slip {slip*100:+6.3f}%  DD {dd*100:5.1f}% streak {worst:3d}"
          + (f"  beta {beta:+.2f}" if neutral else '') + f"  win {np.mean(P > 0)*100:3.0f}%  {v}")
    return v


if __name__ == '__main__':
    print(f'{N} US single stocks, {cal[0]}..{cal[-1]}; directional judged on excess vs EW universe, neutral on net\n')
    for trig in 'AB':
        for proxy in (False, True):
            report(f"#1 shock reversal {'AR<=-3sd' if trig == 'A' else 'AR<=-10%'}{' +gap proxy' if proxy else ''}", shock(trig, proxy))
    report('#2 VIX>=25 within-sector reversal', vix_rev('A'), True)
    report('#2 VIX>=p80 within-sector reversal', vix_rev('B'), True)
    report('#3 Avellaneda-Lee s-score vs sector', sscore(), True)
    report('#4 momentum top-DV, 21d, pairs', momentum('A'), True)
    report('#4 momentum top-DV, t-21..t-3, pairs', momentum('B'), True)
    report('#4 RS leaders when QQQ 21d<0, QQQ-hedged', momentum('C'), True)
    on = overnight()
    report('#6 overnight top quintile, close->open', on)
    print(f"{'':44}gross per night {np.mean([t['gross'] for t in on])*100:+.3f}% vs 0.1% round trip + funding")
    basket = np.cumprod(1 + np.nan_to_num(RM))
    report('#7 turn of month, EW basket 2016-26', tom(basket, cal))
    u = f'https://query1.finance.yahoo.com/v8/finance/chart/SPY?period1=1136073600&period2={int(time.time())}&interval=1d'   # range=max returns monthly bars
    d = json.load(urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent': 'Mozilla/5.0'}), timeout=30))['chart']['result'][0]
    spc = [time.strftime('%Y-%m-%d', time.gmtime(t)) for t in d['timestamp']]
    sp = np.array(d['indicators']['adjclose'][0]['adjclose'], float)
    keep = [i for i, x in enumerate(spc) if x >= '2006-01-01' and not np.isnan(sp[i])]
    report('#7 turn of month, SPY 2006-26', tom(sp[keep], [spc[i] for i in keep]))
