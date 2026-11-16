import json,os,sys
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
from funding import post
R=json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)),'..','..','data','hl-stocks','scan.json')))
# live funding (%/yr, + = longs pay) for every listing of the same stock; a long goes on the cheapest venue
V={}
for dx in ['xyz','io','para']:
    m=post({'type':'metaAndAssetCtxs','dex':dx})
    if not m: continue
    for u,x in zip(m[0]['universe'],m[1]):
        if u.get('isDelisted') or float(x['dayNtlVlm'])<1e6: continue
        V.setdefault(u['name'].split(':')[1],[]).append((u['name'],float(x['funding'])*876000,float(x['markPx'])))
def fund(coin,mark):
    v=V.get(coin.split(':')[1],[]); me=next((r for r in v if r[0]==coin),None)
    own=me[1] if me else None
    v=[r for r in v if me and abs(r[2]/me[2]-1)<0.02]  # same contract only
    lo=min(v,key=lambda r:r[1]) if v else None
    alt=f" long@{lo[0].split(':')[0]}{lo[1]:+.0f}" if lo and lo[0]!=coin and own is not None and own-lo[1]>3 else ''
    return own,alt
def s(r):
    w,d,h=r['w'],r['d'],r['h4']
    return (w['score'] if w else 0)*2+(d['score'] if d else 0)*2+(h['score'] if h else 0)
R.sort(key=lambda r:-s(r))
for r in R:
    w,d,h=r['w'],r['d'],r['h4']
    W=f"{w['score']}/{w['pos']}" if w else 'n/a'
    D=f"{d['score']}/{d['pos']}/ext{d['ext']:+.1f}/tk{d['tk_cross_age']}/{d['chg20']*100:+.0f}%" if d else 'n/a'
    H=f"{h['score']}/{h['pos']}/ext{h['ext']:+.1f}" if h else 'n/a'
    f,alt=fund(r['coin'],r['mark'])
    F=(f'FUNDING EXTREME {f:+.0f}%/yr' if abs(f)>100 else '') if f is not None else ''  # funding ignored below +-100%/yr (16 Nov: $500 account, short holds)
    print(f"{s(r):3} {r['coin']:15}{r['vol']/1e6:6.0f}M {r['days']:4}d  W {W:9} D {D:34} 4h {H:16} {r['wsrc']:6} {F}")
