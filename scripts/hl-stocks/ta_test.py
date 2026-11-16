"""Does TA agreement help? For every historical playbook trade (strategies.py, 10y, 40 tickers), score the TA card on
the signal bar (no 4h: not available historically) and compare trades by net agreement (agree - against) with the
trade's side. Votes are fixed rules, nothing fitted, so the whole sample is out of sample."""
import numpy as np, json, os
from strategies import T, S
import ta
from data import DATA
byt={d['t']:d for d in T}
for d in T: ta.prep_ta(d); d['ix']={dy:k for k,dy in enumerate(d['day'])}
rows=[]
with np.errstate(invalid='ignore',divide='ignore'):
  for name,R in S.items():
    if 'Kell' in name or '8% stop' in name: continue
    side=-1 if 'short' in name else 1
    for r in R:
        d=byt[r['t']]; k=d['ix'][r['day']]; i=k if name.startswith('2') else k-1  # RSI(2) enters at the signal close
        if i<200: continue
        cd=ta.card(d,i); a,n=ta.agree(cd,side)
        rows.append(dict(s=name,net=a-(n-a),agree=a,pnl=r['pnl'],exc=r['exc'],mo=r['mo'],side=side,
                         **{k_:x for k_,_,x in cd['votes']}))
def tstat(rs):
    cl={}
    for r in rs:
        if not np.isnan(r['exc']): cl.setdefault(r['mo'],[]).append(r['exc'])
    x=np.array([np.mean(v) for v in cl.values()])
    return x.mean()/(x.std(ddof=1)/np.sqrt(len(x))) if len(x)>2 else np.nan
def line(lab,rs):
    if len(rs)<20: return f"  {lab:28} n={len(rs)}"
    P=np.array([r['pnl'] for r in rs]); E=np.array([r['exc'] for r in rs]); E=E[~np.isnan(E)]
    return f"  {lab:28} n {len(rs):5}  win {np.mean(P>0)*100:3.0f}%  pnl {P.mean()*100:+5.2f}%  median {np.median(P)*100:+5.2f}%  excess {E.mean()*100:+5.2f}% (t {tstat(rs):+4.1f})"
B=[('net agree <= 0',lambda r:r['net']<=0),('net agree 1-3',lambda r:1<=r['net']<=3),('net agree 4-5',lambda r:4<=r['net']<=5),('net agree >= 6',lambda r:r['net']>=6)]
for side,lab in ((1,'LONG setups'),(-1,'SHORT setups')):
    rs=[r for r in rows if r['side']==side]
    print(f"\n{lab} ({len(rs)} trades), by TA net agreement on the signal bar:")
    for b,f in B: print(line(b,[r for r in rs if f(r)]))
    print("  each vote alone (trades where it agreed vs disagreed):")
    for k in ('Ichimoku D','Ichimoku W','MAs','RSI14','RSI div','MACD','ADX','Volume','Pattern'):
        ag=[r for r in rs if r[k]==side]; ds=[r for r in rs if r[k]==-side]
        ea=np.nanmean([r['exc'] for r in ag])*100 if ag else np.nan; ed=np.nanmean([r['exc'] for r in ds])*100 if ds else np.nan
        print(f"    {k:11} agrees n {len(ag):5} excess {ea:+5.2f}% (t {tstat(ag):+4.1f})  |  against n {len(ds):5} excess {ed:+5.2f}%")
