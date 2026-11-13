import json,urllib.request,time,sys,os
OUT=os.path.join(os.path.dirname(os.path.abspath(__file__)),'..','..','data','hl-stocks','scan.json')
from concurrent.futures import ThreadPoolExecutor
NOT_STOCK={'CL','BRENTOIL','GOLD','SILVER','NATGAS','EUR','JPY','COPPER','PLATINUM','PALLADIUM','GBP','HO','JP225','KR200','NIFTY','PURRDAT','10Y','2Y','30Y','TOTAL2','BTCD','OTHERS','ANSEM','DRV','TREAD','BVIV','TLT'}
YMAP={'XYZ100':'^NDX','SP500':'^GSPC','SKHX':'000660.KS','SMSN':'005930.KS','KIOXIA':'285A.T','SOFTBANK':'9984.T','EWY':'EWY'}
def post(b):
    r=urllib.request.Request('https://api.hyperliquid.xyz/info',json.dumps(b).encode(),{'Content-Type':'application/json'})
    for i in range(4):
        try: return json.load(urllib.request.urlopen(r,timeout=30))
        except Exception as e: time.sleep(2+i*2)
    return []
def yahoo(t,iv='1wk',rng='5y'):
    try:
        u=f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(t)}?range={rng}&interval={iv}'
        d=json.load(urllib.request.urlopen(urllib.request.Request(u,headers={'User-Agent':'Mozilla/5.0'}),timeout=20))['chart']['result'][0]
        q=d['indicators']['quote'][0]
        bars=[(h,l,c) for h,l,c in zip(q['high'],q['low'],q['close']) if None not in (h,l,c)]
        return bars,d['meta'].get('currency')
    except Exception: return None,None
import urllib.parse
def ichi(bars,t=9,k=26,s=52):
    # bars: list of (h,l,c) oldest->newest; returns dict for last bar
    n=len(bars)
    if n<s+k: return None
    H=[b[0] for b in bars];L=[b[1] for b in bars];C=[b[2] for b in bars]
    mid=lambda i,p:(max(H[i-p+1:i+1])+min(L[i-p+1:i+1]))/2
    i=n-1
    ten,kij=mid(i,t),mid(i,k)
    # cloud at current bar = spans computed k bars ago
    j=i-k+1
    sa=(mid(j,t)+mid(j,k))/2; sb=mid(j,s)
    fa=(ten+kij)/2; fb=mid(i,s)  # future cloud
    chik=C[i]>max(H[i-k+1]) if False else C[i]>C[i-k+1]
    # ATR14
    tr=[max(H[x]-L[x],abs(H[x]-C[x-1]),abs(L[x]-C[x-1])) for x in range(n-14,n)]
    atr=sum(tr)/14
    c=C[i];top,bot=max(sa,sb),min(sa,sb)
    pos='above' if c>top else 'below' if c<bot else 'in'
    score=sum([c>top,ten>kij,fa>fb,chik,c>kij])
    bear=sum([c<bot,ten<kij,fa<fb,C[i]<C[i-k+1],c<kij])
    return dict(close=c,pos=pos,score=score,bear=bear,ten=ten,kij=kij,top=top,bot=bot,fa=fa,fb=fb,atr=atr,ext=(c-kij)/atr,chg20=c/C[i-20]-1,tk_cross_age=next((a for a in range(1,40) if (mid(i-a,t)>mid(i-a,k))!=(ten>kij)),40))
def resample_week(daily_raw):
    w={}
    for b in daily_raw:
        wk=time.strftime('%G-%V',time.gmtime(b['t']/1000))
        h,l,c=float(b['h']),float(b['l']),float(b['c'])
        if wk in w: w[wk]=(max(w[wk][0],h),min(w[wk][1],l),c)
        else: w[wk]=(h,l,c)
    return [w[k] for k in sorted(w)]
now=int(time.time()*1000)
def scan(row):
    coin,vol,oi,mark=row
    sym=coin.split(':')[1]
    d=post({'type':'candleSnapshot','req':{'coin':coin,'interval':'1d','startTime':now-400*86400*1000,'endTime':now}})
    h4=post({'type':'candleSnapshot','req':{'coin':coin,'interval':'4h','startTime':now-60*86400*1000,'endTime':now}})
    hb=lambda a:[(float(x['h']),float(x['l']),float(x['c'])) for x in a]
    out=dict(coin=coin,vol=vol,oi=oi,mark=mark,days=len(d))
    out['d']=ichi(hb(d)); out['h4']=ichi(hb(h4))
    # weekly: Yahoo underlying if price matches, else HL resample
    yt=YMAP.get(sym,sym); wsrc='hl'
    yb,cur=yahoo(yt)
    wk=None
    if yb and cur=='USD' and abs(yb[-1][2]/mark-1)<0.08: wk=yb; wsrc='yahoo:'+yt
    elif yb and cur!='USD' and len(yb)>80: wk=[(h/yb[-1][2]*mark,l/yb[-1][2]*mark,c/yb[-1][2]*mark) for h,l,c in yb]; wsrc='yahoo:'+yt+'(fx-scaled)'
    else: wk=resample_week(d)
    out['w']=ichi(wk); out['wsrc']=wsrc; out['wbars']=len(wk)
    return out
rows=[]
for dex in ['xyz','para']:
    m,c=post({'type':'metaAndAssetCtxs','dex':dex})
    for u,x in zip(m['universe'],c):
        sym=u['name'].split(':')[1]
        v=float(x.get('dayNtlVlm') or 0)
        if u.get('isDelisted') or sym in NOT_STOCK or v<1e6: continue
        rows.append((u['name'],v,float(x['openInterest'])*float(x['markPx']),float(x['markPx'])))
print(len(rows),'tradeable stock/ETF/index markets',file=sys.stderr)
with ThreadPoolExecutor(4) as ex: res=list(ex.map(scan,rows))
os.makedirs(os.path.dirname(OUT),exist_ok=True)
json.dump(res,open(OUT,'w'),indent=1)
print('wrote',os.path.normpath(OUT),file=sys.stderr)
