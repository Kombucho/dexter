"""Shadow rules, LOG-ONLY (Kombucho, 24 Nov 2026). Nothing here touches positions, gate files, book.py or paper.py.
Pre-registered test plan: CHANGELOG.md, 2026-11-24 entry.

python3 shadow.py [YYYY-MM-DD ...]   -> evaluate those sessions (default: today's Europe/Rome date), after the close.
Writes data/okx-stocks/shadow-<date>.json (overwritten on rerun) and appends one line per run to
data/okx-stocks/shadow.jsonl. Run nightly from commit-ledger.sh before staging.

Input: the pre-open futures snapshot for the session in data/okx-stocks/futures.jsonl (9:15 ET, taken by futures.py),
the ledger, data/okx-stocks/paper/book.json, and OKX public 5m candles (no key).

1. Shadow Nasdaq gate. Same threshold and reference as the live gate (|% vs prior 16:00 ET close| > 1.5%, strict):
   live_sp      S&P  (US500, fallback ES=F) - what gate.py actually uses (recomputed here for the record)
   nasdaq       Nasdaq (US100, fallback NQ=F)
   either       live_sp OR nasdaq
   For each variant: gated or not, and the trades it would have blocked that the live gate let through:
   ORB entries that session (src 'orb', ev 'entry') and book SHORT entries taken that session (src 'book',
   ev 'signal', decision 'taken', side short, ledger ts on the session's Europe/Rome date). Their P&L is read from the
   ledger later, at evaluation time; this file stores identifiers and the P&L known tonight.
   Missing reading -> variant status 'error', gated null (fail-open, like the live gate).

2. Shadow adverse-open exit, X = 0.75% (fixed before any result was looked at). Why 0.75%: half of the live 1.5% gate
   threshold, and above the 0.5% band futures.py already calls a flat open, so it fires only on a clear gap that is
   still smaller than a gated day.
   For every PAPER book position open at the 09:30 ET open (opened before it, not closed before it; reconstructed from
   book.json open + closed lists): the position is FLAGGED when futures point against it:
     long  and min(S&P %, Nasdaq %) < -0.75      short and max(S&P %, Nasdaq %) > +0.75
   Inverse/volatility products (INVERSE below: UVXY, SQQQ, SOXS) rise when the index falls, so their direction is
   flipped before the test (a UVXY long counts as an index short). NOTE: this flip was added on 24 Nov 2026 after
   seeing the 24 Nov backfill row, where the unflipped rule flagged the UVXY long on a down-futures morning; it fixes the
   rule's intent (exposure to the index), not a tuned parameter. X stayed 0.75%.
   (S&P = US500 else ES=F, Nasdaq = US100 else NQ=F, both vs the prior 16:00 ET close, at the 9:15 ET snapshot.)
   Logged for every position, flagged or not: the hypothetical 'flatten at the open' exit = open of the OKX 5m bar
   starting 09:30 ET, P&L at that price after 0.05% fee + 0.05% slippage on the exit (entry costs already in e);
   versus what happened: the book's actual exit if it closed that session, else the mark at the 16:00 ET close
   (close of the 15:55 ET bar) with the same exit costs. delta_usd = flatten - actual/hold (positive = flattening
   would have helped). Funding is ignored. ORB positions never carry overnight and are out of scope.
"""
import json, os, sys, time, urllib.request
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.normpath(os.path.join(HERE, '../../data/okx-stocks'))
ROME, ET = ZoneInfo('Europe/Rome'), ZoneInfo('America/New_York')
GATE_T, ADVERSE_X, FEE, SLIP = 1.5, 0.75, 0.0005, 0.0005
INVERSE = {'UVXY', 'SQQQ', 'SOXS'}   # index-inverse exposure
LIVE_GATE_FROM = '2026-11-24'


def get_json(url, tries=4):
    last = None
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={'user-agent': 'Mozilla/5.0'}), timeout=20) as r:
                return json.load(r)
        except Exception as e:
            last = e
            time.sleep(1.0 * (i + 1))
    raise RuntimeError(f'{type(last).__name__}: {last}'[:200])


def bar(sym, t_utc):
    """OKX 5m candle starting at t_utc for {sym}-USDT-SWAP -> (o, h, l, c) or raises."""
    ms = int(t_utc.timestamp() * 1000)
    url = (f'https://www.okx.com/api/v5/market/history-candles?instId={sym}-USDT-SWAP&bar=5m&limit=3'
           f'&after={ms + 5 * 60 * 1000 + 1}')
    r = get_json(url)
    for x in r.get('data') or []:
        if int(x[0]) == ms:
            return float(x[1]), float(x[2]), float(x[3]), float(x[4])
    raise RuntimeError(f'no 5m bar at {t_utc.isoformat()} for {sym} (code {r.get("code")})')


def futures_reading(D):
    rows = []
    with open(os.path.join(DATA, 'futures.jsonl')) as f:
        for line in f:
            try:
                x = json.loads(line)
            except Exception:
                continue
            if x.get('session_date') == D:
                rows.append(x)
    if not rows:
        return None, {}
    x = next((r for r in rows if r.get('kind') == 'gate-input'), rows[0])
    c = x.get('contracts') or {}

    def pick(a, b):
        for k in (a, b):
            v = (c.get(k) or {}).get('pct_vs_close')
            if isinstance(v, (int, float)):
                return {'pct': v, 'source': k}
        return None
    return x, {'sp': pick('US500', 'ES=F'), 'ndx': pick('US100', 'NQ=F')}


def ledger(D):
    out = []
    with open(os.path.join(DATA, 'ledger.jsonl')) as f:
        for line in f:
            try:
                out.append(json.loads(line))
            except Exception:
                pass
    return out


def rome_day(ts):
    try:
        return datetime.fromisoformat(ts.replace('Z', '+00:00')).astimezone(ROME).date().isoformat()
    except Exception:
        return None


def evaluate(D):
    Dd = date.fromisoformat(D)
    open_et = datetime(Dd.year, Dd.month, Dd.day, 9, 30, tzinfo=ET)
    close_bar = datetime(Dd.year, Dd.month, Dd.day, 15, 55, tzinfo=ET)
    now = datetime.now(timezone.utc)
    snap, rd = futures_reading(D)
    out = {'kind': 'log-only', 'session_date': D, 'evaluated_at': now.astimezone(ROME).isoformat(timespec='seconds'),
           'note': 'shadow rules; do not affect trades (CHANGELOG 2026-11-24)',
           'futures_snapshot': None if snap is None else {'asof_et': snap.get('asof_et'), 'kind': snap.get('kind'),
                                                         'sp': rd.get('sp'), 'ndx': rd.get('ndx')}}
    L = ledger(D)
    live_gated = any(x.get('ev') == 'gate' and x.get('day') == D and x.get('gated') for x in L)

    # ---- 1. shadow gates ----
    orb_entries = [x for x in L if x.get('src') == 'orb' and x.get('day') == D and x.get('ev') == 'entry']
    book_shorts = [x for x in L if x.get('src') == 'book' and x.get('ev') == 'signal' and x.get('decision') == 'taken'
                   and x.get('side') == 'short' and rome_day(x.get('ts', '')) == D]
    book_exits = [x for x in L if x.get('src') == 'book' and x.get('ev') == 'exit']

    def orb_pnl(e):
        later = [x for x in L if x.get('src') == 'orb' and x.get('day') == D and x.get('ev') == 'exit'
                 and x.get('sym') == e.get('sym') and x.get('ts', '') >= e.get('ts', '')]
        return later[0].get('pnl_usd') if later else None

    def book_pnl(e):
        later = [x for x in book_exits if x.get('sym') == e.get('sym') and x.get('kind') == 'paper'
                 and x.get('ts', '') >= e.get('ts', '') and x.get('sleeve') == e.get('sleeve')]
        return later[0].get('pnl_usd') if later else None

    blocked = ([{'src': 'orb', 'sym': e.get('sym'), 'side': e.get('side'), 'ts': e.get('ts'), 'pnl_usd': orb_pnl(e)}
                for e in orb_entries] +
               [{'src': 'book', 'sym': e.get('sym'), 'sleeve': e.get('sleeve'), 'side': 'short', 'ts': e.get('ts'),
                 'pnl_usd': book_pnl(e)} for e in book_shorts])
    gates = {}
    for name, keys in (('live_sp', ['sp']), ('nasdaq', ['ndx']), ('either', ['sp', 'ndx'])):
        vals = [rd.get(k) for k in keys]
        if snap is None or any(v is None for v in vals) and all(v is None for v in vals):
            gates[name] = {'status': 'error', 'reason': 'no futures reading for this session', 'gated': None}
            continue
        gated = any(v is not None and abs(v['pct']) > GATE_T for v in vals)
        g = {'status': 'ok' if all(v is not None for v in vals) else 'partial', 'gated': gated,
             'readings': {k: v for k, v in zip(keys, vals)}, 'threshold_pct': GATE_T}
        if gated and not live_gated:
            g['would_block'] = blocked
            g['would_block_pnl_known_usd'] = round(sum(b['pnl_usd'] for b in blocked if b['pnl_usd'] is not None), 2)
        gates[name] = g
    out['live_gate_active'] = D >= LIVE_GATE_FROM   # before 24 Nov the live gate did not exist (live_sp = counterfactual)
    out['live_gate_fired'] = live_gated
    out['shadow_gates'] = gates

    # ---- 2. adverse-open exit ----
    try:
        book = json.load(open(os.path.join(DATA, 'paper/book.json')))
    except Exception as e:
        out['adverse_open'] = {'status': 'error', 'reason': f'book.json: {e}'}
        return out
    o_utc = open_et.astimezone(timezone.utc)
    cands = []
    for p in book.get('open', []) + book.get('closed', []):
        if p.get('kind') != 'paper':
            continue
        opened = datetime.fromisoformat(p['opened']).replace(tzinfo=timezone.utc)   # book.py stamps UTC
        closed = datetime.fromisoformat(p['closed_at']).replace(tzinfo=timezone.utc) if p.get('closed_at') else None
        if opened < o_utc and (closed is None or closed >= o_utc):
            cands.append((p, closed))
    sp, nd = rd.get('sp'), rd.get('ndx')
    rows = []
    for p, closed in cands:
        side, e, n = p['side'], p['e'], p['notional']
        r = {'sym': p['sym'], 'sleeve': p['sleeve'], 'side': 'long' if side > 0 else 'short', 'entry': e,
             'notional': n, 'opened_utc': p['opened']}
        if sp is None and nd is None:
            r['flagged'] = None
            r['flag_reason'] = 'no futures reading'
        else:
            v = [x['pct'] for x in (sp, nd) if x]
            idx_side = -side if p['sym'] in INVERSE else side
            r['index_exposure'] = 'long' if idx_side > 0 else 'short'
            r['flagged'] = (min(v) < -ADVERSE_X) if idx_side > 0 else (max(v) > ADVERSE_X)
        try:
            o = bar(p['sym'], o_utc)[0]
            r['flatten_open_px'] = o
            r['flatten_pnl_usd'] = round(side * (o - e) / e * n - n * (FEE + SLIP), 2)
        except Exception as ex:
            r['flatten_error'] = str(ex)
        close_end = datetime(Dd.year, Dd.month, Dd.day, 16, 0, tzinfo=ET).astimezone(timezone.utc)
        if closed is not None and closed <= close_end + timedelta(hours=8):
            r['actual'] = {'type': 'book_exit', 'exit_px': p.get('exit'), 'pnl_usd': round(p.get('pnl', 0), 2),
                           'why': p.get('why'), 'closed_at_utc': p.get('closed_at')}
        else:
            try:
                c = bar(p['sym'], close_bar.astimezone(timezone.utc))[3]
                r['actual'] = {'type': 'hold_to_1600_et_mark', 'px': c,
                               'pnl_usd': round(side * (c - e) / e * n - n * (FEE + SLIP), 2), 'still_open': True}
            except Exception as ex:
                r['actual'] = {'type': 'error', 'reason': str(ex)}
        if 'flatten_pnl_usd' in r and isinstance((r.get('actual') or {}).get('pnl_usd'), (int, float)):
            r['delta_usd'] = round(r['flatten_pnl_usd'] - r['actual']['pnl_usd'], 2)
        rows.append(r)
        time.sleep(0.15)
    out['adverse_open'] = {'status': 'ok', 'threshold_pct': ADVERSE_X, 'positions': rows,
                           'flagged_delta_usd': round(sum(r.get('delta_usd', 0) for r in rows if r.get('flagged')), 2)}
    return out


def main():
    days = sys.argv[1:] or [datetime.now(ROME).date().isoformat()]
    for D in days:
        res = evaluate(D)
        with open(os.path.join(DATA, f'shadow-{D}.json'), 'w') as f:
            json.dump(res, f, indent=1)
        with open(os.path.join(DATA, 'shadow.jsonl'), 'a') as f:
            f.write(json.dumps(res, separators=(',', ':')) + '\n')
        print(f'shadow {D}: futures {res["futures_snapshot"] and (res["futures_snapshot"]["sp"], res["futures_snapshot"]["ndx"])}  live_gate_fired={res["live_gate_fired"]}')
        for k, g in res['shadow_gates'].items():
            extra = f" would_block={len(g['would_block'])} pnl_known={g['would_block_pnl_known_usd']}" if 'would_block' in g else ''
            print(f'  gate {k:<8} {g["status"]:<7} gated={g["gated"]}{extra}')
        ao = res['adverse_open']
        for r in ao.get('positions', []):
            print(f"  pos {r['sym']:<8} {r['side']:<5} flagged={r['flagged']} flatten={r.get('flatten_pnl_usd', r.get('flatten_error'))} "
                  f"actual={r.get('actual', {}).get('type')}:{r.get('actual', {}).get('pnl_usd')} delta={r.get('delta_usd')}")


if __name__ == '__main__':
    main()
