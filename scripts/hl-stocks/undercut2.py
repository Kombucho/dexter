"""Undercut & reclaim, cleaner exits: stop under the undercut low; (a) TP 3R / 20d, (b) trail: exit on a close < EMA21 only
after price has closed above EMA21 once (the EMA21 exit in undercut.py fired on day 1, since a reclaim sits under the EMAs).
Plus BTC daily (Yahoo BTC-USD, 24/7, no funding/excess) and BTC 1h on Hyperliquid."""
import numpy as np, json, urllib.request, time
from strategies import T,trade,report,shift,rmin,prep
from data import load
def ur(d,N,ctx,mode,maxhold=20):
    o,h,l,c,e21=d['o'],d['h'],d['l'],d['c'],d['e21']; n=len(c)
    piv=shift(rmin(l,N),3); out=[]; i=N+8
    while i<n-2:
        u=[i-k for k in range(5) if l[i-k]<piv[i]]
        if not(u and c[i]>piv[i] and c[i-1]<=piv[i] and ctx[i]): i+=1; continue
        lo=l[u[-1]:i+1].min(); k=i+1; e=o[k]; st=lo*0.998
        if st>=e or (e-st)/e>0.12: i+=1; continue
        tg=e+3*(e-st); j=k; px=None; above=False
        while j<n:
            if l[j]<=st: px=min(o[j],st) if j>k else st; break
            if mode=='3R' and h[j]>=tg: px=max(o[j],tg) if j>k else tg; break
            if mode=='trail':
                if above and c[j]<e21[j]: px=c[j]; break
                above|=c[j]>e21[j]
            if j-k+1>=(maxhold if mode=='3R' else 60): px=c[j]; break
            j+=1
        if px is None: break
        out.append((trade(d,k,1,e,min(j,n-1),px),(px-e)/(e-st))); i=j+1
    return out
S={}; RR={}
with np.errstate(invalid='ignore',divide='ignore'):
    for d in T:
        up=(d['c']>d['s200'])&(d['e21']>d['e50']); allc=np.ones(len(d['c']),bool)
        for N in (20,50):
            for cn,cx in (('uptrend',up),('any',allc)):
                for m in ('3R','trail'):
                    r=ur(d,N,cx,m); k=f'UR {N}d {cn:7} {m}'
                    S.setdefault(k,[]).extend(x[0] for x in r); RR.setdefault(k,[]).extend(x[1] for x in r)
print("STOCKS 10y daily (46 tickers), after fees+funding; R = multiple of the stop distance")
for k in sorted(S):
    report(k,S[k]); R=np.array(RR[k]); print(f"{'':34}avg R {R.mean():+.2f}  win(R>0) {np.mean(R>0)*100:.0f}%")
# BTC daily
def btc_daily(N,mode):
    b=load('BTC-USD'); d=prep('BTC-USD',b,minlen=300)
    with np.errstate(invalid='ignore',divide='ignore'): r=ur(d,N,np.ones(len(d['c']),bool),mode)
    R=np.array([x[1] for x in r])-0.0011*0  # fee in R handled below roughly
    P=np.array([x[0]['pnl'] for x in r])
    return len(R),R.mean(),R.mean()/R.std()*np.sqrt(len(R)),np.mean(R>0),np.median(R),P.mean()
print("\nBTC-USD daily 10y (24/7 bars)")
for N in (20,50):
    for m in ('3R','trail'):
        n,a,t,w,md,p=btc_daily(N,m); print(f"  {N}d {m:5}: n={n} avg R {a:+.2f} t {t:+.1f} win {w*100:.0f}% median R {md:+.2f}  avg pnl {p*100:+.2f}%")
# BTC 1h on HL
def post(q):
    r=urllib.request.Request('https://api.hyperliquid.xyz/info',data=json.dumps(q).encode(),headers={'Content-Type':'application/json'})
    return json.load(urllib.request.urlopen(r,timeout=60))
now=int(time.time()*1000); c=post({"type":"candleSnapshot","req":{"coin":"BTC","interval":"1h","startTime":now-208*86400000,"endTime":now}})
a=np.array([[float(x[k]) for k in 'ohlc'] for x in c]); o,h,l,cl=a.T
def e(x,n):
    k=2/(n+1); y=np.empty_like(x); y[0]=x[0]
    for i in range(1,len(x)): y[i]=x[i]*k+y[i-1]*(1-k)
    return y
e21=e(cl,21)
print(f"\nBTC 1h on Hyperliquid, {len(cl)} bars (~{len(cl)//24}d), BTC {(cl[-1]/cl[0]-1)*100:+.0f}%")
for N in (24,72):
    for fee,fl in ((0.0003,'maker'),(0.0011,'taker')):
        for m in ('3R','trail'):
            piv=np.r_[np.full(N+3,np.nan),[l[i-N-3:i-3].min() for i in range(N+3,len(cl))]]; R=[]; i=N+8
            while i<len(cl)-2:
                u=[i-k for k in range(5) if l[i-k]<piv[i]]
                if not(u and cl[i]>piv[i] and cl[i-1]<=piv[i]): i+=1; continue
                lo=l[u[-1]:i+1].min(); k=i+1; en=o[k]; st=lo*0.999
                if st>=en: i+=1; continue
                tg=en+3*(en-st); j=k; px=None; ab=False
                while j<len(cl):
                    if l[j]<=st: px=st; break
                    if m=='3R' and h[j]>=tg: px=tg; break
                    if m=='trail':
                        if ab and cl[j]<e21[j]: px=cl[j]; break
                        ab|=cl[j]>e21[j]
                    if j-k+1>=48: px=cl[j]; break
                    j+=1
                if px is None: break
                R.append((px-en)/(en-st)-fee*en/(en-st)); i=j+1
            R=np.array(R); print(f"  pivot {N}h low, {fl} fees, {m:5}: n={len(R)} avg R {R.mean():+.2f} t {R.mean()/R.std()*np.sqrt(len(R)):+.1f} win {np.mean(R>0)*100:.0f}% median {np.median(R):+.2f}")
