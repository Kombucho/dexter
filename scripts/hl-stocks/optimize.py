"""Search Ichimoku settings x higher timeframe x trigger x RSI/volume filters.
Fit on 2016-2022 (in-sample), judge on 2023-2026 (out-of-sample).
Outcome: 20-day forward return from next open, minus that ticker's the same-day average of every ticker (market-relative excess). Significance: average per ticker-month first (overlapping days are not independent)."""
import numpy as np, json, os, time, itertools, sys
from data import universe, load, DATA
from indicators import *
PARAMS={'classic 9/26/52':(9,26,52),'fast 7/22/44':(7,22,44),'slow 18/52/104':(18,52,104),'crypto 20/60/120':(20,60,120)}
HTFS=['none','weekly ichi>=4','weekly ichi=5','monthly >10m SMA']
TRIG=['daily=5','fresh daily 5 (<=5 bars)','pullback to daily kijun']
FILT=['none','RSI 50-70','vol 5d>50d','RSI 50-70 + vol']
def prep(t):
    b=load(t)
    if not b or len(b)<700: return None
    ts=np.array([x['t'] for x in b]);o,h,l,c,v=[np.array([x[k] for x in b],float) for k in 'ohlcv']
    n=len(c); A=atr(h,l,c); R=rsi(c); vr=sma(v,5)/np.where(sma(v,50)==0,np.nan,sma(v,50))
    yr=np.array([time.gmtime(x).tm_year for x in ts]); mo=np.array([time.strftime('%Y-%m',time.gmtime(x)) for x in ts])
    fwd=np.full(n,np.nan); fwd[:-21]=c[20:-1]/o[1:-20]-1
    exc=fwd.copy()  # replaced by market-relative excess in relative()
    day=np.array([time.strftime('%Y-%m-%d',time.gmtime(x)) for x in ts])
    wh,wl,wc,wv,wi=resample(ts,o,h,l,c,v,'%G-%V')
    mh,ml,mc,mv,mi=resample(ts,o,h,l,c,v,'%Y-%m')
    m10=sma(mc,10); mup=np.where(mi>=0,(mc>m10)[np.clip(mi,0,None)],False)&~np.isnan(m10[np.clip(mi,0,None)])
    S={}
    for name,(a,k,s) in PARAMS.items():
        bull,_,kij,_,_=ichimoku(h,l,c,a,k,s); wb,_,_,_,_=ichimoku(wh,wl,wc,a,k,s)
        wd=np.where(wi>=0,wb[np.clip(wi,0,None)],-1)
        fresh=np.zeros(n,bool)
        for d in range(6): fresh|=(shift(bull.astype(float),d)==5)&(shift(bull.astype(float),d+1)<5)
        S[name]=dict(d5=bull==5,fresh=fresh&(bull==5),pull=(bull>=4)&(np.abs(c-kij)<=0.5*A)&(c>=kij-0.25*A),w4=wd>=4,w5=wd==5)
    return dict(t=t,day=day,yr=yr,mo=mo,exc=exc,fwd=fwd,rsi=R,vr=vr,mup=mup,S=S)
def relative(T):
    """excess = 20d forward return minus the equal-weight average of all tickers on the same day."""
    acc={}
    for d in T:
        for dy,f in zip(d['day'],d['fwd']):
            if not np.isnan(f): a=acc.setdefault(dy,[0.,0]); a[0]+=f; a[1]+=1
    for d in T:
        mk=np.array([acc[dy][0]/acc[dy][1] if dy in acc and acc[dy][1]>=10 else np.nan for dy in d['day']])
        d['exc']=d['fwd']-mk
    return T
def evaluate(T,mask_fn,period):
    cl={}
    for d in T:
        m=mask_fn(d)&~np.isnan(d['exc'])&(d['yr']<=2022 if period=='IS' else d['yr']>=2023)
        for mo,e in zip(d['mo'][m],d['exc'][m]): cl.setdefault((d['t'],mo),[]).append(e)
    if len(cl)<30: return None
    x=np.array([np.mean(v) for v in cl.values()])
    return x.mean(),x.mean()/(x.std(ddof=1)/np.sqrt(len(x))),len(x)
def mask(name,htf,trig,filt):
    def f(d):
        s=d['S'][name]
        m={'daily=5':s['d5'],'fresh daily 5 (<=5 bars)':s['fresh'],'pullback to daily kijun':s['pull']}[trig].copy()
        if htf=='weekly ichi>=4': m&=s['w4']
        elif htf=='weekly ichi=5': m&=s['w5']
        elif htf=='monthly >10m SMA': m&=d['mup']
        with np.errstate(invalid='ignore'):
            if 'RSI' in filt: m&=(d['rsi']>=50)&(d['rsi']<=70)
            if 'vol' in filt: m&=d['vr']>1
        return m
    return f
if __name__=='__main__':
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(4) as ex: T=[d for d in ex.map(lambda u:prep(u[1]),universe()) if d]
    T=relative(T)
    print(len(T),'tickers with >=700 days',file=sys.stderr)
    res=[]
    for combo in itertools.product(PARAMS,HTFS,TRIG,FILT):
        f=mask(*combo); a=evaluate(T,f,'IS'); b=evaluate(T,f,'OOS')
        if a and b: res.append(dict(combo=combo,IS=a,OOS=b))
    json.dump(res,open(os.path.join(DATA,'optimize.json'),'w'))
    res.sort(key=lambda r:-r['IS'][1])
    print(f"{len(res)} combos. Top 15 by in-sample t-stat, with their out-of-sample result:")
    print(f"{'params':18}{'HTF':19}{'trigger':27}{'filter':16}{'IS exc20d':>10}{'t':>6}{'n':>6} | {'OOS exc20d':>10}{'t':>6}{'n':>6}")
    for r in res[:15]:
        p,h,tr,fi=r['combo'];a,b=r['IS'],r['OOS']
        print(f"{p:18}{h:19}{tr:27}{fi:16}{a[0]*100:+9.2f}%{a[1]:6.1f}{a[2]:6} | {b[0]*100:+9.2f}%{b[1]:6.1f}{b[2]:6}")
    ist=np.array([r['IS'][1] for r in res]); oos=np.array([r['OOS'][1] for r in res])
    print(f"\ncorrelation of IS t vs OOS t across all {len(res)} combos: {np.corrcoef(ist,oos)[0,1]:+.2f}")
    print(f"combos with OOS t>2: {(oos>2).sum()} (chance alone ~{0.025*len(res):.0f}); OOS t<-2: {(oos<-2).sum()}")
    for lab,key in [('params',0),('HTF',1),('trigger',2),('filter',3)]:
        print(f"\nmean OOS excess by {lab}:")
        for v in sorted({r['combo'][key] for r in res}):
            xs=[r['OOS'][0] for r in res if r['combo'][key]==v]; ys=[r['IS'][0] for r in res if r['combo'][key]==v]
            print(f"   {v:28} IS {np.mean(ys)*100:+.2f}%  OOS {np.mean(xs)*100:+.2f}%")
