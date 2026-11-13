"""Cross-venue funding pairs: the same stock listed on two HIP-3 dexes. Short the venue paying higher funding,
long the other: no price exposure, collect the gap. Prints today's gaps and each pair's history (funding cache)."""
import numpy as np, sys
from funding import funding, post
DEXES=['xyz','io','para','mkts']
ALIAS={'ANTH':'ANT'}  # io:ANTH is NOT the same contract as xyz:ANT (price ratio 0.057), kept out below
rows={}
for d in DEXES:
    m,c=post({'type':'metaAndAssetCtxs','dex':d})
    for u,x in zip(m['universe'],c):
        if u.get('isDelisted'): continue
        rows.setdefault(u['name'].split(':')[1],[]).append((u['name'],float(x['funding'])*876000,float(x['dayNtlVlm']),float(x['openInterest'])*float(x['markPx']),float(x['markPx'])))
print(f"{'stock':7}{'short (pays more)':>20}{'long':>14}  gap now  hist gap  weeks right  short-leg vol/OI")
out=[]
for s,v in rows.items():
    if len(v)<2: continue
    v=sorted(v,key=lambda r:-r[1]); hi,lo=v[0],v[-1]
    if abs(hi[4]/lo[4]-1)>0.02: continue  # different contracts
    fa={x['time']//3600000:float(x['fundingRate']) for x in funding(hi[0],120)}; fb={x['time']//3600000:float(x['fundingRate']) for x in funding(lo[0],120)}
    hs=sorted(set(fa)&set(fb)); d=np.array([fa[h]-fb[h] for h in hs])
    wk=[d[i:i+168].sum() for i in range(0,len(d)-167,168)]
    out.append((hi[1]-lo[1],s,hi,lo,d.mean()*876000 if len(d) else float('nan'),f"{sum(w>0 for w in wk)}/{len(wk)}"))
for gap,s,hi,lo,hist,wr in sorted(out,reverse=True):
    print(f"{s:7}{hi[0]:>20}{lo[0]:>14}  {gap:+6.1f}%  {hist:+6.1f}%   {wr:>6}     ${min(hi[2],lo[2])/1e6:.1f}M / ${min(hi[3],lo[3])/1e6:.1f}M")
