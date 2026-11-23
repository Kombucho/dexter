"""Futures gate (LIVE from the 2026-11-24 session; user decision 23 Nov 2026, ends the 20 Nov rule freeze).

Rule: take the pre-open S&P futures reading that futures.py records at ~15:15 Europe/Rome (= 9:15 ET while both
zones are on standard time): % change of the last price vs the prior weekday 16:00 ET cash close.
Source: OKX US500-USDT-SWAP; if that is missing or stale, Yahoo ES=F. If |change| > 1.5% the session is GATED:
  * paper.py (ORB intraday) takes no new entries that day (each would-be entry logged as skip 'futures_gate');
  * book.py opens no new SHORT positions that day (signal logged 'skipped: futures_gate', tracked as a shadow).
Longs and every existing position (stops, rule exits, time stops) are untouched.
Missing / stale / late reading -> FAIL-OPEN (not gated), logged loudly.

State file per session: data/okx-stocks/gate-YYYY-MM-DD.json (YYYY-MM-DD = Europe/Rome date of the session).
"""
import json, os
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.normpath(os.path.join(HERE, '../../data/okx-stocks'))
LEDGER = os.path.join(DATA, 'ledger.jsonl')
ROME, ET = ZoneInfo('Europe/Rome'), ZoneInfo('America/New_York')

GATE_START = '2026-11-24'       # first session the gate is in force
THRESHOLD = 1.5                 # percent, |S&P futures change vs prior 16:00 ET close|, strictly greater gates
SOURCES = ('US500', 'ES=F')     # priority order
MAX_STALE_MIN = 20              # last bar must be within 20 min of the snapshot time
LATEST_ET = (9, 35)             # a reading taken after 9:35 ET is not a pre-open reading -> fail-open
EARLIEST_ET = (4, 0)            # ... nor one taken before 4:00 ET on the session day


def path(day):
    return os.path.join(DATA, f'gate-{day}.json')


def _ts(s):
    return datetime.fromisoformat(s)


def decide(rec, threshold=THRESHOLD):
    """Gate decision from one futures.py record. Pure function (no I/O)."""
    day = rec.get('session_date')
    out = {'day': day, 'threshold_pct': threshold, 'rule': f'|S&P futures vs prior 16:00 ET close| > {threshold}% '
           '-> no new ORB entries, no new book shorts', 'asof': rec.get('asof'), 'asof_et': rec.get('asof_et'),
           'prior_cash_close_et': rec.get('prior_cash_close_et'), 'gated': False, 'fail_open': True,
           'direction': None, 'pct': None, 'source': None, 'status': None, 'problems': [],
           'decided_at': datetime.now(ROME).isoformat(timespec='seconds')}
    probs = out['problems']
    try:
        asof = _ts(rec['asof'])
        asof_et = asof.astimezone(ET)
    except Exception:
        out['status'] = 'bad_record'; probs.append('record has no usable asof'); return out
    hm = (asof_et.hour, asof_et.minute)
    if hm > LATEST_ET or hm < EARLIEST_ET:
        probs.append(f'reading at {asof_et:%H:%M} ET is outside the pre-open window '
                     f'{EARLIEST_ET[0]:02d}:{EARLIEST_ET[1]:02d}-{LATEST_ET[0]:02d}:{LATEST_ET[1]:02d} ET')
        out['status'] = 'late_or_early_reading'
        return out
    try:
        cash = _ts(rec['prior_cash_close_et'])
    except Exception:
        cash = None
    c = rec.get('contracts') or {}
    for k in SOURCES:
        x = c.get(k)
        if not x or x.get('pct_vs_close') is None:
            probs.append(f'{k}: no reading'); continue
        try:
            last_t, pc_t = _ts(x['last_t']), _ts(x['prior_close_t'])
        except Exception:
            probs.append(f'{k}: no timestamps'); continue
        age = (asof - last_t).total_seconds() / 60
        if age > MAX_STALE_MIN or age < -5:
            probs.append(f'{k}: last bar {age:.0f} min old (stale)'); continue
        if cash is not None and not (timedelta(0) <= cash - pc_t <= timedelta(minutes=30)):
            probs.append(f'{k}: prior-close bar {pc_t.isoformat()} is not the 16:00 ET close'); continue
        pct = float(x['pct_vs_close'])
        out.update(pct=round(pct, 3), source=k, last=x.get('last'), prior_close=x.get('prior_close'),
                   last_t=x['last_t'], fail_open=False, status='ok',
                   gated=abs(pct) > threshold, direction='up' if pct > 0 else 'down' if pct < 0 else 'flat')
        others = {kk: c[kk]['pct_vs_close'] for kk in ('US500', 'ES=F', 'US100', 'NQ=F', 'VIX') if kk in c}
        out['other_readings_pct'] = others
        return out
    out['status'] = 'missing_or_stale'
    return out


def write(rec):
    """Decide and write the per-day gate file (+ one ledger line). An existing 'ok' decision is never overwritten:
    the first good pre-open reading of the day is the one that counts."""
    g = decide(rec)
    day = g['day']
    if not day or day < GATE_START:
        g['status'] = (g['status'] or '') + ' (gate not in force before ' + GATE_START + ')'
        return g, False
    p = path(day)
    if os.path.exists(p):
        try:
            old = json.load(open(p))
            if old.get('status') == 'ok':
                return old, False
        except Exception:
            pass
    tmp = p + '.tmp'
    json.dump(g, open(tmp, 'w'), indent=1)
    os.replace(tmp, p)
    _ledger({'src': 'gate', 'ev': 'gate', 'day': day, 'gated': g['gated'], 'fail_open': g['fail_open'],
             'status': g['status'], 'pct': g['pct'], 'source': g['source'], 'direction': g['direction'],
             'threshold_pct': g['threshold_pct'], 'problems': g['problems']})
    return g, True


def load(day):
    """Gate state for a session day (Europe/Rome date string). Never raises; missing -> fail-open dict."""
    if day < GATE_START:
        return {'day': day, 'gated': False, 'fail_open': False, 'status': 'not_in_force'}
    p = path(day)
    try:
        g = json.load(open(p))
        if g.get('day') == day:
            return g
        return {'day': day, 'gated': False, 'fail_open': True, 'status': 'bad_file', 'problems': [f'{p} is for {g.get("day")}']}
    except FileNotFoundError:
        return {'day': day, 'gated': False, 'fail_open': True, 'status': 'missing',
                'problems': [f'{p} not found (futures.py did not run or failed) -> fail-open']}
    except Exception as e:
        return {'day': day, 'gated': False, 'fail_open': True, 'status': 'bad_file', 'problems': [f'{p}: {e}']}


def note_fail_open(src, g):
    """One ledger line per (src, day) when a reader had to fail open because the gate file was missing/bad."""
    if g.get('status') in ('ok', 'not_in_force') or not g.get('fail_open'):
        return
    day = g['day']
    try:
        for l in open(LEDGER):
            if '"gate_fail_open"' in l:
                e = json.loads(l)
                if e.get('ev') == 'gate_fail_open' and e.get('src') == src and e.get('day') == day:
                    return
    except FileNotFoundError:
        pass
    _ledger({'src': src, 'ev': 'gate_fail_open', 'day': day, 'status': g.get('status'), 'problems': g.get('problems')})


def _ledger(ev):
    ev = {'ts': datetime.now(timezone.utc).isoformat()[:19] + 'Z', **ev}
    open(LEDGER, 'a').write(json.dumps(ev, default=str) + '\n')


def describe(g):
    if g.get('status') == 'not_in_force' or 'not in force' in str(g.get('status')):
        return 'futures gate not in force'
    if g.get('fail_open'):
        return f"futures gate FAIL-OPEN (not gated): {g.get('status')}; " + '; '.join(g.get('problems') or [])
    return (f"futures gate {'GATED' if g['gated'] else 'open'}: {g['source']} {g['pct']:+.2f}% vs prior close "
            f"(threshold ±{g['threshold_pct']}%){' -> no new ORB entries, no new shorts' if g['gated'] else ''}")
