"""Weekend and overnight test: the HL perp trades while the real stock is shut.
W = perp price 30 min before the US open / real previous close - 1   (what the perp did while the stock was shut)
G = real open / real previous close - 1                              (what the stock actually gapped)
T = perp at the US close / perp 30 min before open - 1               (what happens if you trade the perp from there)
Questions: does W predict G (perp is a good forecaster)? does W predict T (overshoot -> fade, undershoot -> follow)?"""
import json,os,time,urllib.request,datetime as dt,sys
import numpy as np
from zoneinfo import ZoneInfo
from concurrent.futures import ThreadPoolExecutor
from data import universe, load, DATA
ET=ZoneInfo('America/New_York')
def post(b):
    r=urllib.request.Request('https://api.hyperliquid.xyz/info',json.dumps(b).encode(),{'Content-Type':'application/json'})
    for i in range(4):
        try: return json.load(urllib.request.urlopen(r,timeout=30))
        except Exception: time.sleep(2+2*i)
    return []
def hourly(coin):
    p=os.path.join(DATA,'hl1h',coin.replace(':','_')+'.json')
    if os.path.exists(p) and time.time()-os.path.getmtime(p)<6*3600: return json.load(open(p))
    now=int(time.time()*1000); d=post({'type':'candleSnapshot','req':{'coin':coin,'interval':'1h','startTime':now-400*86400000,'endTime':now}})
    os.makedirs(os.path.dirname(p),exist_ok=True); json.dump(d,open(p,'w')); return d
def events(coin,t):
    if t.startswith('^') or '.' in t: return []      # US listings only: clean open/close times
    H=hourly(coin); Y=load(t)
    if not H or not Y: return []
    # perp close of the hourly candle that ENDS at a given ET wall time
    byend={}
    for x in H:
        e=dt.datetime.fromtimestamp(x['T']/1000+0.001,ET).replace(second=0,microsecond=0)
        byend[e.strftime('%Y-%m-%d %H:%M')]=float(x['c'])
    first=dt.datetime.fromtimestamp(H[0]['t']/1000,ET).date()
    days=[(dt.datetime.fromtimestamp(b['t'],ET).date(),b) for b in Y]
    out=[]
    for (d0,b0),(d1,b1) in zip(days,days[1:]):
        if d0<first: continue
        pre=byend.get(f'{d1} 09:00'); pc=byend.get(f'{d1} 16:00'); pf=byend.get(f'{d0} 16:00')
        if not (pre and pc and pf): continue
        gapdays=(d1-d0).days
        out.append(dict(coin=coin,d=str(d1),kind='weekend' if gapdays>=3 else 'overnight',
            W=pre/b0['c']-1,G=b1['o']/b0['c']-1,T=pc/pre-1,basis_fri=pf/b0['c']-1,miss=pre/b1['o']-1))
    return out
if __name__=='__main__':
    with ThreadPoolExecutor(4) as ex: E=[e for es in ex.map(lambda u:events(*u),universe()) for e in es]
    json.dump(E,open(os.path.join(DATA,'weekend.json'),'w'))
    print(len({e['coin'] for e in E}),'tickers',len(E),'events',file=sys.stderr)
    for kind in ['weekend','overnight']:
        X=[e for e in E if e['kind']==kind]
        W=np.array([e['W'] for e in X]);G=np.array([e['G'] for e in X]);T=np.array([e['T'] for e in X])
        # demean T by the same day's average across tickers (strip the market move)
        byd={}
        for e in X: byd.setdefault(e['d'],[]).append(e['T'])
        Tx=np.array([e['T']-np.mean(byd[e['d']]) for e in X])
        Wx=np.array([e['W']-np.mean([f['W'] for f in X if f['d']==e['d']]) for e in X])
        def ols(x,y):
            b=np.polyfit(x,y,1)[0]; r=y-b*x-np.mean(y-b*x); se=np.sqrt((r**2).sum()/(len(x)-2)/((x-x.mean())**2).sum()); return b,b/se
        bG,tG=ols(W,G); bT,tT=ols(W,T); bX,tX=ols(Wx,Tx)
        print(f"\n{kind.upper()}: {len(X)} events, {len(byd)} days")
        print(f"  median |perp move while shut| {np.median(np.abs(W))*100:.2f}%   median |real gap| {np.median(np.abs(G))*100:.2f}%   corr(W,G) {np.corrcoef(W,G)[0,1]:+.2f}")
        print(f"  G on W slope {bG:+.2f} (t {tG:+.1f})   1 = perp prices the gap exactly")
        print(f"  T on W slope {bT:+.3f} (t {tT:+.1f})   <0 = perp overshoots, fade it; >0 = follow")
        print(f"  same, market-neutral (vs day avg) slope {bX:+.3f} (t {tX:+.1f})")
        for th in [0.005,0.01,0.02]:
            m=np.abs(Wx)>th
            if m.sum()<20: continue
            pnl=-np.sign(Wx[m])*Tx[m]
            print(f"  fade market-neutral |W|>{th*100:.1f}%: n={m.sum():4}  avg {pnl.mean()*100:+.3f}%  t {pnl.mean()/pnl.std(ddof=1)*np.sqrt(m.sum()):+.1f}  win {np.mean(pnl>0)*100:.0f}%  (cost ~0.10% round trip)")
