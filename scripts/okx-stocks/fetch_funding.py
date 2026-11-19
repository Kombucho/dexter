"""OKX stock perps: funding-rate history (public, no key) for every liquid stock perp, cached in
data/okx-stocks/funding/<SYM>.json as [[funding_time_ms, realized_rate], ...] ascending. OKX serves ~3 months back."""
import json, os, sys, time
from concurrent.futures import ThreadPoolExecutor
from book import get, universe

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '../../data/okx-stocks/funding')
os.makedirs(OUT, exist_ok=True)


def one(s):
    rows, after = {}, ''
    for _ in range(60):
        r = get(f'https://www.okx.com/api/v5/public/funding-rate-history?instId={s}-USDT-SWAP&limit=100{after}')
        time.sleep(0.3)
        if not r:
            break
        for x in r:
            rows[int(x['fundingTime'])] = float(x['realizedRate'] or x['fundingRate'])
        if len(r) < 100:
            break
        after = f'&after={r[-1]["fundingTime"]}'
    json.dump(sorted(rows.items()), open(f'{OUT}/{s}.json', 'w'))
    return s, len(rows)


syms = sys.argv[1:] or universe()
with ThreadPoolExecutor(4) as ex:
    for s, n in ex.map(one, syms):
        print(s, n, flush=True)
