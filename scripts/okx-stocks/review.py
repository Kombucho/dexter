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
