"""Cross-sectional test: each day rank the universe by a signal, compare next-20d return of top vs bottom third.
Signals with published evidence in stocks: 12-1 month momentum, distance to 52w high, 1-week reversal."""
import json,os,glob,statistics as st,time
D=os.path.join(os.path.dirname(os.path.abspath(__file__)),'..','..','data','hl-stocks','yahoo')
px={}
for p in glob.glob(D+'/*.json'):
    t=os.path.basename(p)[:-5]
    if t.startswith('_'): continue  # skip indices
    b=json.load(open(p)); px[t]={time.strftime('%Y-%m-%d',time.gmtime(x[0])):(x[2],x[4]) for x in b}
days=sorted({d for v in px.values() for d in v})
idx={t:sorted(v) for t,v in px.items()}
pos={t:{d:i for i,d in enumerate(idx[t])} for t in px}
def sig(t,i,name):
    ds=idx[t];c=lambda k:px[t][ds[k]][1]
    if name=='mom12_1': return c(i-21)/c(i-252)-1 if i>=252 else None
    if name=='near_52w_high': return c(i)/max(px[t][ds[k]][0] for k in range(i-251,i+1)) if i>=252 else None
    if name=='rev_1w': return -(c(i)/c(i-5)-1) if i>=5 else None
    if name=='mom3m': return c(i)/c(i-63)-1 if i>=63 else None
for name in ['mom12_1','near_52w_high','mom3m','rev_1w']:
    spread=[];years={}
    for d in days[260:-21:5]:  # every 5th day to cut overlap
        rows=[]
        for t in px:
            i=pos[t].get(d)
            if i is None or i+21>=len(idx[t]): continue
            s=sig(t,i,name)
            if s is None: continue
            rows.append((s,px[t][idx[t][i+20]][1]/px[t][idx[t][i]][1]-1))
        if len(rows)<15: continue
        rows.sort();k=len(rows)//3
        sp=st.mean(r for _,r in rows[-k:])-st.mean(r for _,r in rows[:k])
        spread.append(sp);years.setdefault(d[:4],[]).append(sp)
    m=st.mean(spread);se=st.stdev(spread)/len(spread)**0.5*2  # x2: 20d windows overlap 4x at 5d step
    print(f"{name:14} top-minus-bottom third, next 20d: {m*100:+.2f}% (±{2*se*100:.2f} ~95%)  n={len(spread)}  years +: {sum(st.mean(v)>0 for v in years.values())}/{len(years)}  "+' '.join(f"{y[2:]}:{st.mean(v)*100:+.1f}" for y,v in sorted(years.items())))
