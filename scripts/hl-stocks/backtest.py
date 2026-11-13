"""Backtest the W+D Ichimoku score on the real underlyings (Yahoo daily, ~10y).
No look-ahead: day t's weekly score uses only weeks fully closed before t; entries at t+1 open."""
import json,os,sys,urllib.request,urllib.parse,time,statistics as st
from concurrent.futures import ThreadPoolExecutor
HERE=os.path.dirname(os.path.abspath(__file__)); DATA=os.path.join(HERE,'..','..','data','hl-stocks')
scan=json.load(open(os.path.join(DATA,'scan.json')))
tick=[r['wsrc'].split(':')[1] for r in scan if r['wsrc'].startswith('yahoo:') and 'fx' not in r['wsrc']]
def yahoo(t):
    p=os.path.join(DATA,'yahoo',t.replace('^','_')+'.json')
    if os.path.exists(p): return json.load(open(p))
    u=f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(t)}?range=10y&interval=1d'
    try: d=json.load(urllib.request.urlopen(urllib.request.Request(u,headers={'User-Agent':'Mozilla/5.0'}),timeout=30))['chart']['result'][0]
    except Exception: return None
    q=d['indicators']['quote'][0]
    bars=[(ts,o,h,l,c) for ts,o,h,l,c in zip(d['timestamp'],q['open'],q['high'],q['low'],q['close']) if None not in (o,h,l,c)]
    os.makedirs(os.path.dirname(p),exist_ok=True); json.dump(bars,open(p,'w')); return bars
def score_series(H,L,C,t=9,k=26,s=52):
    n=len(C); out=[None]*n
    mid=lambda i,p:(max(H[i-p+1:i+1])+min(L[i-p+1:i+1]))/2
    for i in range(s+k,n):
        ten,kij=mid(i,t),mid(i,k); j=i-k+1
        top=max((mid(j,t)+mid(j,k))/2,mid(j,s)); 
        out[i]=(sum([C[i]>top,ten>kij,(ten+kij)/2>mid(i,s),C[i]>C[i-k+1],C[i]>kij]),kij)
    return out
def run(t):
    b=yahoo(t)
    if not b or len(b)<600: return []
    T=[x[0] for x in b];O=[x[1] for x in b];H=[x[2] for x in b];L=[x[3] for x in b];C=[x[4] for x in b]
    D=score_series(H,L,C)
    # weekly bars keyed by ISO week; weekly score at day i = last week that ended before i's week
    wk={};order=[]
    for i,ts in enumerate(T):
        w=time.strftime('%G-%V',time.gmtime(ts))
        if w not in wk: wk[w]=[H[i],L[i],C[i]];order.append(w)
        else: wk[w]=[max(wk[w][0],H[i]),min(wk[w][1],L[i]),C[i]]
    W=score_series([wk[w][0] for w in order],[wk[w][1] for w in order],[wk[w][2] for w in order])
    widx={w:n for n,w in enumerate(order)}
    tr=[max(H[i]-L[i],abs(H[i]-C[i-1]),abs(L[i]-C[i-1])) if i else H[i]-L[i] for i in range(len(C))]
    rows=[]
    for i in range(30,len(C)-21):
        wi=widx[time.strftime('%G-%V',time.gmtime(T[i]))]-1
        if D[i] is None or wi<0 or W[wi] is None: continue
        atr=sum(tr[i-13:i+1])/14; ext=(C[i]-D[i][1])/atr
        e=O[i+1]
        # trade sim: stop 1.5 ATR under entry, targets 1R/2R (half each), time stop 10 days
        stop=e-1.5*atr;R=1.5*atr;pnl=None;half=0
        for j in range(i+1,min(i+11,len(C))):
            if L[j]<=stop: pnl=(half*1+(1-half)*-1) if half else -1; break
            if not half and H[j]>=e+R: half=0.5
            if half and H[j]>=e+2*R: pnl=0.5*1+0.5*2; break
        if pnl is None: pnl=half*1+(1-half)*(C[min(i+10,len(C)-1)]-e)/R
        rows.append(dict(t=t,y=time.gmtime(T[i]).tm_year,w=W[wi][0],d=D[i][0],ext=ext,r5=C[i+5]/e-1,r20=C[i+20]/e-1,R=pnl-0.0015*e/R))
    return rows
with ThreadPoolExecutor(6) as ex: allr=[r for rs in ex.map(run,tick) for r in rs]
print(f'{len(tick)} tickers, {len(allr):,} stock-days',file=sys.stderr)
json.dump(allr,open(os.path.join(DATA,'bt_rows.json'),'w'))
