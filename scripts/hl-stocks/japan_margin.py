"""Japan margin P/L ratio (信用評価損益率, TSE+NSE, weekly Friday, published the next Tuesday) as a timing signal.
Signal acted on at the close of the Wednesday after the Friday reading (no look-ahead). Forward returns of the
Nikkei 225 and Tokyo chip names vs the unconditional average of all weeks. Overlapping weeks are grouped into
episodes (a new episode starts after 8 weeks without a signal)."""
import json,os,time,urllib.request,numpy as np
from datetime import date,timedelta
from data import DATA
M=json.load(open(os.path.join(DATA,'asia','jp_margin.json')))
def yahoo_max(t):
    p=os.path.join(DATA,'asia',t.replace('^','_')+'.json')
    if os.path.exists(p) and time.time()-os.path.getmtime(p)<86400: return json.load(open(p))
    u=f'https://query1.finance.yahoo.com/v8/finance/chart/{t}?period1=978307200&period2={int(time.time())}&interval=1d'
    d=json.load(urllib.request.urlopen(urllib.request.Request(u,headers={'User-Agent':'Mozilla/5.0'}),timeout=30))['chart']['result'][0]
    q=d['indicators']['quote'][0]; out={time.strftime('%Y-%m-%d',time.gmtime(ts+9*3600)):c for ts,c in zip(d['timestamp'],q['close']) if c}
    json.dump(out,open(p,'w')); return out
TICK={'Nikkei 225':'^N225','Tokyo Electron':'8035.T','Advantest':'6857.T'}
H=4,13,26,52
for name,t in TICK.items():
    px=yahoo_max(t); days=sorted(px); idx={d:i for i,d in enumerate(days)}
    def at_or_after(d):
        for k in range(7):
            s=(d+timedelta(days=k)).isoformat()
            if s in idx: return idx[s]
    rows=[]
    for f in sorted(M):
        y,m,dd=map(int,f.split('-')); i=at_or_after(date(y,m,dd)+timedelta(days=5))
        if i is None: continue
        fw=[px[days[i+5*h]]/px[days[i]]-1 if i+5*h<len(days) else np.nan for h in H]
        dd4=min(px[days[j]] for j in range(i,min(i+5*13,len(days))))/px[days[i]]-1 if i+5<len(days) else np.nan
        rows.append((f,M[f]['ratio'],M[f]['buy_chg'],fw,dd4))
    F=np.array([r[3] for r in rows]); R=np.array([r[1] for r in rows]); B=np.array([r[2] for r in rows]); DD=np.array([r[4] for r in rows])
    print(f"\n{name} ({t}): {len(rows)} weeks {rows[0][0]}..{rows[-1][0]}")
    print(f"   {'condition':34}{'weeks':>6}{'episodes':>9}   " + '  '.join(f'{h:>2}w fwd (vs all)' for h in H) + "   worst drop in 13w")
    def ep(mask):
        ws=[i for i in range(len(rows)) if mask[i]]; e=0; last=-99
        for i in ws:
            if i-last>8: e+=1
            last=i
        return e
    for cname,mask in [('all weeks',np.ones(len(R),bool)),('ratio <= -20',R<=-20),('ratio <= -20 & longs cut',(R<=-20)&(B<0)),
                       ('ratio <= -15',R<=-15),('-15 < ratio <= -10',(R>-15)&(R<=-10)),('ratio >= -3 (crowded long)',R>=-3),('ratio >= 0',R>=0)]:
        if mask.sum()==0: continue
        cells=[]
        for k in range(len(H)):
            x=F[mask,k]; x=x[~np.isnan(x)]; base=np.nanmean(F[:,k])
            cells.append(f"{np.mean(x)*100:+6.1f}% ({(np.mean(x)-base)*100:+5.1f})" if len(x) else '      n/a      ')
        print(f"   {cname:34}{mask.sum():6}{ep(mask):9}   "+'  '.join(cells)+f"   {np.nanmean(DD[mask])*100:+6.1f}%")
    last=rows[-1]; print(f"   latest {last[0]}: ratio {last[1]}, longs {last[2]:+.0f} oku yen w/w")
