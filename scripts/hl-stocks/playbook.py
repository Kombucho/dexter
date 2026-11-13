"""Playbook matcher: which of the X setups does each stock's price action fit TODAY, and what's the trade.
LIVE  = the setup's trigger fired on the last daily bar: enter per the rule.
ARMED = everything is in place except the trigger: the entry is a resting order at the level shown.
Levels are in HL perp prices (Korean/Japanese names are fx-scaled from the local listing). History columns come
from strategies.py (10y, 45 tickers): none of these beat holding the universe, so they say how a setup behaves
(win rate, typical loser, hold), not that it wins. Use them to choose entries and exits, not to pick stocks."""
import json,os,sys,time
import numpy as np
from strategies import T,KELL
from indicators import resample,sma,shift,rmax
from data import universe,DATA
from funding import post
ST=json.load(open(os.path.join(DATA,'strategies.json')))
coin={t:c for c,t in universe()}
V={}
m=post({'type':'metaAndAssetCtxs','dex':'xyz'})
for u,x in zip(m[0]['universe'],m[1]): V[u['name']]=(float(x['markPx']),float(x['funding'])*876000)
def hist(k):
    s=ST.get(k)
    return f"hist: win {s['win']*100:.0f}%, avg {s['pnl']*100:+.1f}%, median {s['median']*100:+.1f}%, hold {s['hold']:.0f}d" if s else ''
rows=[]
with np.errstate(invalid='ignore',divide='ignore'):
  for d in T:
    o,h,l,c,v=d['o'],d['h'],d['l'],d['c'],d['v']; e9,e21,e50=d['e9'],d['e21'],d['e50']; A=d['A']; i=len(c)-1
    cn=coin.get(d['t']); mk,fu=V.get(cn,(None,None))
    if mk is None: continue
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
    for st,name,entry,ex,key in out: rows.append((st,cn,name,entry,ex,key,fu,mk))
order={'LIVE':0,'ARMED':1,'WATCH':2}
rows.sort(key=lambda r:(order[r[0]],r[2],r[1]))
kell=KELL.get(max(KELL)); print(f"Playbook {time.strftime('%Y-%m-%d %H:%M')}  ·  Kell regime (SMH>QQQ>SPY over 20d): {'ON, semis leading' if kell else 'OFF'}")
wd=time.gmtime().tm_wday
if wd in (5,6): print("Weekend: Sunday-snap rule live: if a name's weekend price is >1% under Friday's close (and <3%, no news), long ~19:00-20:00 ET Sunday, exit after the 20:05 ET reopen hour.")
conf={}
for st,cn,name,*_ in rows:
    if st in('LIVE','ARMED') and 'short' not in name: conf.setdefault(cn,[]).append(name)
al=sorted(((len(v),k,v) for k,v in conf.items() if len(v)>=2),reverse=True)
if al:
    print("\nALIGNED (2+ long setups at once; in the backtest these trades averaged +1.5% vs the universe, t 1.7, from bigger winners, while the median trade was no better):")
    for n,k,v in al: print(f"  {k:13} {n}: {', '.join(v)}")
last=None
for st,cn,name,entry,ex,key,fu,mk in rows:
    if st!=last: print(f"\n{st}"); last=st
    crowd=' CROWDED' if fu>20 else ''
    print(f"  {cn:13} {name:28} mark {mk:,.2f}  fund {fu:+.0f}%{crowd}\n      {entry}" + (f"\n      {ex}" if ex else '') + (f"\n      {hist(key)}" if key else ''))

# Catalysts prompt for the X agent: every LIVE/ARMED name, aligned ones first, with the setup and level to check against
tick={c:t for c,t in universe()}
names={}
for st,cn,name,entry,ex,key,fu,mk in rows:
    if st in('LIVE','ARMED'): names.setdefault(cn,{'fu':fu,'mk':mk,'s':[]})['s'].append(f"{st} {name}: {entry}")
alset={k for _,k,_ in al}
day=time.strftime('%Y-%m-%d')
lines=[]
for cn in sorted(names,key=lambda k:(k not in alset,k)):
    x=names[cn]; t=tick.get(cn,cn); sym=cn.split(':')[-1]
    lines.append(f"- {sym} ({'underlying '+t+', ' if t!=sym else ''}HL mark {x['mk']:,.2f}, funding {x['fu']:+.0f}%/yr{', ALIGNED' if cn in alset else ''})\n    " + "\n    ".join(x['s']))
prompt=f"""You are researching catalysts on X for stock perps I may trade on Hyperliquid in the next 10 trading days. Today is {day}.
Search X in English, Japanese, Chinese and Korean (Japanese/Korean/Taiwanese accounts matter most for the Asia and semis names). Prefer accounts with a record (analysts, funds, sell-side, sector specialists, people who post positions and later grade them) over loud ones; label each source smart or loud.

Names and the chart setup each one fits today (my levels, for context only):
{chr(10).join(lines)}

For EACH name give:
1. Dated catalysts in the next 10 trading days: earnings (date, before/after the bell, consensus, implied move), guidance, investor days, product events, FDA/regulatory dates, lockups, index changes, big customer/supplier earnings that move it (e.g. NVDA for semis). Exact date and time zone, or say "date unconfirmed".
2. Anything that would break the setup: downgrades, insider selling, dilution, lawsuits, export-control or tariff news, a fundamental change in the last 7 days.
3. Crowding: is my side of the trade crowded? Retail/X chatter volume, short interest, options walls (largest call/put open interest strikes for the nearest monthly expiry), Hyperliquid funding mentions.
4. Bull case and bear case, one line each, from the best account on each side (handle + date + link).
5. Net read: supports / neutral / contradicts the setup, with one reason.

Then a macro block: dated prints and events in the next 10 trading days (CPI, PPI, FOMC and Fed speakers, jobs, retail sales, NVDA earnings, BOJ/BOK, Korea export prints, Japan margin data, option expiry), and what X expects from each.

End with a "couldn't verify" list: every claim you saw but couldn't confirm from a primary source.
Rules: no invented numbers or dates; every catalyst needs a source link; say "nothing found" rather than fill.
Return one markdown file named x-catalysts-{day}.md."""
out=os.path.join(DATA,f'x-prompt-{day}.md')
open(out,'w').write(prompt+'\n')
print(f"\n{'='*30} X AGENT CATALYSTS PROMPT (also saved to {out}) {'='*30}\n\n{prompt}")
