"""Cumulative delta as the momentum check (2nd LCE video 'elimination', 19 Nov 2026). Rules fixed before the data:
delta = OKX taker buy USD - taker sell USD per 5m (fetch_delta.py). At the trigger bar k (entry at its close),
delta30 = sum over bars k-5..k (30 min).
 D1 raw level break [close], delta30 agrees with the break     D2 same, delta30 against it (his divergence = fails)
 D3 4 steps [close], delta30 agrees                            D4 4 steps, delta30 against
The information in delta = D1 - D2 (and D3 - D4), judged on excess vs the 20-name move (fade.rep)."""
import glob, json, os
import numpy as np
from datetime import datetime
from open4 import load, DIR, ET, day_trades
from fade import universe, rep

DDIR = os.path.join(DIR, '../delta5m')


def attach(d, sym):
    p = f'{DDIR}/{sym}.json'
    if not os.path.exists(p):
        return False
    dz = json.load(open(p))
    m = {b[0]: b[1] - b[2] for b in dz['bars']}
    d['dl'] = np.array([m.get(int(x), 0.0) for x in d['t']])
    # ET dates with delta bars (OKX's daily files run on UTC+8 days, so a US session spans two files)
    d['dcov'] = {str(datetime.fromtimestamp(b[0] / 1000, ET).date()) for b in dz['bars']}
    return True


def split(data, tr):
    agree, against = [], []
    for x in tr:
        d = data[x['sym']]
        if x['day'] not in d['dcov']:
            continue
        k = int(np.searchsorted(d['t'], x['tk'])) - 1        # trigger bar (entry = its close = next bar's start)
        d30 = d['dl'][k - 5:k + 1].sum()
        (agree if x['side'] * d30 > 0 else against).append(x)
    return agree, against


if __name__ == '__main__':
    data = {}
    for p in sorted(glob.glob(f'{DIR}/*.json')):
        s = os.path.basename(p)[:-5]
        d = load(p)
        if attach(d, s):
            data[s] = d
    U = universe(data)
    print(f'{len(data)} names with delta; excess = vs equal-weight move of these names\n')
    raw = [x for s, d in data.items() for x in day_trades(s, d, 0, False, 'swing', 'close')]
    four = [x for s, d in data.items() for x in day_trades(s, d, 10, True, 'swing', 'close')]
    for name, tr in (('raw level break', raw), ('4 steps', four)):
        a, b = split(data, tr)
        rep(f'{name} [close], days with delta', a + b, U)
        rep(f'  delta agrees', a, U)
        rep(f'  delta against (divergence)', b, U)
        for side, lab in ((1, 'longs'), (-1, 'shorts')):
            rep(f'    agree {lab}', [x for x in a if x['side'] == side], U)
            rep(f'    against {lab}', [x for x in b if x['side'] == side], U)
