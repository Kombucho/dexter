"""Shared loader: Yahoo daily OHLCV (10y) for every HL stock perp underlying, cached in data/hl-stocks/yahoo2."""
import json,os,urllib.request,urllib.parse,time
HERE=os.path.dirname(os.path.abspath(__file__)); DATA=os.path.normpath(os.path.join(HERE,'..','..','data','hl-stocks'))
def universe():
    scan=json.load(open(os.path.join(DATA,'scan.json')))
    out=[]
    for r in scan:
        if r['wsrc'].startswith('yahoo:'):
            t=r['wsrc'].split(':')[1].replace('(fx-scaled)','')
            if not t.startswith('^'): out.append((r['coin'],t))
    return out
def load(t):
    p=os.path.join(DATA,'yahoo2',t+'.json')
    if os.path.exists(p) and time.time()-os.path.getmtime(p)<86400: return json.load(open(p))
    u=f'https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(t)}?range=10y&interval=1d'
    for i in range(3):
        try:
            d=json.load(urllib.request.urlopen(urllib.request.Request(u,headers={'User-Agent':'Mozilla/5.0'}),timeout=30))['chart']['result'][0]; break
        except Exception: time.sleep(2)
    else: return None
    q=d['indicators']['quote'][0]
    bars=[dict(t=ts,o=o,h=h,l=l,c=c,v=v or 0) for ts,o,h,l,c,v in zip(d['timestamp'],q['open'],q['high'],q['low'],q['close'],q['volume']) if None not in (o,h,l,c)]
    os.makedirs(os.path.dirname(p),exist_ok=True); json.dump(bars,open(p,'w')); return bars
