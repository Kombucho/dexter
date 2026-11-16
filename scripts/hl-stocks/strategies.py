"""Backtest the X rule cards (x-stock-strategies-2026-11-13.md) on 10y Yahoo daily of the HL stock universe.
Rules are taken as written (no fitting), so the whole history is out of sample for us. Every trade enters on the
NEXT bar after the signal (or at a stop level hit intraday), pays 0.1% round-trip fees and funding (longs pay
5.5%/yr baseline per calendar day, shorts receive it). Excess = trade return minus the equal-weight universe over
the same days (for shorts: minus the negative). t-stat clusters trades by entry month."""
import numpy as np, time, sys
from data import universe, load
from indicators import *
SKIP={'SOXL','KORU','SNXX','STRC'}  # leveraged ETFs and a preferred
FEE=0.001; FUND=0.055
def prep(t,b=None,minlen=300):
    b=b if b is not None else load(t)
    if not b or len(b)<minlen: return None
    ts=np.array([x['t'] for x in b]); o,h,l,c,v=[np.array([x[k] for x in b],float) for k in 'ohlcv']
    D=dict(t=t,ts=ts,o=o,h=h,l=l,c=c,v=v,day=np.array([time.strftime('%Y-%m-%d',time.gmtime(x)) for x in ts]))
    D.update(e9=ema(c,9),e21=ema(c,21),e50=ema(c,50),s5=sma(c,5),s10=sma(c,10),s20=sma(c,20),s50=sma(c,50),
             s150=sma(c,150),s200=sma(c,200),A=atr(h,l,c),r2=rsi(c,2),hi252=rmax(h,252),lo252=rmin(l,252),
             hi10=shift(rmax(h,10),1),r63=c/shift(c,63)-1,r126=c/shift(c,126)-1,v50=sma(v,50))
    return D
T=[d for d in (prep(t) for c,t in universe() if t not in SKIP) if d]
# equal-weight market: date -> mean daily close return; cumulative level per date
acc={}
for d in T:
    r=d['c'][1:]/d['c'][:-1]-1
    for dy,x in zip(d['day'][1:],r): acc.setdefault(dy,[]).append(x)
days=sorted(acc); lvl={}; L=1.
for dy in days:
    if len(acc[dy])>=8: L*=1+np.mean(acc[dy])
    lvl[dy]=L
# cross-sectional percentile ranks of 6m and 3m returns per date (stock RS)
def xrank(key):
    by={}
    for d in T:
        for dy,x in zip(d['day'],d[key]):
            if not np.isnan(x): by.setdefault(dy,[]).append(x)
    for d in T:
        d[key+'rk']=np.array([np.mean(np.array(by[dy])<=x)*100 if not np.isnan(x) and len(by[dy])>=10 else np.nan for dy,x in zip(d['day'],d[key])])
xrank('r126'); xrank('r63')
# Kell regime: SMH 20d return > QQQ > SPY
def r20(t):
    b=load(t); return {time.strftime('%Y-%m-%d',time.gmtime(x['t'])):x['c'] for x in b}
K={t:r20(t) for t in ('SMH','QQQ','SPY')}
kd=sorted(set(K['SMH'])&set(K['QQQ'])&set(K['SPY'])); KELL={}
for i in range(20,len(kd)):
    g=lambda t:K[t][kd[i]]/K[t][kd[i-20]]-1
    KELL[kd[i]]=g('SMH')>g('QQQ')>g('SPY')
def trade(d,i,side,entry,j,exitpx,atclose=False):
    """entry bar i at price entry, exit bar j at exitpx."""
    raw=side*(exitpx/entry-1); cal=(d['ts'][j]-d['ts'][i])/86400+1
    pnl=raw-FEE-side*FUND*cal/365
    a,b=d['day'][i if atclose else i-1],d['day'][j]
    mk=lvl.get(b,np.nan)/lvl.get(a,np.nan)-1 if a in lvl and b in lvl else np.nan
    return dict(t=d['t'],mo=d['day'][i][:7],yr=int(d['day'][i][:4]),pnl=pnl,exc=pnl-side*mk+FEE*0,hold=j-i+1,day=d['day'][i])
def run(d,sig,side,stop_fn,exit_fn,maxhold=60,entry_fn=None,tp=None):
    """sig[i] true -> enter at bar i+1 open (or entry_fn). stop_fn(i)->stop price; exit_fn(j,entry,peak)->True exits at close j."""
    out=[]; n=len(d['c']); i=0
    while i<n-2:
        if not sig[i]: i+=1; continue
        k=i+1
        if entry_fn:
            e=entry_fn(i,k)
            if e is None: i+=1; continue
        else: e=d['o'][k]
        st=stop_fn(i,e) if stop_fn else None
        if st is not None and side*(e-st)<=0: i+=1; continue
        j=k; px=None; peak=e
        while j<n:
            if j>k or entry_fn is None:
                if st is not None and side==1 and d['l'][j]<=st: px=min(d['o'][j],st) if j>k else st; break
                if st is not None and side==-1 and d['h'][j]>=st: px=max(d['o'][j],st) if j>k else st; break
            if tp and side*(d['h' if side==1 else 'l'][j]/e-1)>=tp: px=e*(1+side*tp); break
            peak=max(peak,d['h'][j]) if side==1 else min(peak,d['l'][j])
            if exit_fn(j,e,peak) or j-k+1>=maxhold: px=d['c'][j]; break
            j+=1
        if px is None: break
        out.append(trade(d,k,side,e,min(j,n-1),px)); i=j+1
    return out
def nz(x): return np.nan_to_num(x,nan=0).astype(bool) if x.dtype!=bool else x
S={}
with np.errstate(invalid='ignore',divide='ignore'):
  for d in T:
    o,h,l,c,v=d['o'],d['h'],d['l'],d['c'],d['v']; e9,e21,e50=d['e9'],d['e21'],d['e50']; n=len(c)
    lead=(e9>e21)&(e21>e50)
    since_hi=np.array([19-np.argmax(h[i-19:i+1]) if i>=19 else -1 for i in range(n)])
    strong=d['r63']>=0.15
    # 1 Luk pullback long: lead, prior strength, 3-7 days off the 20d high, low tags EMA9/21, close holds EMA21
    s1=lead&strong&(since_hi>=3)&(since_hi<=7)&(l<=e9)&(c>e21)&(e21>shift(e21,5))
    S.setdefault('1 Luk EMA pullback long',[]).extend(run(d,s1,1,lambda i,e:l[i] if (e-l[i])/e<=0.5*d['A'][i]/c[i]+0.02 else None,lambda j,e,p:c[j]<e21[j]))
    S.setdefault('1 Luk EMA pullback long + Kell',[]).extend(run(d,s1&np.array([KELL.get(x,False) for x in d['day']]),1,lambda i,e:l[i] if (e-l[i])/e<=0.5*d['A'][i]/c[i]+0.02 else None,lambda j,e,p:c[j]<e21[j]))
    # 1b Luk weak-bounce short: was lead 10-25 bars ago, broke EMA21 recently, 2-4 day bounce into falling EMA9/21 that fails
    waslead=np.zeros(n,bool)
    for k in range(10,26): waslead|=nz(shift(lead.astype(float),k))
    s1b=waslead&(e9<e21)&(e21<shift(e21,3))&(h>=e9)&(c<e21)&(c<o)&(d['r63']>0)
    S.setdefault('1b Luk weak-bounce short',[]).extend(run(d,s1b,-1,lambda i,e:max(h[max(0,i-3):i+1]),lambda j,e,p:c[j]>e9[j]))
    # 2 Connors RSI(2): buy the close, exit close > SMA5; short mirror
    s2=(c>d['s200'])&(d['r2']<10)
    out=[]; i=200
    while i<n-1:
        if s2[i]:
            j=i+1
            while j<n-1 and not c[j]>d['s5'][j] and j-i<15: j+=1
            out.append(trade(d,i,1,c[i],j,c[j],True)); i=j+1
        else: i+=1
    S.setdefault('2 RSI(2) long',[]).extend(out)
    s2s=(c<d['s200'])&(d['r2']>90); out=[]; i=200
    while i<n-1:
        if s2s[i]:
            j=i+1
            while j<n-1 and not c[j]<d['s5'][j] and j-i<15: j+=1
            out.append(trade(d,i,-1,c[i],j,c[j],True)); i=j+1
        else: i+=1
    S.setdefault('2b RSI(2) short',[]).extend(out)
    # 3 52w-high breakout + TAT filters (stock RS>=80, trend template, <8% above SMA20); TP +20%, no stop, 60d max
    tmpl=(c>d['s150'])&(c>d['s200'])&(d['s150']>d['s200'])&(d['s200']>shift(d['s200'],22))&(d['s50']>d['s150'])&(c>d['s50'])&(c>=1.3*d['lo252'])&(c>=0.75*d['hi252'])
    newhi=(h>=d['hi252'])&(shift(d['hi252'],1)<h)
    s3=newhi&tmpl&(d['r126rk']>=80)&(c<1.08*d['s20'])
    S.setdefault('3 52w-high breakout (TAT) TP20',[]).extend(run(d,s3,1,None,lambda j,e,p:False,maxhold=60,tp=0.20))
    S.setdefault('3 52w-high breakout, 8% stop',[]).extend(run(d,s3,1,lambda i,e:e*0.92,lambda j,e,p:False,maxhold=60,tp=0.20))
    # 4 Qullamaggie: top-20% 3m mover, +30% in 3m, 10-day tight range (<15%) above rising SMA20; buy the break of the 10d high, stop low of day, exit close<SMA10
    rng=(rmax(h,10)-rmin(l,10))/c
    s4=(d['r63rk']>=80)&(d['r63']>=0.30)&(rng<0.15)&(c>d['s20'])&(d['s20']>shift(d['s20'],5))
    def qentry(i,k):
        lv=d['hi10'][k]
        if np.isnan(lv) or h[k]<lv: return None
        return max(o[k],lv)
    S.setdefault('4 Qullamaggie breakout',[]).extend(run(d,s4,1,lambda i,e:l[i+1],lambda j,e,p:c[j]<d['s10'][j],entry_fn=qentry))
    # 5 Minervini template + 20d-high breakout on volume, 7% stop, exit close<SMA50
    s5=tmpl&(d['r126rk']>=70)&(c>shift(rmax(c,20),1))&(v>1.4*d['v50'])
    S.setdefault('5 Minervini template breakout',[]).extend(run(d,s5,1,lambda i,e:e*0.93,lambda j,e,p:c[j]<d['s50'][j],maxhold=120))
    # 7 Stockbee 4% burst: +4% on rising volume after a quiet day, hold 5 days
    s7=(c/shift(c,1)>=1.04)&(v>shift(v,1))&(shift(c,1)/shift(c,2)<1.02)&(v>=d['v50'])
    S.setdefault('7 Stockbee 4% burst, 5d',[]).extend(run(d,s7,1,None,lambda j,e,p:False,maxhold=5))
    # 9 Weinstein stage 2 (weekly): close > 30w SMA rising, breaks 10-week high on >=2x volume, RS vs universe 6m >= 50; exit weekly close < 30w SMA
    wh,wl,wc,wv,wi=resample(d['ts'],o,h,l,c,v,'%G-%V'); w30=sma(wc,30); w10h=shift(rmax(wh,10),1); wv10=shift(sma(wv,10),1)
    wsig=(wc>w30)&(w30>shift(w30,4))&(wc>w10h)&(wv>=2*wv10)
    wex=wc<w30
    m=lambda a:np.array([bool(a[x]) if x>=0 else False for x in wi])
    first=np.r_[True,wi[1:]!=wi[:-1]]  # first day of a new week: last completed week just changed
    s9=m(np.nan_to_num(wsig).astype(bool))&first&(d['r126rk']>=50)
    S.setdefault('9 Weinstein stage 2',[]).extend(run(d,s9,1,None,lambda j,e,p,X=m(np.nan_to_num(wex).astype(bool))&first:X[j],maxhold=250))
    # Short side (mirrors, not X cards). Survivor universe: today's listings went up, so these are biased AGAINST shorts.
    # 10 downtrend EMA retest short (the ORCL call): EMAs stacked down, EMA21 falling, bounce tags EMA9 and closes red under EMA21
    down=(e9<e21)&(e21<e50)
    s10=down&(e21<shift(e21,5))&(h>=e9)&(c<e21)&(c<o)&(c<d['s50'])
    S.setdefault('10 Downtrend EMA retest short',[]).extend(run(d,s10,-1,lambda i,e:max(h[max(0,i-3):i+1]),lambda j,e,p:c[j]>e21[j],maxhold=30))
    # 11 52w-low breakdown short: inverse trend template, weak 6m RS, not >8% under SMA20; TP -20%, stop +8%, 60d max
    tdn=(c<d['s150'])&(c<d['s200'])&(d['s150']<d['s200'])&(d['s200']<shift(d['s200'],22))&(d['s50']<d['s150'])&(c<d['s50'])&(c<=0.75*d['hi252'])
    newlo=(l<=d['lo252'])&(shift(d['lo252'],1)>l)
    s11=newlo&tdn&(d['r126rk']<=20)&(c>0.92*d['s20'])
    S.setdefault('11 52w-low breakdown short',[]).extend(run(d,s11,-1,lambda i,e:e*1.08,lambda j,e,p:False,maxhold=60,tp=0.20))
    # 12 Weinstein stage 4 (weekly): close < falling 30w SMA, breaks the 10-week low on >=1.5x volume; exit weekly close > 30w SMA
    w10l=shift(rmin(wl,10),1)
    wsig4=(wc<w30)&(w30<shift(w30,4))&(wc<w10l)&(wv>=1.5*wv10)
    s12=m(np.nan_to_num(wsig4).astype(bool))&first&(d['r126rk']<=50)
    S.setdefault('12 Weinstein stage 4 short',[]).extend(run(d,s12,-1,None,lambda j,e,p,X=m(np.nan_to_num(wc>w30).astype(bool))&first:X[j],maxhold=250))
def report(name,R,stats=None):
    if len(R)<20: print(f"{name:34} n={len(R)} too few"); return
    cl={}
    for r in R:
        if not np.isnan(r['exc']): cl.setdefault(r['mo'],[]).append(r['exc'])
    x=np.array([np.mean(v) for v in cl.values()]); tt=x.mean()/(x.std(ddof=1)/np.sqrt(len(x)))
    P=np.array([r['pnl'] for r in R]); E=np.array([r['exc'] for r in R]); yr=np.array([r['yr'] for r in R])
    def half(m):
        e=E[m]; e=e[~np.isnan(e)]; return f"{e.mean()*100:+5.2f}%" if len(e)>=10 else '  n/a '
    years=(max(r['day'] for r in R)>'') and 10
    Es=np.sort(E[~np.isnan(E)]); k=max(1,len(Es)//20); trim=Es[k:-k].mean()
    tk={}
    for r in R: tk[r['t']]=tk.get(r['t'],0)+r['exc'] if not np.isnan(r['exc']) else tk.get(r['t'],0)
    top=max(tk,key=tk.get); share=tk[top]/np.nansum(E) if np.nansum(E)>0 else float('nan')
    if stats is not None: stats[name]=dict(n=len(R),win=float(np.mean(P>0)),pnl=float(P.mean()),median=float(np.median(P)),exc=float(np.nanmean(E)),t=float(tt),hold=float(np.mean([r['hold'] for r in R])))
    print(f"{name:34}{len(R):5}{len(R)/years:6.0f}/yr  win {np.mean(P>0)*100:3.0f}%  pnl {P.mean()*100:+5.2f}%  excess {np.nanmean(E)*100:+5.2f}% (t {tt:+4.1f})  16-22 {half(yr<=2022)}  23-26 {half(yr>=2023)}  hold {np.mean([r['hold'] for r in R]):4.1f}d  median {np.median(Es)*100:+5.2f}%  trimmed {trim*100:+5.2f}%  top {top} {share*100:.0f}%")
if __name__=='__main__':
  import json,os
  from data import DATA
  ST={}
  print(f"{len(T)} tickers, market = equal-weight universe. Per trade, after 0.1% fees and 5.5%/yr funding.")
  print(f"{'strategy':34}{'n':>5}{'':10}")
  for k in sorted(S): report(k,S[k],ST)
  json.dump(ST,open(os.path.join(DATA,'strategies.json'),'w'),indent=1)
