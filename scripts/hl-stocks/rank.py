import json,os
R=json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)),'..','..','data','hl-stocks','scan.json')))
def s(r):
    w,d,h=r['w'],r['d'],r['h4']
    return (w['score'] if w else 0)*2+(d['score'] if d else 0)*2+(h['score'] if h else 0)
R.sort(key=lambda r:-s(r))
for r in R:
    w,d,h=r['w'],r['d'],r['h4']
    W=f"{w['score']}/{w['pos']}" if w else 'n/a'
    D=f"{d['score']}/{d['pos']}/ext{d['ext']:+.1f}/tk{d['tk_cross_age']}/{d['chg20']*100:+.0f}%" if d else 'n/a'
    H=f"{h['score']}/{h['pos']}/ext{h['ext']:+.1f}" if h else 'n/a'
    print(f"{s(r):3} {r['coin']:15}{r['vol']/1e6:6.0f}M {r['days']:4}d  W {W:9} D {D:34} 4h {H:16} {r['wsrc']}")
