"""Multi-strategy paper book on OKX stock perps (19 Nov 2026, Pedro: "you have a whole bunch of instruments and strategies").
Every candidate rule runs at once on every liquid OKX stock perp (24h volume >= $2M), sharing one paper account:
$400, max 2x leverage (open notional <= 2x equity), each trade risks 0.5% of equity, notional clamped $50-$200,
skipped if the $50 floor means > 1% risk; total open risk <= 6%; <= 4 positions per sleeve (correlation guard);
one position per name, 0.05% fee + 0.05% slippage per side. Daily bars = OKX 1Dutc (perp trades 24/7).
Signals on the last completed daily bar, entry at the next bar's open, stops checked on every bar incl. today's live
one, rule exits on daily closes. None of these rules has passed the gates (signal-quant-role): this is the live
league table that decides which earn a place. 10y backtest per sleeve (Yahoo daily, excess vs universe) in SLEEVES.
Intraday sleeve ORB runs separately (paper.py) and is read into the report.
Futures gate (from the 2026-11-24 session, user decision 23 Nov 2026; gate.py): on a GATED day (pre-open S&P futures
> 1.5% from the prior 16:00 ET close) no new SHORT positions are opened: the signal is logged 'skipped: futures_gate'
and tracked as a shadow like any other skip. Longs and existing positions are untouched. Missing gate -> fail-open.
python3 book.py            -> update positions, open new signals, print the book"""
import glob, json, os, sys, time, urllib.parse, urllib.request
from datetime import datetime, timezone
import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '../hl-stocks'))
from indicators import ema, sma, atr, rsi, rmax, shift
import gate

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.normpath(os.path.join(HERE, '../../data/okx-stocks'))
D1, BOOK = f'{DATA}/1d', f'{DATA}/paper/book.json'
os.makedirs(D1, exist_ok=True); os.makedirs(f'{DATA}/paper', exist_ok=True)
EQ0, LEV, RISK, NMIN, NMAX, FEE, SLIP, MINVOL = 400.0, 2.0, 0.005, 50.0, 200.0, 0.0005, 0.0005, 2e6
MAXRISK, BOOKRISK, PER_SLEEVE = 0.01, 0.06, 4   # skip a trade the $50 floor pushes over 1% risk; 6% total open risk; 4 per sleeve
# sleeve -> (side, 10y backtest note); order = priority when the leverage cap binds
SLEEVES = {'B1 value-area breakdown short': (-1, '+0.32% vs universe, t 3.4, hold ~4d (concentrated)'),
           'Downtrend EMA retest short': (-1, '+0.08% vs universe, t 1.4, win 21%'),
           'RSI(2) short': (-1, '+0.19% vs universe, t 0.4, win 65%'),
           'RSI(2) long': (1, '+0.17% vs universe, t -0.6, win 68%'),
           'Luk EMA pullback long': (1, '+0.26% vs universe, t 0.3, win 21%, fat winners')}


def get(url):
    for i in range(5):
        try:
            r = json.load(urllib.request.urlopen(urllib.request.Request(url, headers={'user-agent': 'Mozilla/5.0 dexter'}), timeout=20))
            if r.get('code') == '0':
                return r['data']
        except Exception:
            pass
        time.sleep(1.5 * (i + 1))
    return None


def universe():
    ins = get('https://www.okx.com/api/v5/public/instruments?instType=SWAP') or []
    stk = {i['instId'] for i in ins if i.get('instCategory') == '3' and i['state'] == 'live'}
    tk = get('https://www.okx.com/api/v5/market/tickers?instType=SWAP') or []
    return sorted(x['instId'][:-10] for x in tk if x['instId'] in stk and float(x['volCcy24h']) * float(x['last']) >= MINVOL)


def daily(sym):
    """All 1Dutc bars since listing [t, o, h, l, c, usd_vol, confirmed]; cache refreshed after 30 min."""
    p = f'{D1}/{sym}.json'
    if os.path.exists(p) and time.time() - os.path.getmtime(p) < 1800:
        return json.load(open(p))
    bars, after = {}, ''
    while True:
        rows = get(f'https://www.okx.com/api/v5/market/history-candles?instId={sym}-USDT-SWAP&bar=1Dutc&limit=100{after}')
        time.sleep(0.12)
        if not rows:
            break
        for x in rows:
            bars[int(x[0])] = [int(x[0]), float(x[1]), float(x[2]), float(x[3]), float(x[4]), float(x[7]), x[8] == '1']
        if len(rows) < 100:
            break
        after = f'&after={rows[-1][0]}'
    out = sorted(bars.values())
    json.dump(out, open(p, 'w'))
    return out


YF = {'SAMSUNG': '005930.KS', 'SKHYNIX': '000660.KS', 'ZHONGJI': '300308.SZ'}   # OKX name -> Yahoo ticker when they differ


def yahoo(sym):
    """Underlying's 10y Yahoo daily bars {date: [o, h, l, c, shares]}, cached a day; {} when Yahoo has nothing."""
    p = f'{DATA}/yahoo/{sym}.json'
    if os.path.exists(p) and time.time() - os.path.getmtime(p) < 86400:
        return json.load(open(p))
    out = {}
    try:
        u = f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(YF.get(sym, sym))}?range=10y&interval=1d'
        r = json.load(urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent': 'Mozilla/5.0'}), timeout=20))['chart']['result'][0]
        q, tz = r['indicators']['quote'][0], r['meta'].get('gmtoffset', 0)
        for ts, o, h, l, c, v in zip(r['timestamp'], q['open'], q['high'], q['low'], q['close'], q['volume']):
            if None not in (o, h, l, c):
                out[datetime.fromtimestamp(ts + tz, timezone.utc).strftime('%Y-%m-%d')] = [o, h, l, c, v or 0]
    except Exception:
        pass
    os.makedirs(os.path.dirname(p), exist_ok=True); json.dump(out, open(p, 'w'))
    return out


def stitch(sym, bars):
    """Young perps: prepend the underlying's pre-listing daily bars so the 50/63/200-day context exists from day one.
    Scaled at the seam: k = median perp/stock close ratio over the first 10 shared days (handles FX, units, and
    splits later in the overlap), kept only if those 10 days agree within 3% on the median day. (No seam-jump test:
    listing-day perp prints run up to 20%+ off the stock and would reject good joins.)
    (Not a correlation of daily changes: Asian closes are ~15h before the perp's UTC-midnight bar.) Signals still fire only
    on perp bars; returns (bars, n_prepended)."""
    if len(bars) >= 260:
        return bars, 0
    y = yahoo(sym)
    day = lambda t: datetime.fromtimestamp(t / 1000, timezone.utc).strftime('%Y-%m-%d')
    pc = {day(b[0]): b[4] for b in bars if b[6]}
    both = sorted(set(pc) & set(y))
    if len(both) < 10:
        return bars, 0
    a, b = np.array([pc[k] for k in both]), np.array([y[k][3] for k in both])
    k = float(np.median(a[:10] / b[:10]))
    if np.median(np.abs(a[:10] / (k * b[:10]) - 1)) > 0.03:
        return bars, 0
    first = day(bars[0][0])
    pre = [[int(datetime.strptime(dt, '%Y-%m-%d').replace(tzinfo=timezone.utc).timestamp() * 1000),
            o * k, h * k, l * k, c * k, v * c * k, True] for dt, (o, h, l, c, v) in sorted(y.items()) if dt < first]
    if not pre:
        return bars, 0
    return pre + bars, len(pre)


def funding(sym):
    """Last ~100 settled funding rates [[t_ms, rate]] (~33 days at 8h), cached 30 min. Positive = longs pay shorts."""
    p = f'{DATA}/paper/funding/{sym}.json'
    if os.path.exists(p) and time.time() - os.path.getmtime(p) < 1800:
        return json.load(open(p))
    r = get(f'https://www.okx.com/api/v5/public/funding-rate-history?instId={sym}-USDT-SWAP&limit=100') or []
    out = sorted([int(x['fundingTime']), float(x['realizedRate'] or x['fundingRate'])] for x in r)
    os.makedirs(os.path.dirname(p), exist_ok=True); json.dump(out, open(p, 'w'))
    return out


def funding_paid(sym, side, t0, t1):
    """Fraction of notional paid (+) or received (-) by a position of this side between t0 and t1 (ms)."""
    return side * sum(r for t, r in funding(sym) if t0 < t <= t1)


def squeeze_risk(sym):
    """Research 19 Nov (okx research4 F1 mirror): after funding sinks into its own bottom 5% and below zero, the next
    5 days ran +1.4% vs the universe (t 2.9), all from squeezes. Not a long signal; a veto on NEW shorts."""
    f = funding(sym)
    if len(f) < 30:
        return False
    last, prior = f[-1][1], [r for _, r in f[-91:-1]]
    return last < 0 and last <= np.percentile(prior, 5)


def prep(bars):
    a = np.array([b[:6] for b in bars], float)
    d = dict(t=a[:, 0].astype(np.int64), o=a[:, 1], h=a[:, 2], l=a[:, 3], c=a[:, 4], v=a[:, 5])
    c, h, l = d['c'], d['h'], d['l']
    d.update(e9=ema(c, 9), e21=ema(c, 21), e50=ema(c, 50), s5=sma(c, 5), s50=sma(c, 50), s200=sma(c, 200),
             A=atr(h, l, c), r2=rsi(c, 2), r63=c / shift(c, 63) - 1,
             mon=np.array([datetime.fromtimestamp(x / 1000, timezone.utc).strftime('%Y-%m') for x in d['t']]))
    return d


def value_area(h, l, v, step):
    lo = l.min(); nb = int((h.max() - lo) / step) + 1; p = np.zeros(nb)
    for hh, ll, vv in zip(h, l, v):
        a, b = int((ll - lo) / step), int((hh - lo) / step)
        p[a:b + 1] += vv / (b - a + 1)
    poc = int(p.argmax()); a = b = poc; tot = p[poc]
    while tot < 0.7 * p.sum():
        up = p[b + 1] if b + 1 < nb else -1; dn = p[a - 1] if a > 0 else -1
        if up >= dn: b += 1; tot += up
        else: a -= 1; tot += dn
    return lo + a * step, lo + (poc + 0.5) * step


def signals(d, i):
    """Sleeve signals on completed bar i -> list of (sleeve, stop_fn(entry), exit rule name, max days)."""
    o, h, l, c, A = d['o'], d['h'], d['l'], d['c'], d['A']
    e9, e21, e50, out = d['e9'], d['e21'], d['e50'], []
    with np.errstate(invalid='ignore'):
        # B1: first time this month there are 2 closes under the prior calendar month's VAL
        m, prev = d['mon'][i], None
        months = sorted(set(d['mon'][:i + 1]))
        if m in months and months.index(m) >= 1:
            idx = np.where(d['mon'] == months[months.index(m) - 1])[0]
            if len(idx) >= 15:
                val, poc = value_area(h[idx], l[idx], d['v'][idx], np.median(c[idx]) * 0.005)
                below = (c < val) & (d['mon'] == m)
                first = [k for k in range(1, i + 1) if below[k] and below[k - 1]]
                if first and first[0] == i:
                    out.append(('B1 value-area breakdown short', poc + 0.25 * A[i], ('close_above', val + 0.25 * A[i]), 5))
        if i >= 55:
            if e9[i] < e21[i] < e50[i] and e21[i] < e21[i - 5] and h[i] >= e9[i] and c[i] < e21[i] and c[i] < o[i] and c[i] < d['s50'][i]:
                out.append(('Downtrend EMA retest short', h[i - 3:i + 1].max(), ('close_above_e21', None), 30))
            since_hi = 19 - int(np.argmax(h[i - 19:i + 1]))
            if (e9[i] > e21[i] > e50[i] and d['r63'][i] >= 0.15 and 3 <= since_hi <= 7 and l[i] <= e9[i] and c[i] > e21[i]
                    and e21[i] > e21[i - 5] and (c[i] - l[i]) / c[i] <= 0.5 * A[i] / c[i] + 0.02):
                out.append(('Luk EMA pullback long', l[i], ('close_below_e21', None), 60))
        if not np.isnan(d['s200'][i]):
            # original rule has no stop; 2 ATR catastrophe stop added for sizing
            if c[i] > d['s200'][i] and d['r2'][i] < 10:
                out.append(('RSI(2) long', c[i] - 2 * A[i], ('close_above_s5', None), 15))
            if c[i] < d['s200'][i] and d['r2'][i] > 90:
                out.append(('RSI(2) short', c[i] + 2 * A[i], ('close_below_s5', None), 15))
    return out


def rule_exit(rule, d, j, side):
    kind, lvl = rule
    c = d['c'][j]
    return {'close_above': c > (lvl or 0), 'close_above_e21': c > d['e21'][j], 'close_below_e21': c < d['e21'][j],
            'close_above_s5': c > d['s5'][j], 'close_below_s5': c < d['s5'][j]}[kind]


# High-VIX within-sector reversal pairs: SHADOW ONLY (no money). hl-stocks/research4.py #2, 10y: +0.82%/pair net,
# t 2.2 by day, but flat 2023-26, ~0 ex-top-10, beta 0.35 -> a lead that must prove itself live. Rules as tested:
# prior-day VIX close >= 25; per sector (>= 4 live names, top third by 20d $ volume dropped as the turnover proxy)
# 5d return minus the sector EW 5d return; long the most negative, short the most positive, $50 per leg, entry at the
# next open; max 3 pairs, one per sector, widest spread first. Exit after 5 bars, or at a close where the long leg's
# relative return >= 0 and the short leg's <= 0; pair stop at combined P&L <= -3% of one leg, checked on closes.
PAIR = 'VIX sector reversal pairs (shadow)'
SECTORS = {'semis': 'NVDA INTC AMD MU TSM ARM AVGO MRVL LITE WDC SNDK COHR AAOI AXTI SAMSUNG SKHYNIX',
           'tech': 'AAPL MSFT GOOGL AMZN META ORCL TTWO PANW BB',
           'crypto': 'HOOD COIN MSTR CRCL IREN',
           'ai-infra': 'CRWV NBIS BE CBRS'}
LEG = 50.0


def pairs_step(book, data, now):
    vx = yahoo('^VIX')
    vix = vx[max(vx)][3] if vx else float('nan')
    book['vix'] = vix
    done = {s: (d, i) for s, (d, ld) in data.items() for i in [len(d['t']) - (1 if ld else 2)] if i >= 25}

    def rel5(names, i_of):
        r = {s: done[s][0]['c'][i_of[s]] / done[s][0]['c'][i_of[s] - 5] - 1 for s in names}
        m = float(np.mean(list(r.values())))
        return {s: x - m for s, x in r.items()}
    # manage open pairs on completed closes
    still = []
    for pr in book.setdefault('pairs', []):
        names = [n for n in SECTORS[pr['sector']].split() if n in done]
        L, S = done.get(pr['long']), done.get(pr['short'])
        if L is None or S is None:
            still.append(pr); continue
        why = None
        for j in range(pr.get('checked', 0), 99):
            iL, iS = int(np.searchsorted(L[0]['t'], pr['entry_t'])) + j, int(np.searchsorted(S[0]['t'], pr['entry_t'])) + j
            if iL > L[1] or iS > S[1]:
                break
            rl = L[0]['c'][iL] / pr['eL'] - 1; rs = 1 - S[0]['c'][iS] / pr['eS']
            pnl = LEG * (rl + rs) - 4 * FEE * LEG
            pr['checked'] = j + 1; pr['pnl'] = round(float(pnl), 2)
            dt = L[0]['t'][iL]
            i_of = {n: int(np.searchsorted(done[n][0]['t'], dt)) for n in names}
            i_of = {n: k for n, k in i_of.items() if k < len(done[n][0]['t']) and done[n][0]['t'][k] == dt and k >= 5}
            rr = rel5(list(i_of), i_of) if len(i_of) >= 3 else {}
            if pnl <= -0.03 * LEG: why = 'pair stop'
            elif rr.get(pr['long'], -1) >= 0 and rr.get(pr['short'], 1) <= 0: why = 'reverted'
            elif j + 1 >= 5: why = 'time stop'
            if why:
                break
        if why:
            ledger({'ev': 'exit', 'kind': 'shadow', 'sleeve': PAIR, 'sym': f"{pr['long']}/{pr['short']}", 'why': why,
                    'pnl_usd': pr['pnl'], 'days': pr['checked'], 'sector': pr['sector']})
            book.setdefault('pairs_closed', []).append({**pr, 'why': why})
        else:
            still.append(pr)
    book['pairs'] = still
    # new pairs on the last completed bar, regime permitting
    if not vix >= 25:
        return
    busy = {pr['sector'] for pr in book['pairs']}
    cands = []
    for sec, names in SECTORS.items():
        live = [n for n in names.split() if n in done and done[n][1] + 1 < len(done[n][0]['t'])]
        if sec in busy or len(live) < 4:
            continue
        i_of = {n: done[n][1] for n in live}
        if book['seen'].get('pair:' + sec) == int(done[live[0]][0]['t'][i_of[live[0]]]):
            continue
        book['seen']['pair:' + sec] = int(done[live[0]][0]['t'][i_of[live[0]]])
        dv = {n: float(np.mean(done[n][0]['v'][i_of[n] - 19:i_of[n] + 1])) for n in live}
        cut = np.percentile(list(dv.values()), 200 / 3)
        rr = {n: x for n, x in rel5(live, i_of).items() if dv[n] < cut}
        if len(rr) >= 2:
            lo, hi = min(rr, key=rr.get), max(rr, key=rr.get)
            cands.append((rr[hi] - rr[lo], sec, lo, hi, i_of))
    for spread, sec, lo, hi, i_of in sorted(cands, reverse=True)[:max(0, 3 - len(book['pairs']))]:
        dL, dS = done[lo][0], done[hi][0]
        pr = {'sector': sec, 'long': lo, 'short': hi, 'spread': round(float(spread), 4), 'entry_t': int(dL['t'][i_of[lo] + 1]),
              'eL': float(dL['o'][i_of[lo] + 1]) * (1 + SLIP), 'eS': float(dS['o'][i_of[hi] + 1]) * (1 - SLIP), 'vix': vix}
        book['pairs'].append(pr)
        ledger({'ev': 'signal', 'sleeve': PAIR, 'sym': f'{lo}/{hi}', 'decision': 'shadow (no money)', 'sector': sec,
                'spread_5d_pct': round(float(spread) * 100, 2), 'vix': round(vix, 1), 'legs_usd': LEG})


LEDGER = f'{DATA}/ledger.jsonl'     # every signal (taken or skipped), entry and exit: kept in git for the post-mortem


def ledger(ev):
    ev = {'ts': datetime.now(timezone.utc).isoformat()[:19] + 'Z', 'src': 'book', **ev}
    open(LEDGER, 'a').write(json.dumps(ev, default=float) + '\n')


def main():
    book = json.load(open(BOOK)) if os.path.exists(BOOK) else {'equity': EQ0, 'open': [], 'closed': [], 'seen': {}}
    syms = universe()
    data = {}
    for s in syms:
        b = daily(s)
        if len(b) >= 30:
            b, npre = stitch(s, b)
            d = prep(b)
            d['npre'] = npre
            data[s] = (d, bool(b[-1][6]))
    now = datetime.now(timezone.utc)
    G = gate.load(datetime.now(gate.ROME).date().isoformat())
    book.setdefault('shadow', [])
    # 1) new signals on each name's last completed bar, entered at the next bar's open. Every signal goes in the
    #    ledger; skipped ones become shadow positions (same rules, no money) so the caps can be judged later.
    held = {p['sym'] for p in book['open']}
    new = []
    for s, (d, last_done) in data.items():
        i = len(d['t']) - (1 if last_done else 2)
        if i < 1 or i + 1 >= len(d['t']) or book['seen'].get(s) == int(d['t'][i]):
            continue
        book['seen'][s] = int(d['t'][i])
        for sleeve, stop, rule, mx in signals(d, i):
            new.append((list(SLEEVES).index(sleeve), s, sleeve, float(stop), rule, mx, d, i))
    # priority: sleeve order, then the tightest stop (least risk at the $50 floor)
    new = sorted(new, key=lambda x: (x[0], abs(x[6]['o'][x[7] + 1] - x[3]) / x[6]['o'][x[7] + 1]))
    for _, s, sleeve, stop, rule, mx, d, i in new:
        side = SLEEVES[sleeve][0]
        e = float(d['o'][i + 1]) * (1 + side * SLIP)
        if side * (e - stop) <= 0:
            continue
        notional = min(max(RISK * book['equity'] / (abs(e - stop) / e), NMIN), NMAX)
        risk = notional * abs(e - stop) / e
        used = sum(p['notional'] for p in book['open'])
        open_risk = sum(p['risk_usd'] for p in book['open'])
        if side < 0 and not G.get('gated'):
            gate.note_fail_open('book', G)
        why = ('already holding this name' if s in held else
               'futures_gate' if side < 0 and G.get('gated') else
               'funding squeeze risk (short veto)' if side < 0 and squeeze_risk(s) else
               'risk > 1% at the $50 floor' if risk > MAXRISK * book['equity'] else
               'sleeve full' if sum(p['sleeve'] == sleeve for p in book['open']) >= PER_SLEEVE else
               'book risk cap' if open_risk + risk > BOOKRISK * book['equity'] else
               'leverage cap' if used + notional > LEV * book['equity'] else None)
        late = (now.timestamp() * 1000 - d['t'][i + 1]) > 15 * 60_000
        p = {'sym': s, 'sleeve': sleeve, 'side': side, 'e': e, 'stop': stop, 'stop0': stop, 'notional': round(notional, 2),
             'risk_usd': round(risk, 2), 'rule': list(rule), 'max_days': mx, 'entry_t': int(d['t'][i + 1]),
             'opened': now.isoformat()[:16], 'fill': 'next open (replayed)' if late else 'next open', 'mark': float(d['c'][-1]),
             'kind': 'shadow' if why else 'paper', 'mfe': 0.0, 'mae': 0.0}
        c, A = d['c'][i], d['A'][i]
        ledger({'ev': 'signal', 'sym': s, 'sleeve': sleeve, 'side': 'long' if side > 0 else 'short',
                **({'futures_pct': G.get('pct'), 'gate_source': G.get('source')} if why == 'futures_gate' else {}),
                'signal_day': datetime.fromtimestamp(d['t'][i] / 1000, timezone.utc).strftime('%Y-%m-%d'),
                'decision': f'skipped: {why}' if why else 'taken', 'entry': round(e, 6), 'stop': round(stop, 6),
                'stop_pct': round(abs(e - stop) / e * 100, 2), 'notional': round(notional, 2), 'risk_usd': round(risk, 2),
                'fill': p['fill'], 'backtest': SLEEVES[sleeve][1],
                'ctx': {'close': float(c), 'atr_pct': round(float(A / c * 100), 2), 'vs_ema21_atr': round(float((c - d['e21'][i]) / A), 2),
                        'vs_ema50_atr': round(float((c - d['e50'][i]) / A), 2), 'ret_63d_pct': None if np.isnan(d['r63'][i]) else round(float(d['r63'][i] * 100), 1),
                        'rsi2': None if np.isnan(d['r2'][i]) else round(float(d['r2'][i]), 1), 'usd_vol_day': round(float(d['v'][i]))}})
        if why:
            if not any(q['sym'] == s and q['sleeve'] == sleeve for q in book['shadow']):   # one shadow per name+sleeve
                book['shadow'].append(p)
        else:
            book['open'].append(p); held.add(s)
    # 2) manage paper and shadow positions bar by bar (stops on every bar incl. the live one and the entry bar,
    #    rule exits on completed closes), tracking best/worst excursion in R
    for key in ('open', 'shadow'):
        still = []
        for p in book[key]:
            d, last_done = data.get(p['sym'], (None, True))
            if d is None:
                still.append(p); continue
            side, px, why = p['side'], None, None
            R0 = abs(p['e'] - p['stop0'])
            k0 = int(np.searchsorted(d['t'], p['entry_t']))
            for j in range(max(k0, p.get('checked', k0)), len(d['t'])):
                live = (j == len(d['t']) - 1) and not last_done
                p['mfe'] = max(p['mfe'], side * ((d['h'][j] if side > 0 else d['l'][j]) - p['e']) / R0)
                p['mae'] = min(p['mae'], side * ((d['l'][j] if side > 0 else d['h'][j]) - p['e']) / R0)
                if (d['l'][j] <= p['stop']) if side > 0 else (d['h'][j] >= p['stop']):
                    px = min(d['o'][j], p['stop']) if side > 0 else max(d['o'][j], p['stop'])
                    why = 'stop (entry day)' if j == k0 else 'stop'
                    break
                if live:
                    break
                p['checked'] = j + 1
                if rule_exit(p['rule'], d, j, side):
                    px, why = d['c'][j], 'rule exit'; break
                if j - k0 + 1 >= p['max_days']:
                    px, why = d['c'][j], 'time stop'; break
            if px is None:
                p['mark'] = float(d['c'][-1])
                p['funding_usd'] = round(-p['notional'] * funding_paid(p['sym'], side, p['entry_t'], int(now.timestamp() * 1000)), 2)
                still.append(p); continue
            px *= (1 - side * SLIP)
            t_exit = min(int(d['t'][min(j, len(d['t']) - 1)]) + 86400_000, int(now.timestamp() * 1000))
            fund = funding_paid(p['sym'], side, p['entry_t'], t_exit)
            pnl = p['notional'] * (side * (px / p['e'] - 1) - 2 * FEE - fund)
            days = (d['t'][min(j, len(d['t']) - 1)] - p['entry_t']) / 86400_000 + 1
            if key == 'open':
                book['equity'] += pnl
                book['closed'].append({**p, 'exit': px, 'pnl': pnl, 'why': why, 'closed_at': now.isoformat()[:16]})
            else:
                book.setdefault('shadow_closed', []).append({**p, 'exit': px, 'pnl': pnl, 'why': why, 'closed_at': now.isoformat()[:16]})
            ledger({'ev': 'exit', 'kind': p['kind'], 'sym': p['sym'], 'sleeve': p['sleeve'], 'side': 'long' if side > 0 else 'short',
                    'entry': round(p['e'], 6), 'exit': round(float(px), 6), 'why': why, 'pnl_usd': round(float(pnl), 2),
                    'R': round(float(pnl / p['risk_usd']), 2) if p['risk_usd'] else None, 'days': int(days),
                    'funding_usd': round(-p['notional'] * fund, 2),
                    'mfe_R': round(p['mfe'], 2), 'mae_R': round(p['mae'], 2), 'equity_after': round(book['equity'], 2) if key == 'open' else None})
        book[key] = still
    pairs_step(book, data, now)
    json.dump(book, open(BOOK, 'w'), indent=1, default=float)
    report(book, len(data), G)


def report(book, n, G=None):
    unreal = sum(p['notional'] * p['side'] * (p['mark'] / p['e'] - 1) + p.get('funding_usd', 0) for p in book['open'])
    print(f"OKX paper book · {n} liquid stock perps scanned · {datetime.now().strftime('%d %b %H:%M')} CET")
    print(f"equity ${book['equity']:.2f} realized (start ${EQ0:.0f}) · unrealized ${unreal:+.2f} · open notional "
          f"${sum(p['notional'] for p in book['open']):.0f} of ${LEV * book['equity']:.0f} cap\n")
    for sl, (side, note) in SLEEVES.items():
        op = [p for p in book['open'] if p['sleeve'] == sl]
        cl = [p for p in book['closed'] if p['sleeve'] == sl]
        print(f"{sl}  [{note}]  open {len(op)} · closed {len(cl)} · realized ${sum(p['pnl'] for p in cl):+.2f}")
        for p in op:
            u = p['notional'] * p['side'] * (p['mark'] / p['e'] - 1)
            print(f"   {p['sym']:10s} {'long ' if p['side'] > 0 else 'short'} ${p['notional']:.0f} @ {p['e']:.4g} stop {p['stop']:.4g} "
                  f"(risk ${p['risk_usd']:.2f}) now {p['mark']:.4g} {u:+.2f} funding {p.get('funding_usd', 0):+.2f}  [{p['fill']}]")
        for p in cl[-5:]:
            print(f"   closed {p['sym']:10s} {p['why']:16s} ${p['pnl']:+.2f}")
    if book.get('shadow') or book.get('shadow_closed'):
        sh = book.get('shadow', []); sc = book.get('shadow_closed', [])
        u = sum(p['notional'] * p['side'] * (p['mark'] / p['e'] - 1) for p in sh)
        print(f"\nshadow (skipped by the caps, tracked without money): open {len(sh)} {', '.join(p['sym'] for p in sh)} "
              f"unrealized ${u:+.2f} · closed {len(sc)} ${sum(p['pnl'] for p in sc):+.2f}")
    pc = book.get('pairs_closed', [])
    print(f"\n{PAIR}: VIX {book.get('vix', float('nan')):.1f} ({'ON' if book.get('vix', 0) >= 25 else 'off, needs >= 25'}) · open "
          + (', '.join(f"{p['long']}/{p['short']} {p.get('pnl', 0):+.2f}" for p in book.get('pairs', [])) or '0')
          + f" · closed {len(pc)} ${sum(p.get('pnl', 0) for p in pc):+.2f}")
    print(f"open risk ${sum(p['risk_usd'] for p in book['open']):.2f} of ${BOOKRISK * book['equity']:.0f} cap")
    if G is not None:
        print(gate.describe(G))


if __name__ == '__main__':
    main()
