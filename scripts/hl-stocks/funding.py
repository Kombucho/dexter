"""Funding carry on HL stock perps (hourly funding, paid long->short when positive).
1) How big is funding, and does its sign persist (is the carry predictable)?
2) Does crowding predict price: do high-funding names underperform next week?
3) Market-neutral carry book: each week long the lowest-funding third, short the highest third; P&L = price + funding."""
import json,os,time,urllib.request,sys
import numpy as np
from data import universe, DATA
def post(b):
    r=urllib.request.Request('https://api.hyperliquid.xyz/info',json.dumps(b).encode(),{'Content-Type':'application/json'})
    for i in range(5):
        try: return json.load(urllib.request.urlopen(r,timeout=30))
        except Exception: time.sleep(3+3*i)
    return None
def funding(coin,days=210):
    p=os.path.join(DATA,'funding',coin.replace(':','_')+'.json')
    if os.path.exists(p) and time.time()-os.path.getmtime(p)<6*3600: return json.load(open(p))
    st=int(time.time()*1000)-days*86400000; out=[]
    while True:
        d=post({'type':'fundingHistory','coin':coin,'startTime':st})
        if not d: break
        out+=d
        if len(d)<500: break
        st=d[-1]['time']+1; time.sleep(0.4)
    os.makedirs(os.path.dirname(p),exist_ok=True); json.dump(out,open(p,'w')); return out
if __name__=='__main__':
    coins=[c for c,t in universe()]
    F={}
    for c in coins:
        F[c]=funding(c); print('.',end='',flush=True,file=sys.stderr)
    print(file=sys.stderr)
    # hourly closes from weekend.py cache
    P={}
    for c in coins:
        p=os.path.join(DATA,'hl1h',c.replace(':','_')+'.json')
        if os.path.exists(p): P[c]={int(x['t']//3600000):float(x['c']) for x in json.load(open(p))}
    WEEK=7*24
    rows=[]  # per coin-week: funding sum (fraction paid by longs), next week funding, next week return
    for c,f in F.items():
        if not f or c not in P: continue
        hf={int(x['time']//3600000):float(x['fundingRate']) for x in f}
        hrs=sorted(hf); h0=hrs[0]-hrs[0]%WEEK
        wk={}
        for h,r in hf.items(): wk.setdefault((h-h0)//WEEK,[]).append(r)
        for w in sorted(wk):
            if w+1 not in wk or len(wk[w])<150 or len(wk[w+1])<150: continue
            a,b=h0+(w+1)*WEEK,h0+(w+2)*WEEK
            if a in P[c] and b in P[c]:
                rows.append(dict(c=c,w=w,f=sum(wk[w]),fn=sum(wk[w+1]),r=P[c][b]/P[c][a]-1))
    print(f"{len(F)} coins, {len(rows)} coin-weeks")
    allf=np.concatenate([[float(x['fundingRate']) for x in f] for f in F.values() if f])
    print(f"hourly funding: median {np.median(allf)*100:.5f}%  (= {np.median(allf)*24*365*100:.1f}%/yr)  share positive {np.mean(allf>0)*100:.0f}%  share at the 0.000625% baseline {np.mean(np.isclose(allf,6.25e-6))*100:.0f}%")
    ann=sorted(((np.mean([float(x['fundingRate']) for x in f])*24*365*100,c) for c,f in F.items() if f))
    print('most negative (shorts pay longs), %/yr:',', '.join(f"{c.split(':')[1]} {v:+.0f}" for v,c in ann[:6]))
    print('most positive (longs pay shorts), %/yr:',', '.join(f"{c.split(':')[1]} {v:+.0f}" for v,c in ann[-6:]))
    f=np.array([x['f'] for x in rows]);fn=np.array([x['fn'] for x in rows]);r=np.array([x['r'] for x in rows])
    print(f"\npersistence: corr(this week's funding, next week's) {np.corrcoef(f,fn)[0,1]:+.2f}")
    # cross-sectional: demean by week
    byw={}
    for x in rows: byw.setdefault(x['w'],[]).append(x)
    book=[]
    for w,xs in sorted(byw.items()):
        if len(xs)<12: continue
        xs=sorted(xs,key=lambda x:x['f']); k=len(xs)//3
        lo,hi=xs[:k],xs[-k:]
        price=np.mean([x['r'] for x in lo])-np.mean([x['r'] for x in hi])
        carry=np.mean([x['fn'] for x in hi])-np.mean([x['fn'] for x in lo])   # short hi receives, long lo receives (if negative)
        book.append((w,price,carry))
    B=np.array([(p,c) for _,p,c in book]); tot=B.sum(1)
    t=lambda x:x.mean()/x.std(ddof=1)*np.sqrt(len(x))
    print(f"\nweekly book, long lowest-funding third / short highest third ({len(B)} weeks):")
    print(f"  price leg {B[:,0].mean()*100:+.3f}%/wk (t {t(B[:,0]):+.1f})   funding leg {B[:,1].mean()*100:+.3f}%/wk (t {t(B[:,1]):+.1f})   total {tot.mean()*100:+.3f}%/wk (t {t(tot):+.1f})")
    print(f"  cost if fully rebalanced weekly ~0.2%/wk; weeks positive {np.mean(tot>0)*100:.0f}%")
