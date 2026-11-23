"""Read the paper ledger (data/okx-stocks/ledger.jsonl) back: per strategy, signals taken vs skipped and why, closed
trades (paper and shadow) with P&L, R, win rate and best/worst excursion. python3 review.py [since YYYY-MM-DD]"""
import json, os, sys
from collections import defaultdict
import numpy as np

L = os.path.join(os.path.dirname(os.path.abspath(__file__)), '../../data/okx-stocks/ledger.jsonl')
since = sys.argv[1] if len(sys.argv) > 1 else ''
ev = [e for e in map(json.loads, open(L)) if e['ts'][:10] >= since]
by = defaultdict(lambda: defaultdict(list))
for e in ev:
    key = e.get('sleeve') or e['src']
    if e['ev'] == 'signal':
        by[key]['signals'].append(e)
    elif e['ev'] == 'exit':
        by[key][e.get('kind', 'paper')].append(e)
    elif e['ev'] == 'entry':
        by[key]['entries'].append(e)
print(f"ledger: {len(ev)} events since {since or 'start'}\n")
for k, g in by.items():
    sig = g['signals']
    sk = defaultdict(int)
    for s in sig:
        if s['decision'] != 'taken':
            sk[s['decision'][9:]] += 1
    print(f"{k}")
    if sig:
        print(f"   signals {len(sig)} · taken {sum(s['decision'] == 'taken' for s in sig)} · skipped " +
              (', '.join(f'{v} {r}' for r, v in sk.items()) or '0'))
    if g['entries']:
        print(f"   entries {len(g['entries'])}")
    for kind in ('paper', 'shadow'):
        x = g[kind]
        if not x:
            continue
        pnl = np.array([e['pnl_usd'] for e in x])
        R = np.array([e['R'] for e in x if e.get('R') is not None])
        line = f"   {kind:6s} closed {len(x)} · ${pnl.sum():+.2f} · win {np.mean(pnl > 0) * 100:.0f}%"
        if len(R):
            line += f" · avg {R.mean():+.2f}R · best {R.max():+.2f}R · worst {R.min():+.2f}R"
        if 'mfe_R' in x[0]:
            line += f" · avg best excursion {np.mean([e['mfe_R'] for e in x]):+.2f}R, worst {np.mean([e['mae_R'] for e in x]):+.2f}R"
        print(line)
        whys = defaultdict(int)
        for e in x:
            whys[e['why']] += 1
        print('          exits: ' + ', '.join(f'{v} {w}' for w, v in whys.items()))


F = os.path.join(os.path.dirname(os.path.abspath(__file__)), '../../data/okx-stocks/futures.jsonl')

def _orb_swing_line(day, ev):
    """One-line ORB / swing result for the same session as a futures snapshot (read-only)."""
    orb = [e for e in ev if e.get('ev') == 'exit' and e.get('src') == 'orb' and (e.get('day') or e['ts'][:10]) == day]
    swing = [e for e in ev if e.get('ev') == 'exit' and e.get('src') == 'book' and e.get('kind') == 'paper' and e['ts'][:10] == day]
    bits = []
    if orb:
        pnl = sum(e['pnl_usd'] for e in orb)
        wins = sum(1 for e in orb if e['pnl_usd'] > 0)
        bits.append(f"ORB {wins} for {len(orb)} ${pnl:+.2f}")
    if swing:
        pnl = sum(e['pnl_usd'] for e in swing)
        names = ', '.join(f"{e.get('sym','?')} {e.get('why','exit')} ${e['pnl_usd']:+.2f}" for e in swing)
        bits.append(f"swing {len(swing)} closed ${pnl:+.2f} ({names})")
    return ' · '.join(bits) if bits else 'no ORB/swing closes yet'


if os.path.exists(F):
    flines = [json.loads(l) for l in open(F) if l.strip()]
    if since:
        flines = [r for r in flines if r.get('session_date', '') >= since]
    # one pre-open row per session: the snapshot closest to 15:15 Europe/Rome
    by_day = {}
    for r in flines:
        d = r.get('session_date')
        if not d:
            continue
        cur = by_day.get(d)
        if cur is None:
            by_day[d] = r
            continue
        def _dev(row):
            try:
                t = row.get('asof') or ''
                hhmm = t[11:16]
                h, m = int(hhmm[:2]), int(hhmm[3:5])
                return abs((h * 60 + m) - (15 * 60 + 15))
            except Exception:
                return 10**9
        if _dev(r) < _dev(cur):
            by_day[d] = r
    if by_day:
        print('futures (log-only, does not affect trades)')
        for d in sorted(by_day):
            r = by_day[d]
            c = r.get('contracts') or {}
            bits = []
            for k in ('US500', 'US100', 'ES=F', 'NQ=F', 'YM=F', 'RTY=F', 'VIX'):
                if k in c and c[k].get('pct_vs_close') is not None:
                    bits.append(f"{k} {c[k]['pct_vs_close']:+.2f}%")
            extra = _orb_swing_line(d, ev)
            print(f"   {d} {r.get('label','?')} vs prior cash close: " +
                  ('  '.join(bits) or 'no data') +
                  (f"  ·  {extra}" if extra else ''))
