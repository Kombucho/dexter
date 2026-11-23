"""Pre-open US index futures snapshot. From the 2026-11-24 session its S&P reading drives the LIVE futures gate
(gate.py: |S&P vs prior 16:00 ET close| > 1.5% -> no new ORB entries and no new book shorts that day); everything
else in the record stays log-only.

Records % change since the prior weekday US cash close (16:00 ET) and since the
18:00 ET overnight open, plus overnight high/low and a simple gap label
(gap-up if > +0.5% vs the prior cash close, gap-down if < −0.5%, else flat).

Primary source: OKX public perps US500-USDT-SWAP and US100-USDT-SWAP (no US30
on OKX). Yahoo ES=F, NQ=F, YM=F, RTY=F and ^VIX are stored as a liquid
cross-check (Yahoo needs no key). Appends one JSON line to
data/okx-stocks/futures.jsonl and (live runs) writes data/okx-stocks/gate-YYYY-MM-DD.json.

python3 futures.py                     -> snapshot now
python3 futures.py --at 'YYYY-MM-DD HH:MM'   -> as of that Europe/Rome time (backfill; no gate file unless --write-gate)
"""
import argparse, json, os, sys, time, urllib.parse, urllib.request
import gate
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.normpath(os.path.join(HERE, '../../data/okx-stocks'))
OUT = os.path.join(DATA, 'futures.jsonl')
ROME, ET = ZoneInfo('Europe/Rome'), ZoneInfo('America/New_York')
UA = {'User-Agent': 'Mozilla/5.0', 'user-agent': 'Mozilla/5.0'}
OKX = [('US500', 'US500-USDT-SWAP'), ('US100', 'US100-USDT-SWAP')]
YF = [('ES=F', 'ES=F'), ('NQ=F', 'NQ=F'), ('YM=F', 'YM=F'), ('RTY=F', 'RTY=F'), ('VIX', '^VIX')]
BAR_MS = 5 * 60 * 1000
GAP = 0.5  # percent


def get_json(url, tries=4):
    last = None
    for i in range(tries):
        try:
            r = json.load(urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=15))
            return r
        except Exception as e:
            last = e
            time.sleep(0.8 * (i + 1))
    raise RuntimeError(f'get {url}: {last}')


def okx_candles(inst, start_ms, end_ms):
    """5m OKX bars in [start_ms, end_ms], oldest first. Public, no key."""
    bars, after = {}, ''
    while True:
        url = f'https://www.okx.com/api/v5/market/history-candles?instId={inst}&bar=5m&limit=100{after}'
        r = get_json(url)
        rows = r.get('data') if isinstance(r, dict) else None
        if not rows or r.get('code') not in (None, '0'):
            break
        for x in rows:
            t = int(x[0])
            if start_ms <= t <= end_ms:
                bars[t] = {'t': t, 'o': float(x[1]), 'h': float(x[2]), 'l': float(x[3]), 'c': float(x[4])}
        oldest = int(rows[-1][0])
        if oldest <= start_ms or len(rows) < 100:
            break
        after = f'&after={oldest}'
        time.sleep(0.12)
    return [bars[k] for k in sorted(bars)]


def yf_candles(sym, start_ms, end_ms):
    """Yahoo 5m bars in [start_ms, end_ms], oldest first. includePrePost for overnight."""
    # 10d covers a Friday close when we snapshot on Monday.
    u = ('https://query1.finance.yahoo.com/v8/finance/chart/'
         + urllib.parse.quote(sym) + '?interval=5m&range=10d&includePrePost=true')
    r = get_json(u)
    res = (r.get('chart') or {}).get('result') or [None]
    res = res[0]
    if not res:
        return []
    ts = res.get('timestamp') or []
    q = (res.get('indicators') or {}).get('quote') or [{}]
    q = q[0]
    out = []
    for t, o, h, l, c in zip(ts, q.get('open') or [], q.get('high') or [],
                             q.get('low') or [], q.get('close') or []):
        if None in (t, o, h, l, c):
            continue
        ms = int(t) * 1000
        if start_ms <= ms <= end_ms:
            out.append({'t': ms, 'o': float(o), 'h': float(h), 'l': float(l), 'c': float(c)})
    return out


def prior_cash_close(asof_et):
    """16:00 ET on the previous weekday (weekends skipped; US holidays are not)."""
    d = (asof_et - timedelta(days=1)).date()
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return datetime(d.year, d.month, d.day, 16, 0, tzinfo=ET)


def overnight_open(asof_et):
    """Most recent 18:00 ET strictly before asof (CME equity-futures reopen)."""
    t = asof_et.astimezone(ET)
    cand = t.replace(hour=18, minute=0, second=0, microsecond=0)
    if cand >= t:
        cand -= timedelta(days=1)
    return cand


def last_close_before(bars, ts_ms):
    """Close of the last 5m bar that starts before ts (bar ending at or before ts)."""
    prev = [b for b in bars if b['t'] < ts_ms]
    return prev[-1] if prev else None


def first_at_or_after(bars, ts_ms):
    later = [b for b in bars if b['t'] >= ts_ms]
    return later[0] if later else None


def last_at_or_before(bars, ts_ms):
    prev = [b for b in bars if b['t'] <= ts_ms]
    return prev[-1] if prev else None


def snapshot_contract(bars, close_ts, open_ts, asof_ts):
    if not bars:
        return None
    close_b = last_close_before(bars, close_ts)
    open_b = first_at_or_after(bars, open_ts)
    last_b = last_at_or_before(bars, asof_ts)
    if not last_b or not close_b:
        return None
    last = last_b['c']
    prior = close_b['c']
    ov = [b for b in bars if open_ts <= b['t'] <= asof_ts] if open_b else []
    on_open = open_b['o'] if open_b else None
    pct_close = (last / prior - 1) * 100
    pct_on = (last / on_open - 1) * 100 if on_open else None
    return {
        'last': round(last, 4),
        'last_t': datetime.fromtimestamp(last_b['t'] / 1000, timezone.utc).isoformat(),
        'prior_close': round(prior, 4),
        'prior_close_t': datetime.fromtimestamp(close_b['t'] / 1000, timezone.utc).isoformat(),
        'pct_vs_close': round(pct_close, 3),
        'overnight_open': None if on_open is None else round(on_open, 4),
        'overnight_open_t': None if not open_b else datetime.fromtimestamp(open_b['t'] / 1000, timezone.utc).isoformat(),
        'pct_vs_overnight': None if pct_on is None else round(pct_on, 3),
        'overnight_high': None if not ov else round(max(b['h'] for b in ov), 4),
        'overnight_low': None if not ov else round(min(b['l'] for b in ov), 4),
        'label': gap_label(pct_close),
    }


def gap_label(pct):
    if pct is None:
        return None
    if pct > GAP:
        return 'gap-up'
    if pct < -GAP:
        return 'gap-down'
    return 'flat'


def overall_label(parts, keys):
    labs = [parts[k]['label'] for k in keys if k in parts and parts[k].get('label')]
    if not labs:
        return 'unknown'
    if 'gap-up' in labs and 'gap-down' in labs:
        return 'mixed'
    if 'gap-up' in labs:
        return 'gap-up'
    if 'gap-down' in labs:
        return 'gap-down'
    return 'flat'


def build(asof):
    asof = asof.astimezone(ROME)
    asof_et = asof.astimezone(ET)
    cash = prior_cash_close(asof_et)
    on = overnight_open(asof_et)
    # Fetch from a little before the prior close through the snapshot.
    start_ms = int((cash - timedelta(hours=2)).timestamp() * 1000)
    asof_ms = int(asof.timestamp() * 1000)
    close_ms = int(cash.timestamp() * 1000)
    open_ms = int(on.timestamp() * 1000)

    contracts, errors = {}, []
    for name, inst in OKX:
        try:
            bars = okx_candles(inst, start_ms, asof_ms)
            snap = snapshot_contract(bars, close_ms, open_ms, asof_ms)
            if snap:
                snap['source'] = 'okx'
                snap['inst'] = inst
                contracts[name] = snap
            else:
                errors.append(f'{name}: no bars')
        except Exception as e:
            errors.append(f'{name}: {e}')
    for name, inst in YF:
        try:
            bars = yf_candles(inst, start_ms, asof_ms)
            snap = snapshot_contract(bars, close_ms, open_ms, asof_ms)
            if snap:
                snap['source'] = 'yahoo'
                snap['inst'] = inst
                contracts[name] = snap
            else:
                errors.append(f'{name}: no bars')
        except Exception as e:
            errors.append(f'{name}: {e}')

    label = overall_label(contracts, ('US500', 'US100'))
    if label == 'unknown':
        label = overall_label(contracts, ('ES=F', 'NQ=F'))
    rec = {
        'ts': datetime.now(ROME).isoformat(timespec='seconds'),
        'asof': asof.isoformat(timespec='seconds'),
        'asof_et': asof_et.isoformat(timespec='seconds'),
        'session_date': asof.date().isoformat(),
        'kind': 'gate-input',
        'note': 'pre-open futures snapshot; S&P reading feeds the futures gate (gate.py), the rest is log-only',
        'prior_cash_close_et': cash.isoformat(timespec='seconds'),
        'overnight_open_et': on.isoformat(timespec='seconds'),
        'source': 'okx+yahoo',
        'label': label,
        'contracts': contracts,
    }
    if errors:
        rec['errors'] = errors
    return rec


def fmt(rec):
    c = rec.get('contracts') or {}
    bits = []
    for k in ('US500', 'US100', 'ES=F', 'NQ=F', 'YM=F', 'RTY=F', 'VIX'):
        if k not in c:
            continue
        x = c[k]
        bits.append(f"{k} {x['pct_vs_close']:+.2f}% vs close")
    return (f"futures {rec['session_date']} {rec['asof']}  {rec['label']}  "
            + '  '.join(bits))


def main():
    p = argparse.ArgumentParser(description="Pre-open futures snapshot + futures gate")
    p.add_argument('--at', help="Europe/Rome time 'YYYY-MM-DD HH:MM' (default: now)")
    p.add_argument('--write-gate', action='store_true', help='also write the gate file for a --at backfill')
    args = p.parse_args()
    if args.at:
        asof = datetime.strptime(args.at, '%Y-%m-%d %H:%M').replace(tzinfo=ROME)
    else:
        asof = datetime.now(ROME)
    rec = build(asof)
    os.makedirs(DATA, exist_ok=True)
    with open(OUT, 'a') as f:
        f.write(json.dumps(rec, default=str) + '\n')
    print(fmt(rec))
    if not args.at or args.write_gate:
        g, wrote = gate.write(rec)
        print(gate.describe(g) + ('' if wrote else '  [gate file not (re)written]'), flush=True)
    if rec['label'] == 'unknown' and not rec.get('contracts'):
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
