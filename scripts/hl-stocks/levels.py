"""Which moving average has each ticker historically defended?
Touch: MA rising (vs 10 bars ago), previous 5 closes above it, low comes within 0.2 ATR of it (first touch in 10 bars).
Held: within 20 bars price reaches touch close + 1.5 ATR before any close below MA - 0.75 ATR.
Fit 2016-2022 (pick each ticker's best MA, >=6 touches), check 2023-2026."""
import numpy as np, json, os, time, sys
from data import universe, load, DATA
from indicators import sma, ema, atr, resample
MAS=[('SMA20',20,'d'),('SMA50',50,'d'),('SMA100',100,'d'),('SMA200',200,'d'),('EMA21',21,'de'),('EMA50',50,'de'),('EMA200',200,'de'),
     ('W-SMA10',10,'w'),('W-SMA20',20,'w'),('W-SMA40',40,'w'),
     ('placebo SMA50 -4%',50,'f-'),('placebo SMA50 +4%',50,'f+'),('placebo SMA200 -5%',200,'g-')]
def ma_series(c,h,l,ts,p,kind):
    if kind=='d': return sma(c,p)
    if kind=='de': return ema(c,p)
    if kind=='f-': return sma(c,p)*0.96
    if kind=='f+': return sma(c,p)*1.04
    if kind=='g-': return sma(c,p)*0.95
    wh,wl,wc,wv,wi=resample(ts,c,h,l,c,np.zeros(len(c)),'%G-%V')
    m=sma(wc,p); return np.where(wi>=p-1,m[np.clip(wi,0,None)],np.nan)
def touches(c,h,l,A,m):
    ev=[];last=-99
    for i in range(205,len(c)-1):
        if np.isnan(m[i]) or np.isnan(m[i-10]) or i-last<10: continue
        if m[i]<=m[i-10] or not all(c[i-k]>m[i-k] for k in range(1,6)): continue
        if l[i]>m[i]+0.2*A[i]: continue
        last=i; tgt=c[i]+1.5*A[i]; held=None
        for j in range(i+1,min(i+21,len(c))):
            if c[j]<m[j]-0.75*A[j]: held=False;break
            if h[j]>=tgt: held=True;break
        if held is None: held=c[min(i+20,len(c)-1)]>m[i]
        ev.append((time.gmtime(ts_g[i]).tm_year,held))
    return ev
out=[];agg=[]
for coin,t in universe():
    b=load(t)
    if not b: continue
    ts=np.array([x['t'] for x in b]);ts_g=ts;h,l,c=[np.array([x[k] for x in b],float) for k in 'hlc']
    A=atr(h,l,c); row=dict(coin=coin,ticker=t,days=len(c),mas={})
    for name,p,kind in MAS:
        m=ma_series(c,h,l,ts,p,kind)
        ev=touches(c,h,l,A,m)
        IS=[x for y,x in ev if y<=2022];OOS=[x for y,x in ev if y>=2023]
        row['mas'][name]=dict(IS=(sum(IS),len(IS)),OOS=(sum(OOS),len(OOS)),all=(sum(x for _,x in ev),len(ev)),now=float(m[-1]) if not np.isnan(m[-1]) else None,dist_atr=float((c[-1]-m[-1])/A[-1]) if not np.isnan(m[-1]) else None)
    row['close']=float(c[-1])
    cand=[(v['IS'][0]/v['IS'][1],k) for k,v in row['mas'].items() if v['IS'][1]>=6 and not k.startswith('placebo')]
    if cand:
        rate,best=max(cand); row['best_IS']=best
        oo=[v['OOS'] for k,v in row['mas'].items() if v['OOS'][1]>=3 and not k.startswith('placebo')]
        bo=row['mas'][best]['OOS']
        if bo[1]>=3 and oo: agg.append((rate,bo[0]/bo[1],np.mean([a/b for a,b in oo]),bo[1]))
    out.append(row)
json.dump(out,open(os.path.join(DATA,'levels.json'),'w'),indent=1,default=int)
# overall: hold rate by MA type, all tickers pooled
print('Pooled hold rate by MA (all tickers, IS 2016-22 | OOS 2023-26):')
for name,_,_ in MAS:
    a=[r['mas'][name] for r in out]
    isw=sum(x['IS'][0] for x in a);isn=sum(x['IS'][1] for x in a);ow=sum(x['OOS'][0] for x in a);on=sum(x['OOS'][1] for x in a)
    print(f"   {name:19} IS {isw/isn*100:4.0f}% of {isn:4}   OOS {ow/on*100:4.0f}% of {on:4}")
a=np.array(agg)
print(f"\nPer-ticker persistence ({len(a)} tickers): best MA in-sample held {a[:,0].mean()*100:.0f}% -> same MA out-of-sample {a[:,1].mean()*100:.0f}% vs that ticker's average MA out-of-sample {a[:,2].mean()*100:.0f}%")
print(f"best-IS MA beat the ticker's OOS average in {(a[:,1]>a[:,2]).sum()}/{len(a)} tickers")
