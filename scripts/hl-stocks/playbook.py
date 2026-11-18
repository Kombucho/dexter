"""Playbook matcher: which of the X setups does each stock's price action fit TODAY, and what's the trade.
LIVE  = the setup's trigger fired on the last daily bar: enter per the rule.
ARMED = everything is in place except the trigger: the entry is a resting order at the level shown.
Levels are in HL perp prices (Korean/Japanese names are fx-scaled from the local listing). History columns come
from strategies.py (10y, 45 tickers): none of these beat holding the universe, so they say how a setup behaves
(win rate, typical loser, hold), not that it wins. Use them to choose entries and exits, not to pick stocks."""
import json,os,sys,time
import numpy as np
from strategies import T,KELL,prep
from indicators import resample,sma,shift,rmax,rmin
from data import universe,DATA
from funding import post
import ta
ST=json.load(open(os.path.join(DATA,'strategies.json')))
coin={t:c for c,t in universe()}
V={}
m=post({'type':'metaAndAssetCtxs','dex':'xyz'})
for u,x in zip(m[0]['universe'],m[1]): V[u['name']]=(float(x['markPx']),float(x['funding'])*876000)
def hist(k):
    s=ST.get(k)
    return f"hist: win {s['win']*100:.0f}%, avg {s['pnl']*100:+.1f}%, median {s['median']*100:+.1f}%, hold {s['hold']:.0f}d" if s else ''
# every scanned market: Yahoo 10y where we have it (T), otherwise the perp's own HL daily candles (no backtest history)
ALL=list(T); have={coin[d['t']] for d in T if d['t'] in coin}
for r in json.load(open(os.path.join(DATA,'scan.json'))):
    cn=r['coin']
    if cn in have: continue
    cs=post({'type':'candleSnapshot','req':{'coin':cn,'interval':'1d','startTime':int(time.time()*1000)-800*86400000,'endTime':int(time.time()*1000)}})
    today=int(time.time())//86400*86400
    b=[dict(t=x['t']//1000,o=float(x['o']),h=float(x['h']),l=float(x['l']),c=float(x['c']),v=float(x['v'])) for x in cs if x['t']//1000<today and time.gmtime(x['t']//1000).tm_wday<5]  # drop today's unfinished bar and weekend bars (stock-session days only)
    with np.errstate(invalid='ignore',divide='ignore'): d=prep(cn,b,minlen=60)
    if not d: continue
    for k in ('r126','r63'):  # stock RS: last-bar percentile vs the Yahoo universe's last bar
        ref=np.array([x[k][-1] for x in T if not np.isnan(x[k][-1])]); d[k+'rk']=np.full(len(b),np.nan)
        if not np.isnan(d[k][-1]): d[k+'rk'][-1]=np.mean(ref<=d[k][-1])*100
    d['hl']=True; ALL.append(d)
DBY={}
rows=[]
with np.errstate(invalid='ignore',divide='ignore'):
  for d in ALL:
    o,h,l,c,v=d['o'],d['h'],d['l'],d['c'],d['v']; e9,e21,e50=d['e9'],d['e21'],d['e50']; A=d['A']; i=len(c)-1
    cn=d['t'] if d.get('hl') else coin.get(d['t']); mk,fu=V.get(cn,(None,None))
    if mk is None: continue
    DBY[cn]=d
    sc=mk/c[i] if d['t'].endswith(('.KS','.T')) else 1.0  # local currency -> perp price
    P=lambda x:f"{x*sc:,.2f}"
    lead=e9[i]>e21[i]>e50[i]; since_hi=19-int(np.argmax(h[i-19:i+1])); r63=d['r63'][i]; rk126=d['r126rk'][i]; rk63=d['r63rk'][i]
    tmpl=(c[i]>d['s150'][i]>d['s200'][i])and(d['s200'][i]>d['s200'][i-22])and(d['s50'][i]>d['s150'][i])and(c[i]>d['s50'][i])and(c[i]>=1.3*d['lo252'][i])and(c[i]>=0.75*d['hi252'][i])
    out=[]
    # 1 Luk pullback
    if lead and r63>=0.15 and 3<=since_hi<=7 and e21[i]>e21[i-5]:
        if l[i]<=e9[i] and c[i]>e21[i]: out.append(('LIVE','Luk EMA pullback long',f"buy next open ~{P(c[i])}, stop {P(l[i])} (today's low)",'exit: daily close < EMA21 '+P(e21[i]),'1 Luk EMA pullback long'))
        else: out.append(('ARMED','Luk EMA pullback long',f"buy the tag of EMA9 {P(e9[i])} if it holds EMA21 {P(e21[i])} on the close",f"stop: that day's low; exit close < EMA21",'1 Luk EMA pullback long'))
    elif lead and r63>=0.15 and since_hi<3: out.append(('WATCH','Luk EMA pullback long',f"leader at/near highs ({since_hi}d off), wait 3-7 days of pullback into EMA9 {P(e9[i])}",'',''))
    # 1b weak-bounce short
    wl=any(d['e9'][i-k]>d['e21'][i-k]>d['e50'][i-k] for k in range(10,26))
    if wl and e9[i]<e21[i]<e21[i-3] and r63>0:
        if h[i]>=e9[i] and c[i]<e21[i] and c[i]<o[i]: out.append(('LIVE','Luk weak-bounce short',f"short next open ~{P(c[i])}, stop {P(max(h[i-3:i+1]))} (bounce high)",'exit: daily close > EMA9 '+P(e9[i]),'1b Luk weak-bounce short'))
        elif c[i]<e9[i]: out.append(('ARMED','Luk weak-bounce short',f"short a light-volume bounce failing at EMA9 {P(e9[i])} / EMA21 {P(e21[i])}","stop: bounce high; exit close > EMA9",'1b Luk weak-bounce short'))
    # 2 RSI(2)
    r2=d['r2'][i]
    if c[i]>d['s200'][i] and r2<10: out.append(('LIVE','RSI(2) dip long',f"buy now ~{P(c[i])} (RSI2 {r2:.0f}, above SMA200)",'exit: first close > SMA5 '+P(d['s5'][i])+'; no stop in the original, max 15d','2 RSI(2) long'))
    if c[i]<d['s200'][i] and r2>90: out.append(('LIVE','RSI(2) pop short',f"short now ~{P(c[i])} (RSI2 {r2:.0f}, below SMA200)",'exit: first close < SMA5 '+P(d['s5'][i]),'2b RSI(2) short'))
    # 3 TAT 52w high
    if tmpl and rk126>=80 and c[i]<1.08*d['s20'][i]:
        if h[i]>=d['hi252'][i] and h[i]>d['hi252'][i-1]: out.append(('LIVE','52w-high breakout (TAT)',f"buy next open ~{P(c[i])}",'take profit +20% ('+P(c[i]*1.2)+'); no tight stop, size for a -20% tail; 60d max','3 52w-high breakout (TAT) TP20'))
        elif c[i]>=0.95*d['hi252'][i]: out.append(('ARMED','52w-high breakout (TAT)',f"buy stop above the 52w high {P(d['hi252'][i])}",'take profit +20%; size for a -20% tail','3 52w-high breakout (TAT) TP20'))
    # 4 Qullamaggie
    rng=(max(h[i-9:i+1])-min(l[i-9:i+1]))/c[i]
    if rk63>=80 and r63>=0.30 and rng<0.15 and c[i]>d['s20'][i] and d['s20'][i]>d['s20'][i-5]:
        out.append(('ARMED','Qullamaggie breakout',f"buy stop above the 10-day high {P(max(h[i-9:i+1]))} (cash-open range high)","stop: low of the entry day; sell 1/3-1/2 after 3-5 days, rest on close < SMA10 "+P(d['s10'][i]),'4 Qullamaggie breakout'))
    # 5 Minervini
    if tmpl and rk126>=70:
        hi20=max(c[i-20:i])
        if c[i]>hi20 and v[i]>1.4*d['v50'][i]: out.append(('LIVE','Minervini template breakout',f"buy next open ~{P(c[i])}",f"stop -7% ({P(c[i]*0.93)}); exit close < SMA50 {P(d['s50'][i])}",'5 Minervini template breakout'))
        elif c[i]>=0.95*hi20: out.append(('ARMED','Minervini template breakout',f"buy a close above {P(hi20)} on volume >= 1.4x average",f"stop -7%; exit close < SMA50 {P(d['s50'][i])}",'5 Minervini template breakout'))
    # 7 Stockbee
    if c[i]/c[i-1]>=1.04 and v[i]>v[i-1] and c[i-1]/c[i-2]<1.02 and v[i]>=d['v50'][i]:
        out.append(('LIVE','Stockbee 4% burst',f"buy next open ~{P(c[i])}",'exit: close of day 5, no stop','7 Stockbee 4% burst, 5d'))
    # 9 Weinstein (weekly, last completed week)
    wh,wl_,wc,wv,wi=resample(d['ts'],o,h,l,c,v,'%G-%V'); w30=sma(wc,30); k=len(wc)-1
    if k>40 and wc[k]>w30[k]>w30[k-4] and rk126>=50:
        h10=max(wh[k-10:k]); va=np.mean(wv[k-10:k])
        if wc[k]>h10 and wv[k]>=2*va: out.append(('LIVE','Weinstein stage 2',f"buy (weekly breakout on {wv[k]/va:.1f}x volume)",f"exit: weekly close < 30w SMA {P(w30[k])}",'9 Weinstein stage 2'))
        elif wc[k]>=0.95*h10: out.append(('ARMED','Weinstein stage 2',f"buy a weekly close above {P(h10)} on >= 2x weekly volume",f"exit: weekly close < 30w SMA {P(w30[k])}",'9 Weinstein stage 2'))
    # 10 downtrend EMA retest short (the ORCL call)
    if e9[i]<e21[i]<e50[i] and e21[i]<e21[i-5] and c[i]<d['s50'][i]:
        if h[i]>=e9[i] and c[i]<e21[i] and c[i]<o[i]: out.append(('LIVE','Downtrend EMA retest short',f"short next open ~{P(c[i])}, stop {P(max(h[i-3:i+1]))} (bounce high)",'exit: daily close > EMA21 '+P(e21[i]),'10 Downtrend EMA retest short'))
        elif c[i]<e9[i]:
            st='ARMED' if (e9[i]-c[i])<=1.5*A[i] else 'WATCH'
            out.append((st,'Downtrend EMA retest short',f"short a bounce into EMA9 {P(e9[i])} / EMA21 {P(e21[i])} that closes red under EMA21" + ('' if st=='ARMED' else f" (stretched {(e9[i]-c[i])/A[i]:.1f} ATR under EMA9: don't short the low)"),f"stop: bounce high, above EMA21; exit close > EMA21",'10 Downtrend EMA retest short' if st=='ARMED' else ''))
    # 11 52w-low breakdown short (inverse TAT)
    tdn=(c[i]<d['s150'][i]<d['s200'][i])and(d['s200'][i]<d['s200'][i-22])and(d['s50'][i]<d['s150'][i])and(c[i]<d['s50'][i])and(c[i]<=0.75*d['hi252'][i])
    if tdn and rk126<=20 and c[i]>0.92*d['s20'][i]:
        if l[i]<=d['lo252'][i] and l[i]<d['lo252'][i-1]: out.append(('LIVE','52w-low breakdown short',f"short next open ~{P(c[i])}",'take profit -20% ('+P(c[i]*0.8)+'), stop +8% ('+P(c[i]*1.08)+'), 60d max','11 52w-low breakdown short'))
        elif c[i]<=1.05*d['lo252'][i]: out.append(('ARMED','52w-low breakdown short',f"sell stop under the 52w low {P(d['lo252'][i])}",'take profit -20%, stop +8%','11 52w-low breakdown short'))
    # 12 Weinstein stage 4 (weekly)
    if k>40 and wc[k]<w30[k]<w30[k-4] and rk126<=50:
        l10=min(wl_[k-10:k]); va=np.mean(wv[k-10:k])
        if wc[k]<l10 and wv[k]>=1.5*va: out.append(('LIVE','Weinstein stage 4 short',f"short (weekly breakdown on {wv[k]/va:.1f}x volume)",f"exit: weekly close > 30w SMA {P(w30[k])}",'12 Weinstein stage 4 short'))
        elif wc[k]<=1.05*l10: out.append(('ARMED','Weinstein stage 4 short',f"short a weekly close below {P(l10)} on >= 1.5x weekly volume",f"exit: weekly close > 30w SMA {P(w30[k])}",'12 Weinstein stage 4 short'))
    if d.get('hl'): out=[(st,nm,en,ex+' [HL history only, no backtest]',ky) for st,nm,en,ex,ky in out]
    side=lambda nm:-1 if 'short' in nm else 1
    run_atr=lambda nm:side(nm)*(mk-c[i]*sc)/(A[i]*sc)
    out=[(('LATE' if st=='LIVE' and run_atr(nm)>0.5 else st),nm,(en+f" (mark already {run_atr(nm):.1f} ATR past the signal close: don't chase, wait for the next bounce/pullback)" if st=='LIVE' and run_atr(nm)>0.5 else en),ex,ky) for st,nm,en,ex,ky in out]
    for st,name,entry,ex,key in out: rows.append((st,cn,name,entry,ex,key,fu,mk))
order={'LIVE':0,'ARMED':1,'LATE':2,'WATCH':3}
rows.sort(key=lambda r:(order[r[0]],r[2],r[1]))
# standing theses (data/hl-stocks/theses.json): Pedro's own directional calls, re-levelled every run
def thesis_status():
    try: TH=json.load(open(os.path.join(DATA,'theses.json')))
    except FileNotFoundError: return []
    from indicators import ema as _e, atr as _a
    out=[]
    for t in TH:
        cn=t['coin']; now=int(time.time()*1000); allday=t.get('calendar')=='24/7'
        if cn not in V:  # main-dex coin (BTC): its own mark
            mm=post({'type':'metaAndAssetCtxs'})
            for u,x in zip(mm[0]['universe'],mm[1]): V.setdefault(u['name'],(float(x['markPx']),float(x['funding'])*876000))
        cs=[x for x in post({'type':'candleSnapshot','req':{'coin':cn,'interval':'1d','startTime':now-400*86400000,'endTime':now}}) if allday or time.gmtime(x['t']//1000).tm_wday<5]
        cl=np.array([float(x['c']) for x in cs]); hi=np.array([float(x['h']) for x in cs]); lo=np.array([float(x['l']) for x in cs])
        done=cl[:-1]  # completed sessions; the last bar is today's, still forming
        e9,e21,e50=_e(done,9)[-1],_e(done,21)[-1],_e(done,50)[-1]; A=_a(hi[:-1],lo[:-1],done)[-1]
        mk=V.get(cn,(cl[-1],0))[0]; sd=-1 if t['side']=='short' else 1
        lo_z,hi_z=sorted((e9,e21)); stop=e50+0.15*A if sd==-1 else e50-0.15*A
        if t.get('stop_atr_above_zone') is not None: stop=hi_z+t['stop_atr_above_zone']*A  # EMA50 too far away (fast faller): stop a fixed ATR above the zone
        typ=t.get('type','short_bounce'); n20=min(20,len(lo)-1)
        if typ=='long_reclaim':  # thesis long: enter on a completed daily close back above EMA9, stop under the 20d low (MA/low cluster)
            lo_z=hi_z=e9; low20=lo[-n20-1:-1].min(); stop=lo[-2]-0.15*A  # stop under the trigger day's low; the 20d low is the thesis kill
            st=('KILL: daily close under the 20d low' if done[-1]<low20 else
                'TRIGGERED: last session closed back above EMA9: long per plan' if done[-1]>e9 and mk-e9<=0.5*A else
                'ABOVE EMA9, ran >0.5 ATR: no chase, wait for a retest' if done[-1]>e9 else
                f"WAITING: needs a daily close above EMA9 {e9:,.2f} (mark {(e9/mk-1)*100:.1f}% under)")
            plan=f"long on a daily close above EMA9 {e9:,.2f}, stop under the trigger day's low - 0.15 ATR ({stop:,.2f} if it were today), kill on a close under the 20d low {low20:,.2f}"
        elif typ=='watch':  # no auto trigger (new listing, event trade): print the rule, Pedro decides
            lo_z=hi_z=mk; stop=float('nan'); st=f"WATCH: {t['trigger']}"; plan=t['trigger']
        if typ!='short_bounce': pass
        elif sd==-1:
            st=('STOPPED/KILL: daily close above EMA50' if done[-1]>e50 else
                'IN ZONE: trigger = a daily close back under EMA9' if lo_z<=mk<=hi_z else
                'ABOVE ZONE (near stop): wait' if mk>hi_z else
                f"WAITING: mark {(lo_z/mk-1)*100:.1f}% under the zone, no chase")
            # last COMPLETED session tagged EMA9 and closed back under it, and the mark hasn't already run > 0.5 ATR away
            if hi[-2]>=e9>done[-1] and e9-mk<=0.5*A: st='TRIGGERED: last session tagged EMA9 and closed back under: short per plan'
            plan=f"short a bounce into {lo_z:,.2f}-{hi_z:,.2f} (EMA9-EMA21) that closes back under EMA9, stop {stop:,.2f}"
        nb=t.get('not_before')
        if nb and time.time()<time.mktime(time.strptime(nb,'%Y-%m-%dT%H:%M:%SZ'))-time.timezone:
            st=f"TIMING GATE until {nb} UTC (no entry yet). Chart status: {st}"
        na=t.get('not_after')
        if na and time.time()>time.mktime(time.strptime(na,'%Y-%m-%dT%H:%M:%SZ'))-time.timezone:
            st=f"EXPIRED {na} UTC: {t.get('expiry','the thesis window has closed: no new entries, close what is open')}"
        bl=t.get('bounce_long')
        if bl:  # Pedro's confirmed-bounce long, 0.5% risk, untested edge (see theses.json backtest note)
            e9s,As=_e(done,9),_a(hi[:-1],lo[:-1],done); lvl=e9s[-1]-As[-1]
            stretched=any((e9s[-k]-done[-k])/As[-k]>=1.5 for k in range(2,12))
            if done[-1]>=lvl and stretched and mk<e9s[-1]:
                sl=lo[-2]; R=(e9s[-1]-mk)/(mk-sl) if mk>sl else 0
                bst=f"TRIGGERED: long now ~{mk:,.0f}, stop {sl:,.0f} (trigger day's low), target {e9s[-1]:,.0f}, R:R {R:.1f}, {bl['risk_pct']}% risk"
            elif not stretched: bst='OFF: no stretched close in the last 10 days'
            else: bst=f"WAITING: needs a daily close above {lvl:,.0f} (EMA9 {e9s[-1]:,.0f} - 1 ATR); last close {done[-1]:,.0f}"
            st+=f"\n      bounce long: {bst}  [{bl['backtest'].split(' = ')[0]}, no edge]"
        rep=f"\n      replaces: {', '.join(t['replaces'])} (dropped from TOP)" if t.get('replaces') else ''
        tg=', '.join(f'{x:,}' for x in t['targets'])
        txt=(f"  {t['id']}: {t['side'].upper()} {cn}  mark {mk:,.2f}  ATR {A:,.2f} ({A/mk*100:.1f}%)  targets {tg}"
             f"\n      plan: {plan}" + (f" (stop {abs(stop/(hi_z if sd==-1 else lo_z)-1)*100:.1f}% from the entry edge)" if stop==stop else '') + f", {t.get('risk_pct','?')}% risk"
             f"\n      {st}\n      timing: {t['timing']}" + (f"\n      kill: {t['kill']}" if typ!='short_bounce' else '') + rep)
        bars=[dict(t=x['t']//1000,o=float(x['o']),h=float(x['h']),l=float(x['l']),c=float(x['c']),v=float(x['v'])) for x in cs[:-1]]
        with np.errstate(invalid='ignore',divide='ignore'):
            d=prep(cn,bars,minlen=60); cd=ta.card(d,len(d['c'])-1,SCANH.get(cn),1.0,mk) if d else None
        out.append(dict(t=t,cn=cn,mk=mk,zone=(lo_z,hi_z),stop=stop,A=A,st=st,txt=txt,cd=cd,plan=plan))
    return out
SCANH={r['coin']:r.get('h4') for r in json.load(open(os.path.join(DATA,'scan.json')))}
TS=thesis_status()
kell=KELL.get(max(KELL)); print(f"Playbook {time.strftime('%Y-%m-%d %H:%M')}  ·  Kell regime (SMH>QQQ>SPY over 20d): {'ON, semis leading' if kell else 'OFF'}")
wd=time.gmtime().tm_wday
if TS: print("\nSTANDING THESES (Pedro's calls, re-levelled from live candles):\n"+"\n".join(x['txt'] for x in TS))
REPL={c for x in TS for c in x['t'].get('replaces',[])+[x['cn']]}  # thesis coins and what they replace live in STANDING THESES, not TOP
if wd in (5,6): print("Weekend: Sunday-snap rule live: if a name's weekend price is >1% under Friday's close (and <3%, no news), long ~19:00-20:00 ET Sunday, exit after the 20:05 ET reopen hour.")
conf={}
for st,cn,name,*_ in rows:
    if st in('LIVE','ARMED') and 'short' not in name: conf.setdefault(cn,[]).append(name)
al=sorted(((len(v),k,v) for k,v in conf.items() if len(v)>=2),reverse=True)
confS={}
for st,cn,name,*_ in rows:
    if st in('LIVE','ARMED') and 'short' in name: confS.setdefault(cn,[]).append(name)
alS=sorted(((len(v),k,v) for k,v in confS.items() if len(v)>=2),reverse=True)
if al:
    print("\nALIGNED (2+ long setups at once; in the backtest these trades averaged +1.5% vs the universe, t 1.7, from bigger winners, while the median trade was no better):")
    for n,k,v in al: print(f"  {k:13} {n}: {', '.join(v)}")
if alS:
    print("\nALIGNED SHORTS (2+ short setups at once; untested as a combination):")
    for n,k,v in alS: print(f"  {k:13} {n}: {', '.join(v)}")
EXT=lambda fu:f"  FUNDING EXTREME {fu:+.0f}%/yr (~{abs(fu)/52:.0f}% a week)" if abs(fu)>100 else ''
VOL={r['coin']:r['vol'] for r in json.load(open(os.path.join(DATA,'scan.json')))}
def top(short):
    best={}
    for st,cn,name,entry,ex,key,fu,mk in rows:
        if st not in('LIVE','ARMED') or ('short' in name)!=short or cn in REPL: continue
        b=best.setdefault(cn,{'n':0,'live':0,'fu':fu,'mk':mk,'s':[]}); b['n']+=1; b['live']|=st=='LIVE'; b['s'].append(f"{st} {name}")
    paid=lambda b:(b['fu'] if short else -b['fu'])  # funding the trade collects, %/yr
    rk=sorted(best.items(),key=lambda kv:(-kv[1]['n'],-kv[1]['live'],-VOL.get(kv[0],0)))
    return rk[:6]
TOPL,TOPS=top(False),top(True)
print("\nTOP (setup count, then LIVE before ARMED, then liquidity; untested ranking; funding ignored unless beyond +-100%/yr):")
for lab,T6 in (('LONG ',TOPL),('SHORT',TOPS)):
    for cn,b in T6:
        print(f"  {lab} {cn:13} mark {b['mk']:>10,.2f}  vol {VOL.get(cn,0)/1e6:5.0f}M{EXT(b['fu'])}  | {'; '.join(b['s'])}")
SCAN={r['coin']:r for r in json.load(open(os.path.join(DATA,'scan.json')))}
CARDS={}
print("\nTA CARDS for the TOP names (+ agrees with the trade's side, - against, · neutral; a read to start from, not a signal):")
for lab,T6 in (('LONG',TOPL),('SHORT',TOPS)):
    for cn,b in T6:
        d=DBY[cn]
        with np.errstate(invalid='ignore',divide='ignore'): sc=b['mk']/d['c'][-1] if d['t'].endswith(('.KS','.T')) else 1.0; cd=ta.card(d,len(d['c'])-1,SCAN.get(cn,{}).get('h4'),sc,b['mk'])
        fx=''
        L=ta.fmt(cd,1 if lab=='LONG' else -1); CARDS[cn]=(lab,cd)
        print(f"\n  {lab} {cn}  mark {b['mk']:,.2f}{fx}  ·  {L[0]}")
        for x in L[1:]: print('      '+x)
last=None
for st,cn,name,entry,ex,key,fu,mk in rows:
    if st!=last: print(f"\n{st}"); last=st
    print(f"  {cn:13} {name:28} mark {mk:,.2f}{EXT(fu)}\n      {entry}" + (f"\n      {ex}" if ex else '') + (f"\n      {hist(key)}" if key else ''))

# Catalysts prompt for the X agent: every LIVE/ARMED name, aligned ones first, with the setup and level to check against
tick={c:t for c,t in universe()}
names={}
for st,cn,name,entry,ex,key,fu,mk in rows:
    if st in('LIVE','ARMED') and cn in {k for k,_ in TOPL+TOPS}: names.setdefault(cn,{'fu':fu,'mk':mk,'s':[]})['s'].append(f"{st} {name}: {entry}")
alset={k for _,k,_ in al}|{k for _,k,_ in alS}
day=time.strftime('%Y-%m-%d')
tag=day if not os.path.exists(os.path.join(DATA,f'x-prompt-{day}.md')) else day+'-'+time.strftime('%H%M')  # don't overwrite a prompt already sent
lines=[]
for cn in sorted(names,key=lambda k:(k not in alset,k)):
    x=names[cn]; t=tick.get(cn,cn); sym=cn.split(':')[-1]
    lab,cd=CARDS.get(cn,('',None)); card_txt=''
    if cd:
        sd=1 if lab=='LONG' else -1; a,n=ta.agree(cd,sd)
        pro=[(t if k in('Pattern','RSI div','Volume') else k) for k,t,v in cd['votes'] if v==sd]
        con=[t for k,t,v in cd['votes'] if v==-sd]
        pat=[t for k,t,v in cd['votes'] if k=='Pattern' and v==0 and t!='no pattern']
        card_txt=(f"\n    my TA card ({lab}): {a}/{len(cd['votes'])} agree, {n-a} against. For: {', '.join(pro) or 'none'}. Against: {', '.join(con) or 'none'}."
                  + (f" Pattern watch: {'; '.join(pat)}." if pat else '')
                  + (f" Support {cd['sup']:,.2f}." if cd['sup'] else '') + (f" Resistance {cd['res']:,.2f}." if cd['res'] else ''))
    lines.append(f"- {sym} {lab} ({'underlying '+t+', ' if t not in (sym,cn) else ''}HL mark {x['mk']:,.2f}{', ALIGNED' if cn in alset else ''})\n    " + "\n    ".join(x['s']) + card_txt)
th_lines=[]
for x in TS:
    t=x['t']; sd=-1 if t['side']=='short' else 1; c=''
    if x['cd']:
        cd=x['cd']; a,n=ta.agree(cd,sd)
        pro=[(tt if k in('Pattern','RSI div','Volume') else k) for k,tt,v in cd['votes'] if v==sd]; con=[tt for k,tt,v in cd['votes'] if v==-sd]
        c=(f"\n    my TA card ({t['side'].upper()}): {a}/{len(cd['votes'])} agree, {n-a} against. For: {', '.join(pro) or 'none'}. Against: {', '.join(con) or 'none'}."
           + (f" Support {cd['sup']:,.2f}." if cd['sup'] else '') + (f" Resistance {cd['res']:,.2f}." if cd['res'] else ''))
    th_lines.append(f"- {x['cn'].split(':')[-1]} {t['side'].upper()} (HL mark {x['mk']:,.2f}): {t['thesis']}\n    plan: {x['plan']}, targets {', '.join(f'{v:,}' for v in t['targets'])}. Status: {x['st']}\n    kill: {t.get('kill','')}{c}")
prompt=f"""You are researching catalysts, sentiment and technicians' views on X for stock perps I may trade on Hyperliquid in the next 10 trading days. Today is {day}.
Search X in English, Japanese, Chinese and Korean (Japanese/Korean/Taiwanese accounts matter most for the Asia and semis names). Prefer accounts with a record (analysts, funds, sell-side, sector specialists, people who post positions and later grade them) over loud ones; label each source smart or loud.

Names, the side, the chart setup each one fits today and my TA card (Ichimoku D/W/4h, MAs, RSI14 + divergence, MACD, ADX, volume, patterns; levels for context only):
{chr(10).join(lines)}

My standing macro theses (my own calls; I want them stress-tested, not confirmed):
{chr(10).join(th_lines)}

For EACH name give:
1. Dated catalysts in the next 10 trading days: earnings (date, before/after the bell, consensus, implied move), guidance, investor days, product events, FDA/regulatory dates, lockups, index changes, big customer/supplier earnings that move it (e.g. NVDA for semis). Exact date and time zone, or say "date unconfirmed".
2. Anything that would break the setup: downgrades, insider selling, dilution, lawsuits, export-control or tariff news, a fundamental change in the last 7 days.
3. Crowding: is my side of the trade crowded? Retail/X chatter volume, short interest, options walls (largest call/put open interest strikes for the nearest monthly expiry).
4. Bull case and bear case, one line each, from the best account on each side (handle + date + link).
5. Sentiment shift: how has the tone on X moved over the last 5-7 days (bullish to bearish, bearish to bullish, unchanged)? Name what flipped it (a print, a downgrade, a price level breaking) and whether the smart accounts moved before or after the loud ones. Give 2-3 dated posts that show the shift.
6. Technicians: what do chart accounts with a record see (patterns, key levels, invalidation)? Do they agree or disagree with my TA card, and on which point? Say whether their view is the same chart read as mine (an echo) or brings independent information (flows, positioning, a level the card misses).
7. Net read: supports / neutral / contradicts the setup, with one reason.

For each standing thesis also: the LATEST reading (value, date, link) of every data series named in its kill condition, and whether it is still on the right side of the kill; what would make it wrong this week (the strongest bull case from an account with a record), positioning (ETF flows, futures basis/open interest, options walls for the nearest monthly expiry; for BTC: treasury-company buying or selling, MSTR mNAV, liquidation clusters), and whether the relief bounce into my zone looks likely before it fails.

Then a market-mood block (whole market, before the macro dates): fear/greed index, equity put/call ratio, AAII bull-bear spread, VIX and its term structure (contango or backwardation), crypto fear & greed and funding for BTC. For each give today's reading, the reading a week ago and where it sits versus the last year. Then the X tone: is it capitulation (forced selling, "I'm out" posts, smart accounts starting to buy), steady fear, complacency or euphoria? Has that shifted in the last 5-7 days, and what moved it? Say whether extreme readings argue for a relief bounce first (which is where my standing shorts want to enter) or for continuation.

Then a macro block: dated prints and events in the next 10 trading days (CPI, PPI, FOMC and Fed speakers, jobs, retail sales, NVDA earnings, BOJ/BOK, Korea export prints, Japan margin data, option expiry), and what X expects from each.

End with a "couldn't verify" list: every claim you saw but couldn't confirm from a primary source.
Rules: no invented numbers or dates; every catalyst needs a source link; say "nothing found" rather than fill.
Return one markdown file named x-catalysts-{tag}.md."""
out=os.path.join(DATA,f'x-prompt-{tag}.md')
open(out,'w').write(prompt+'\n')
print(f"\n{'='*30} X AGENT CATALYSTS PROMPT (also saved to {out}) {'='*30}\n\n{prompt}")
