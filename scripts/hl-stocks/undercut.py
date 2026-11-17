"""Undercut & reclaim (@ohiain cards, 17 Nov 2026): price undercuts a support pivot (prior N-day low), then closes back
above it. Entry 1 = next open after the reclaim close, stop under the undercut low. Entry 2 = break of the reclaim
day's high within 5 days, same stop. Short mirror = failed breakout (overshoot a resistance pivot, close back under).
Same engine, fees, funding and excess-vs-universe as strategies.py; rules fixed before looking at results."""
import numpy as np
from strategies import T,run,report,prep,shift,rmin,rmax,ema,atr,trade
from data import load
S={}
def setups(d,N,ctx_name,ctx,maxhold=30,tag=''):
    o,h,l,c=d['o'],d['h'],d['l'],d['c']; e21=d['e21']; n=len(c)
    piv=shift(rmin(l,N),3)      # support pivot: N-day low, ending 3 bars ago (a level that existed before the dip)
    rpiv=shift(rmax(h,N),3)
    und=np.zeros(n,bool); uidx=np.full(n,-1)
    for i in range(N+3,n):      # an undercut in the last 1-5 bars (low pierced the pivot), today closes back above it
        for k in range(0,5):
            if l[i-k]<piv[i]: und[i]=True; uidx[i]=i-k; break
    lowsince=np.array([l[uidx[i]:i+1].min() if uidx[i]>=0 else np.nan for i in range(n)])
    rec=und&(c>piv)&(shift(c,1)<=piv)&ctx
    stop1=lambda i,e:lowsince[i]*0.998 if (e-lowsince[i])/e<0.12 else None
    S.setdefault(f'UR1 reclaim, exit<EMA21 {tag}{ctx_name}',[]).extend(run(d,rec,1,stop1,lambda j,e,p:c[j]<e21[j] and j>0,maxhold=maxhold))
    S.setdefault(f'UR1 reclaim, TP 2R {tag}{ctx_name}',[]).extend(run(d,rec,1,stop1,lambda j,e,p:False,maxhold=maxhold,tp=None) if False else run2R(d,rec,stop1,maxhold))
    def e2(i,k):  # second entry: break of the reclaim-day high within 5 bars
        for kk in range(k,min(k+5,n)):
            if h[kk]>h[i]: return ('at',kk,max(o[kk],h[i]))
        return None
    S.setdefault(f'UR2 break of reclaim high {tag}{ctx_name}',[]).extend(run_e2(d,rec,lowsince,e2,maxhold))
    # short mirror: overshoot above the N-day high (resistance), close back under it = failed breakout
    ov=np.zeros(n,bool); oidx=np.full(n,-1)
    for i in range(N+3,n):
        for k in range(0,5):
            if h[i-k]>rpiv[i]: ov[i]=True; oidx[i]=i-k; break
    hisince=np.array([h[oidx[i]:i+1].max() if oidx[i]>=0 else np.nan for i in range(n)])
    fb=ov&(c<rpiv)&(shift(c,1)>=rpiv)
    S.setdefault(f'FB failed breakout short {tag}',[]).extend(run(d,fb,-1,lambda i,e:hisince[i]*1.002 if (hisince[i]-e)/e<0.12 else None,lambda j,e,p:c[j]>e21[j],maxhold=maxhold))
def run2R(d,sig,stopf,maxhold):
    o,h,l,c=d['o'],d['h'],d['l'],d['c']; out=[]; n=len(c); i=0
    while i<n-2:
        if not sig[i]: i+=1; continue
        k=i+1; e=o[k]; st=stopf(i,e)
        if st is None or st>=e: i+=1; continue
        tg=e+2*(e-st); j=k; px=None
        while j<n:
            if l[j]<=st: px=min(o[j],st) if j>k else st; break
            if h[j]>=tg: px=max(o[j],tg) if j>k else tg; break
            if j-k+1>=maxhold: px=c[j]; break
            j+=1
        if px is None: break
        out.append(trade(d,k,1,e,min(j,n-1),px)); i=j+1
    return out
def run_e2(d,sig,lowsince,e2,maxhold):
    o,h,l,c,e21=d['o'],d['h'],d['l'],d['c'],d['e21']; out=[]; n=len(c); i=0
    while i<n-2:
        if not sig[i]: i+=1; continue
        r=e2(i,i+1)
        if not r: i+=1; continue
        _,k,e=r; st=lowsince[i]*0.998
        if (e-st)/e>0.15: i+=1; continue
        j=k; px=None
        while j<n:
            if l[j]<=st: px=min(o[j],st) if j>k else st; break
            if j>k and c[j]<e21[j]: px=c[j]; break
            if j-k+1>=maxhold: px=c[j]; break
            j+=1
        if px is None: break
        out.append(trade(d,k,1,e,min(j,n-1),px)); i=j+1
    return out
with np.errstate(invalid='ignore',divide='ignore'):
    for d in T:
        up=(d['c']>d['s200'])&(d['e21']>d['e50'])   # ohiain's pictures: base above rising EMAs
        allc=np.ones(len(d['c']),bool)
        for N in (20,50):
            setups(d,N,'uptrend',up,tag=f'{N}d ')
            setups(d,N,'any',allc,tag=f'{N}d ')
print(f"{len(T)} tickers 10y daily; after 0.1% fees + 5.5%/yr funding; excess = vs equal-weight universe")
for k in sorted(S): report(k,S[k])
