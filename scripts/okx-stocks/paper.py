"""Paper-trade one US session on OKX stock perps: the ORB stocks-in-play candidate (orb.py, RV >= 1.5), live 1m bars.
Account $400, max 2x leverage (open notional <= 2x equity), each trade risks 0.5% of equity, notional clamped to
$50-$200, 0.05% fee + 0.05% slippage per side, flat at 16:00 ET. Log: data/okx-stocks/paper/<date>.jsonl ; summary
printed at the end.
From the 2026-11-24 session (user decision 23 Nov 2026, ends the 20 Nov freeze):
 * futures gate (gate.py): if the pre-open S&P futures reading is > 1.5% from the prior 16:00 ET close, no new entries
   that day; each would-be entry is logged as skip 'futures_gate'. Missing/stale reading -> fail-open, logged.
 * late start: launched after 9:36 ET -> no ORB entries that day (skip 'late_start_skip'); missed minutes are no longer
   replayed into 'replay' fills. A trigger bar that is > 3 min old when processed (machine paused mid-session) is not
   entered either (skip 'stale_bar_skip'), so we never fill on stale prices.
python3 paper.py [rv_min]   (default 1.5 = the candidate; 0 = Book B, every name)"""
import glob, json, os, sys, time, urllib.request
from datetime import datetime
import numpy as np
from open4 import load, DIR, ET
from orb import daily
import gate

EQ0, LEV, RISK, NMIN, NMAX, FEE, SLIP = 400.0, 2.0, 0.005, 50.0, 200.0, 0.0005, 0.0005
RVMIN = float(sys.argv[1]) if len(sys.argv) > 1 else 1.5      # Book B: 0 = no in-play filter (no-edge mechanics book)
OUT = os.path.join(DIR, '../paper')
os.makedirs(OUT, exist_ok=True)
today = datetime.now(ET).date()
LOG = f'{OUT}/{today}' + ('' if RVMIN == 1.5 else f'-rv{RVMIN:g}') + '.jsonl'
start = time.time()
NOW_FN = time.time                   # tests can override
LATE_MIN = 576                       # 9:36 ET
STALE_S = 180                        # a trigger bar must be processed within 3 min of its close
GATE_DAY = datetime.now(gate.ROME).date().isoformat()   # gate files are keyed by the Europe/Rome session date


LEDGER = os.path.join(DIR, '../ledger.jsonl')     # shared with book.py: every entry, skip and exit


def log(ev):
    ev['at'] = datetime.now(ET).strftime('%H:%M:%S')
    open(LOG, 'a').write(json.dumps(ev) + '\n')
    if ev['ev'] in ('entry', 'exit', 'skip', 'open_range'):
        src = 'orb' if RVMIN == 1.5 else f'orb-rv{RVMIN:g} (no-edge demo)'
        open(LEDGER, 'a').write(json.dumps({'ts': datetime.utcnow().isoformat()[:19] + 'Z', 'src': src, 'day': str(today), **ev}) + '\n')
    print(json.dumps(ev), flush=True)


def candles(sym):
    u = f'https://www.okx.com/api/v5/market/candles?instId={sym}-USDT-SWAP&bar=1m&limit=300'
    for i in range(4):
        try:
            r = json.load(urllib.request.urlopen(urllib.request.Request(u, headers={'user-agent': 'Mozilla/5.0 dexter'}), timeout=15))
            if r.get('code') == '0':
                # confirmed bars only: [t, o, h, l, c, usd volume]
                return sorted([int(x[0]), float(x[1]), float(x[2]), float(x[3]), float(x[4]), float(x[7])] for x in r['data'] if x[8] == '1')
        except Exception:
            time.sleep(2)
    return []


def et_min(ms):
    x = datetime.fromtimestamp(ms / 1000, ET)
    return x.date(), x.hour * 60 + x.minute


# prior-session stats from the 5m cache: ATR14 (RTH) and mean first-bar volume over 14 sessions
syms = sorted(os.path.basename(p)[:-5] for p in glob.glob(f'{DIR}/*.json'))
ctx = {}
for s in syms:
    D = [x for x in daily(load(f'{DIR}/{s}.json')) if x[0] < today][-15:]
    if len(D) < 15:
        continue
    tr = [max(D[i][2], D[i - 1][4]) - min(D[i][3], D[i - 1][4]) for i in range(1, 15)]
    ctx[s] = {'atr': float(np.mean(tr)), 'v0': float(np.mean([x[5] for x in D[1:]]))}

eq, open_pos, done, st = EQ0, {}, set(), {}
log({'ev': 'start', 'equity': eq, 'names': len(ctx), 'rule': f'ORB 5m, RV>={RVMIN:g}, stop 0.1 ATR14, exit 16:00 ET',
     'gates': f'futures gate >{gate.THRESHOLD}% from {gate.GATE_START}; late start > 9:36 ET; stale trigger bar > {STALE_S}s'})
start_m = et_min(start * 1000)[1]
if str(today) >= gate.GATE_START and start_m > LATE_MIN:
    log({'ev': 'skip', 'sym': None, 'why': 'late_start_skip',
         'detail': f"started {datetime.fromtimestamp(start, ET):%H:%M:%S} ET, after 9:36 ET: no ORB entries today, nothing replayed"})
    log({'ev': 'end', 'equity': round(eq, 2), 'pnl_usd': 0.0, 'open_left': []})
    sys.exit(0)
_gate = {}


def gate_state():
    """Futures gate for today, re-read until a real decision exists (the file is written ~15 min before the open)."""
    if _gate.get('status') not in ('ok', 'not_in_force'):
        g = gate.load(GATE_DAY)
        if g.get('status') != _gate.get('status'):
            log({'ev': 'gate', 'state': gate.describe(g), 'gated': g.get('gated', False), 'status': g.get('status')})
        _gate.clear(); _gate.update(g)
    return _gate


while True:
    now_d, now_m = et_min(time.time() * 1000)
    for s in ctx:
        if s in done:
            continue
        bars = [b for b in candles(s) if et_min(b[0])[0] == today and et_min(b[0])[1] >= 570]
        time.sleep(0.15)
        S = st.setdefault(s, {})
        if 'side' not in S:
            first = [b for b in bars if et_min(b[0])[1] < 575]     # 1m limit=300 keeps 9:30 only until ~14:30 ET
            if len(first) < 5:
                continue
            o, c = first[0][1], first[-1][4]
            hi, lo = max(b[2] for b in first), min(b[3] for b in first)
            rv = sum(b[5] for b in first) / ctx[s]['v0'] if ctx[s]['v0'] else 0
            S.update(side=(1 if c > o else -1 if c < o else 0), lvl=(hi if c > o else lo), rv=rv, seen=0)
            log({'ev': 'open_range', 'sym': s, 'dir': S['side'], 'level': S['lvl'], 'rv': round(rv, 2),
                 'in_play': bool(rv >= RVMIN and S['side'] != 0)})
            if rv < RVMIN or S['side'] == 0:
                done.add(s)
                continue
        side, lvl = S['side'], S['lvl']
        for b in [b for b in bars if et_min(b[0])[1] >= 575 and b[0] > S['seen']]:
            S['seen'] = b[0]
            mins = et_min(b[0])[1]
            tag = 'replay' if b[0] / 1000 + 60 < start else 'live'
            if s not in open_pos:
                if (b[2] >= lvl) if side > 0 else (b[3] <= lvl):
                    g = gate_state()
                    if g.get('gated'):
                        log({'ev': 'skip', 'sym': s, 'why': 'futures_gate', 'level': lvl, 'bar_t': mins,
                             'futures_pct': g.get('pct'), 'source': g.get('source')}); done.add(s); break
                    gate.note_fail_open('orb', g)
                    if str(today) >= gate.GATE_START and NOW_FN() - (b[0] / 1000 + 60) > STALE_S:
                        log({'ev': 'skip', 'sym': s, 'why': 'stale_bar_skip', 'level': lvl, 'bar_t': mins,
                             'age_s': round(NOW_FN() - (b[0] / 1000 + 60))}); done.add(s); break
                    e = (max(b[1], lvl) if side > 0 else min(b[1], lvl)) * (1 + side * SLIP)
                    stop = e - side * 0.1 * ctx[s]['atr']
                    notional = min(max(RISK * eq / (abs(e - stop) / e), NMIN), NMAX)
                    used = sum(p['notional'] for p in open_pos.values())
                    if used + notional > LEV * eq:
                        log({'ev': 'skip', 'sym': s, 'why': 'leverage cap', 'used': round(used)}); done.add(s); break
                    open_pos[s] = {'side': side, 'e': e, 'stop': stop, 'notional': notional, 'tag': tag, 'entry_t': mins}
                    log({'ev': 'entry', 'sym': s, 'side': 'long' if side > 0 else 'short', 'price': round(e, 4),
                         'stop': round(stop, 4), 'notional': round(notional, 2), 'risk_usd': round(notional * abs(e - stop) / e, 2), 'tag': tag})
                    if (b[3] <= stop) if side > 0 else (b[2] >= stop):     # trigger minute: pessimistic
                        px = stop
                    else:
                        continue
                else:
                    continue
            else:
                p = open_pos[s]
                if (b[3] <= p['stop']) if side > 0 else (b[2] >= p['stop']):
                    px = min(b[1], p['stop']) if side > 0 else max(b[1], p['stop'])
                elif mins >= 959:
                    px = b[4]
                else:
                    continue
            p = open_pos.pop(s)
            px *= (1 - side * SLIP)
            pnl = p['notional'] * (side * (px / p['e'] - 1) - 2 * FEE)
            eq += pnl
            done.add(s)
            log({'ev': 'exit', 'sym': s, 'price': round(px, 4), 'pnl_usd': round(pnl, 2), 'equity': round(eq, 2),
                 'why': 'stop' if mins < 959 else 'close', 'tag': p['tag']})
            break
    if now_m >= 961 or len(done) == len(ctx):
        break
    time.sleep(max(5, 60 - (time.time() % 60) + 3))
log({'ev': 'end', 'equity': round(eq, 2), 'pnl_usd': round(eq - EQ0, 2), 'open_left': list(open_pos)})
