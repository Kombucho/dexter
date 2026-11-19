"""5-minute opening-range breakout on 'stocks in play' (Zarattini, Barbon & Aziz 2023, 'A Profitable Day Trading Strategy
for the U.S. Equity Market'), on OKX stock perps 5m. Rules fixed before running:
 First RTH bar 9:30-9:35 ET. Green -> buy stop at its high; red -> sell stop at its low; doji -> no trade.
 Stop = 10% of the 14-day ATR (daily bars from RTH sessions) from the entry. Exit at the 16:00 close. One trade a day.
 In play: relative volume RV = first-bar USD volume / mean first-bar volume of the prior 14 sessions.
   variants: all names | RV >= 1.5 | top 3 names a day by RV (RV >= 1).
 Fees 0.05% per side (taker: stop entries and stops are market orders).
 5m bars can't order the trigger and a 0.1-ATR stop inside the entry bar: report pessimistic (entry-bar low/high counts
 against us) and optimistic (entry bar ignored) as bounds, and '1m': the entry bar replayed on its 1-minute bars from
 the trigger minute (that minute still pessimistic). '1m' is the answer; the bounds show how much it mattered."""
import glob, os
import numpy as np
from open4 import load, DIR, FEE
from fade import universe, rep


def daily(d):
    """RTH daily H, L, C, first-bar volume, per session index."""
    h, l, c, v = d['h'], d['l'], d['c'], d['v']
    return [(day, idx, h[idx].max(), l[idx].min(), c[idx[-1]], v[idx[0]]) for day, idx in d['days']]


M1 = {}
M1DIR = os.path.join(DIR, '../m1cache')


def stopped_1m(sym, tk, s, lvl, st):
    """Inside the 5m entry bar: walk its 1m bars from the trigger minute; the trigger minute itself stays pessimistic."""
    bars = M1.get(sym, {}).get(str(tk))
    if not bars:
        return True
    on = False
    for t_, o_, h_, l_ in bars:
        if not on:
            if (h_ >= lvl) if s > 0 else (l_ <= lvl):
                on = True
            else:
                continue
        if (l_ <= st) if s > 0 else (h_ >= st):
            return True
    return False


def fetch_1m(need):
    import json, time, urllib.request
    from concurrent.futures import ThreadPoolExecutor
    os.makedirs(M1DIR, exist_ok=True)
    for sym in {s for s, _ in need}:
        p = f'{M1DIR}/{sym}.json'
        M1[sym] = json.load(open(p)) if os.path.exists(p) else {}
    todo = [(s, tk) for s, tk in need if str(tk) not in M1[s]]

    def one(a):
        s, tk = a
        u = f'https://www.okx.com/api/v5/market/history-candles?instId={s}-USDT-SWAP&bar=1m&limit=5&after={tk + 300_000}'
        for i in range(5):
            try:
                time.sleep(0.25)
                r = json.load(urllib.request.urlopen(urllib.request.Request(u, headers={'user-agent': 'Mozilla/5.0 dexter'}), timeout=20))
                if r.get('code') == '0':
                    return a, sorted([int(x[0]), float(x[1]), float(x[2]), float(x[3])] for x in r['data'] if tk <= int(x[0]) < tk + 300_000)
            except Exception:
                time.sleep(2 * (i + 1))
        return a, None
    with ThreadPoolExecutor(4) as ex:
        for (s, tk), bars in ex.map(one, todo):
            if bars:
                M1[s][str(tk)] = bars
    for sym in M1:
        json.dump(M1[sym], open(f'{M1DIR}/{sym}.json', 'w'))


def trades(sym, d, mode, stop_frac=0.1):
    o, h, l, c, t = d['o'], d['h'], d['l'], d['c'], d['t']
    D = daily(d)
    out = []
    for n in range(15, len(D)):
        day, idx = D[n][0], D[n][1]
        prev = D[n - 14:n]
        tr = [max(x[2], D[n - 14 + i - 1][4]) - min(x[3], D[n - 14 + i - 1][4]) for i, x in enumerate(prev)]
        atr = np.mean(tr)
        rv = D[n][5] / np.mean([x[5] for x in prev]) if np.mean([x[5] for x in prev]) > 0 else 0
        i0 = idx[0]
        if c[i0] == o[i0]:
            continue
        s = 1 if c[i0] > o[i0] else -1
        lvl = h[i0] if s > 0 else l[i0]
        last = idx[-1]
        for k in range(i0 + 1, last + 1):
            if (h[k] >= lvl) if s > 0 else (l[k] <= lvl):
                e = max(o[k], lvl) if s > 0 else min(o[k], lvl)
                st = e - s * stop_frac * atr
                px, j = None, k
                for j in range(k, last + 1):
                    hit = (l[j] <= st) if s > 0 else (h[j] >= st)
                    if j == k and mode == 'opt':
                        hit = False      # optimistic: the entry bar's extreme came before the trigger
                    if j == k and mode == '1m':
                        hit = stopped_1m(sym, int(t[k]), s, lvl, st)
                    if hit:
                        px = st if j == k else (min(o[j], st) if s > 0 else max(o[j], st))
                        break
                if px is None:
                    px, j = c[last], last
                net = s * (px - e) / e - 2 * FEE
                out.append({'sym': sym, 'day': str(day), 'side': s, 'e': e, 'px': px, 'net': net, 'rv': rv,
                            'R': net * e / abs(e - st), 'rr': 0, 'tk': int(t[k]), 'tj': int(t[j]),
                            'gross': s * (px - e) / e, 'stop_pct': abs(e - st) / e})
                break
    return out


if __name__ == '__main__':
    data = {os.path.basename(p)[:-5]: load(p) for p in sorted(glob.glob(f'{DIR}/*.json'))}
    U = universe(data)
    print(f'{len(data)} OKX stock perps, 5m ORB; excess vs equal-weight move\n')
    need = [(x['sym'], x['tk']) for s, d in data.items() for x in trades(s, d, 'pess')]
    fetch_1m(need)
    print(f'1m entry bars: {sum(len(v) for v in M1.values())} of {len(need)}')
    for mode in ('pess', 'opt', '1m'):
        allt = [x for s, d in data.items() for x in trades(s, d, mode)]
        by = {}
        for x in allt:
            by.setdefault(x['day'], []).append(x)
        top3 = [x for v in by.values() for x in sorted(v, key=lambda y: -y['rv'])[:3] if x['rv'] >= 1]
        for name, tr in ((f'ORB all names [{mode}]', allt), (f'ORB RV>=1.5 [{mode}]', [x for x in allt if x['rv'] >= 1.5]),
                         (f'ORB top 3 by RV [{mode}]', top3)):
            rep(name, tr, U)
            if tr:
                g = np.array([x['gross'] for x in tr]); sp = np.array([x['stop_pct'] for x in tr])
                R = np.array([x['R'] for x in tr])
                print(f"{'':40s} gross/trade {g.mean()*100:+.3f}%  median stop {np.median(sp)*100:.2f}% (fees = {0.001/np.median(sp):.2f}R)  "
                      f"best {R.max():+.1f}R  share of R from top 5% trades {np.sort(R)[-max(1,len(R)//20):].sum()/max(R.sum(),1e-9)*100 if R.sum()>0 else float('nan'):.0f}%")
