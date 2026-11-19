"""OKX stock perps: 5m candles from listing to now, public API (no key), cached in data/okx-stocks/5m/<SYM>.json
as [[t_ms, o, h, l, c, vol_usd], ...] ascending. Re-runs only fetch what is newer than the cache."""
import json, os, sys, time, urllib.request

SYMS = sys.argv[1:] or ['SOXL', 'SNDK', 'NVDA', 'MU', 'SOXS', 'MSTR', 'QQQ', 'AMD', 'CRCL', 'INTC', 'NBIS', 'GOOGL',
                        'AAOI', 'TQQQ', 'TSLA', 'MRVL', 'LITE', 'DRAM', 'AAPL', 'CRWV']
OUT = os.path.join(os.path.dirname(__file__), '../../data/okx-stocks/5m')
os.makedirs(OUT, exist_ok=True)


def get(url):
    for i in range(8):
        try:
            req = urllib.request.Request(url, headers={'user-agent': 'Mozilla/5.0 dexter'})
            d = json.load(urllib.request.urlopen(req, timeout=20))
            if d.get('code') == '0':
                return d['data']
        except Exception:
            pass
        time.sleep(2 * (i + 1))
    raise RuntimeError(url)


for s in SYMS:
    p = f'{OUT}/{s}.json'
    have = json.load(open(p)) if os.path.exists(p) else []
    since = have[-1][0] if have else 0
    bars, after = {}, ''
    while True:
        rows = get(f'https://www.okx.com/api/v5/market/history-candles?instId={s}-USDT-SWAP&bar=5m&limit=100{after}')
        time.sleep(0.12)
        if not rows:
            break
        for t, o, h, l, c, vol, volccy, volquote, confirm in rows:
            if confirm == '1':
                bars[int(t)] = [int(t), float(o), float(h), float(l), float(c), float(volquote)]
        oldest = int(rows[-1][0])
        if oldest <= since:
            break
        after = f'&after={oldest}'
    merged = {b[0]: b for b in have} | bars
    json.dump(sorted(merged.values()), open(p, 'w'))
    print(s, len(merged), 'bars', flush=True)
