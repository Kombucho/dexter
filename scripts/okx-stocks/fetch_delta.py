"""OKX stock perps: taker buy/sell USD per 5m from OKX's daily trade files (public, no key; side = aggressor).
Cached in data/okx-stocks/delta5m/<SYM>.json as {"days": [...done file dates], "bars": [[t_ms, buy_usd, sell_usd], ...]}.
python3 fetch_delta.py [SYM ...]"""
import csv, io, json, os, sys, time, urllib.error, urllib.request, zipfile
from concurrent.futures import ThreadPoolExecutor

SYMS = sys.argv[1:] or ['SOXL', 'SNDK', 'NVDA', 'MU', 'SOXS', 'MSTR', 'QQQ', 'AMD', 'CRCL', 'INTC', 'NBIS', 'GOOGL',
                        'AAOI', 'TQQQ', 'TSLA', 'MRVL', 'LITE', 'DRAM', 'AAPL', 'CRWV']
OUT = os.path.join(os.path.dirname(__file__), '../../data/okx-stocks/delta5m')
os.makedirs(OUT, exist_ok=True)
UA = {'user-agent': 'Mozilla/5.0 dexter'}


def get(url, raw=False):
    for i in range(6):
        try:
            r = urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60).read()
            return r if raw else json.loads(r)
        except urllib.error.HTTPError as e:
            if 400 <= e.code < 500 and e.code != 429:
                return None
            time.sleep(3 * (i + 1))
        except Exception:
            time.sleep(3 * (i + 1))
    return None


def files(sym):
    """Every daily trade file from listing to now (the listing call takes at most 10 days)."""
    ins = get(f'https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId={sym}-USDT-SWAP')['data'][0]
    t0, now, out = int(ins['listTime']), int(time.time() * 1000), {}
    while t0 < now:
        t1 = min(t0 + 9 * 86400_000, now)
        d = get(f'https://www.okx.com/api/v5/public/market-data-history?module=1&instType=SWAP&instFamilyList={sym}-USDT'
                f'&dateAggrType=daily&begin={t0}&end={t1}')
        for g in ((d or {}).get('data') or [{}])[0].get('details', [{}])[0].get('groupDetails', []):
            out[g['filename']] = g['url']
        t0 = t1
        time.sleep(0.25)
    return out


def day(url):
    z = get(url, raw=True)
    if not z:
        return None
    bars = {}
    with zipfile.ZipFile(io.BytesIO(z)) as zf:
        for name in zf.namelist():
            for r in csv.DictReader(io.TextIOWrapper(zf.open(name), 'utf-8')):
                t = int(r['created_time']) // 300_000 * 300_000
                b = bars.setdefault(t, [0.0, 0.0])
                b[0 if r['side'] == 'buy' else 1] += float(r['price']) * float(r['size'])
    return bars


for sym in SYMS:
    p = f'{OUT}/{sym}.json'
    cache = json.load(open(p)) if os.path.exists(p) else {'days': [], 'bars': []}
    done, bars = set(cache['days']), {b[0]: [b[1], b[2]] for b in cache['bars']}
    todo = {f: u for f, u in files(sym).items() if f not in done}
    with ThreadPoolExecutor(6) as ex:
        for f, res in zip(todo, ex.map(day, todo.values())):
            if res is None:
                continue
            for t, (b, s) in res.items():
                a = bars.setdefault(t, [0.0, 0.0])
                a[0] += b
                a[1] += s
            done.add(f)
    json.dump({'days': sorted(done), 'bars': sorted([t, round(b, 2), round(s, 2)] for t, (b, s) in bars.items())}, open(p, 'w'))
    print(sym, len(done), 'days', len(bars), 'bars', flush=True)
