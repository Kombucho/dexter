"""Perp-only setups from the X file, on Hyperliquid 1h candles (since Apr 2026) and funding history.
A) Sunday-evening snap: weekend book vs the 20:05 ET reopen. Long the pre-snap mark when the weekend book sits >1% under Friday's close.
B) Funding extremes: long when 24h funding is under its trailing-30d 5th percentile and price > 20-day EMA; avoid/short above the 95th
   or >40%/yr with price < EMA9. Outcome: next 5 days, minus the same-window average of all coins."""
import json,os,numpy as np
from datetime import datetime
from zoneinfo import ZoneInfo
from data import DATA
from funding import funding
ET=ZoneInfo('America/New_York')
H={}
for f in os.listdir(os.path.join(DATA,'hl1h')):
    if not f.startswith('xyz_'): continue
    b=json.load(open(os.path.join(DATA,'hl1h',f)))
    if len(b)<500: continue
    H[f[:-5].replace('_',':',1)]={int(x['t']):float(x['c']) for x in b}
def at(m,dt):  # close of the 1h candle that ENDS at dt (ET)
    return m.get(int(dt.timestamp()*1000)-3600000)
# A) Sunday snap
rows=[]
for c,m in H.items():
    ks=sorted(m); d0=datetime.fromtimestamp(ks[0]/1000,ET).date(); d1=datetime.fromtimestamp(ks[-1]/1000,ET).date()
    from datetime import timedelta
    d=d0
    while d<=d1:
        if d.weekday()==4:
            fri=at(m,datetime(d.year,d.month,d.day,16,tzinfo=ET)); s=d+timedelta(days=2); mo=d+timedelta(days=3)
            pre=at(m,datetime(s.year,s.month,s.day,20,tzinfo=ET)); post=at(m,datetime(s.year,s.month,s.day,21,tzinfo=ET))
            mon=at(m,datetime(mo.year,mo.month,mo.day,10,tzinfo=ET))
            if fri and pre and post and mon: rows.append((str(s),c,pre/fri-1,post/pre-1,mon/pre-1))
        d+=timedelta(days=1)
R=np.array([(r[2],r[3],r[4]) for r in rows]); wk=np.array([r[0] for r in rows])
def clus(x,g):
    u=sorted(set(g)); v=np.array([x[g==k].mean() for k in u]); return v.mean(),v.mean()/(v.std(ddof=1)/np.sqrt(len(v))) if len(v)>2 else float('nan'),len(v)
print(f"A) Sunday snap: {len(rows)} coin-weekends, {len(set(wk))} weekends")
for name,m in [('all',np.ones(len(R),bool)),('weekend book < Fri -1%',R[:,0]<-0.01),('weekend book < Fri -3%',R[:,0]<-0.03),('weekend book > Fri +1%',R[:,0]>0.01)]:
    if m.sum()<5: print(f"   {name:26} n={m.sum()}"); continue
    a=clus(R[m,1],wk[m]); b=clus(R[m,2],wk[m])
    print(f"   {name:26} n={m.sum():4}  pre->21:00 ET {a[0]*100:+.2f}% (t {a[1]:+.1f}, {a[2]} wkends)  pre->Mon 10:00 {b[0]*100:+.2f}% (t {b[1]:+.1f})")
print("   correlation weekend move vs snap:",round(np.corrcoef(R[:,0],R[:,1])[0,1],2))
# B) funding extremes, daily
daily={}
for c,m in H.items():
    F=funding(c,210)
    if not F: continue
    fh={x['time']//3600000:float(x['fundingRate'])*876000 for x in F}
    ks=sorted(m); px=np.array([m[k] for k in ks]); hrs=np.array([k//3600000 for k in ks])
    f=np.array([fh.get(h,np.nan) for h in hrs])
    idx=np.arange(23,len(px),24)  # one decision per 24h
    e20=None
    closes=px[idx]; a=2/21; e=np.empty(len(closes)); e[0]=closes[0]
    for i in range(1,len(closes)): e[i]=a*closes[i]+(1-a)*e[i-1]
    a9=2/10; e9=np.empty(len(closes)); e9[0]=closes[0]
    for i in range(1,len(closes)): e9[i]=a9*closes[i]+(1-a9)*e9[i-1]
    for n,i in enumerate(idx):
        if n<30 or n+5>=len(idx): continue
        f24=np.nanmean(f[i-23:i+1]); hist=np.array([np.nanmean(f[j-23:j+1]) for j in idx[n-30:n]])
        fwd=closes[n+5]/closes[n]-1
        daily.setdefault(hrs[i]//24,[]).append((c,f24,np.nanpercentile(hist,5),np.nanpercentile(hist,95),closes[n]>e[n],closes[n]<e9[n],fwd))
X=[]
for dday,v in daily.items():
    if len(v)<8: continue
    mk=np.mean([r[6] for r in v])
    for r in v: X.append((dday,)+r[1:6]+(r[6]-mk,))
X=np.array(X,dtype=float); g=(X[:,0]//7).astype(int)
print(f"\nB) Funding extremes: {len(X)} coin-days, {len(set(g))} weeks; outcome = next 5d minus all-coin average")
for name,m in [('low funding (<p5) & >EMA20',(X[:,1]<X[:,2])&(X[:,4]==1)),('low funding (<p5), any trend',X[:,1]<X[:,2]),
               ('high funding (>p95 or >40%)',(X[:,1]>X[:,3])|(X[:,1]>40)),('high funding & <EMA9 (short)',((X[:,1]>X[:,3])|(X[:,1]>40))&(X[:,5]==1))]:
    if m.sum()<10: print(f"   {name:30} n={m.sum()}"); continue
    a=clus(X[m,6],g[m]); print(f"   {name:30} n={m.sum():4}  5d excess {a[0]*100:+.2f}% (t {a[1]:+.1f}, {a[2]} weeks)")
