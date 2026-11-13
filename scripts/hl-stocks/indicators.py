"""Indicators on numpy arrays, all causal (value at i uses bars <= i only)."""
import numpy as np, time
from numpy.lib.stride_tricks import sliding_window_view as sw
def rmax(x,p):
    o=np.full(len(x),np.nan); 
    if len(x)>=p: o[p-1:]=sw(x,p).max(1)
    return o
def rmin(x,p):
    o=np.full(len(x),np.nan)
    if len(x)>=p: o[p-1:]=sw(x,p).min(1)
    return o
def sma(x,p):
    o=np.full(len(x),np.nan)
    if len(x)>=p: c=np.cumsum(np.insert(x,0,0)); o[p-1:]=(c[p:]-c[:-p])/p
    return o
def ema(x,p):
    o=np.empty(len(x)); a=2/(p+1); o[0]=x[0]
    for i in range(1,len(x)): o[i]=a*x[i]+(1-a)*o[i-1]
    o[:p]=np.nan; return o
def shift(x,k):
    o=np.full(len(x),np.nan); 
    if k<len(x): o[k:]=x[:-k] if k else x
    return o
def atr(h,l,c,p=14):
    pc=shift(c,1); tr=np.nanmax(np.vstack([h-l,np.abs(h-pc),np.abs(l-pc)]),0); return sma(tr,p)
def rsi(c,p=14):
    d=np.diff(c,prepend=c[0]); up=np.where(d>0,d,0.); dn=np.where(d<0,-d,0.)
    au=np.empty(len(c)); ad=np.empty(len(c)); au[0]=ad[0]=0
    for i in range(1,len(c)): au[i]=(au[i-1]*(p-1)+up[i])/p; ad[i]=(ad[i-1]*(p-1)+dn[i])/p
    o=100-100/(1+au/np.where(ad==0,1e-12,ad)); o[:p]=np.nan; return o
def ichimoku(h,l,c,t=9,k=26,s=52):
    """5-point bull score and 5-point bear score, plus kijun."""
    ten=(rmax(h,t)+rmin(l,t))/2; kij=(rmax(h,k)+rmin(l,k))/2
    sa=(ten+kij)/2; sb=(rmax(h,s)+rmin(l,s))/2
    ca,cb=shift(sa,k-1),shift(sb,k-1)  # cloud plotted k-1 bars ahead
    top,bot=np.fmax(ca,cb),np.fmin(ca,cb)
    ch=shift(c,k-1)
    bull=(c>top).astype(int)+(ten>kij)+(sa>sb)+(c>ch)+(c>kij)
    bear=(c<bot).astype(int)+(ten<kij)+(sa<sb)+(c<ch)+(c<kij)
    valid=~np.isnan(top)&~np.isnan(ch)
    bull=np.where(valid,bull,-1); bear=np.where(valid,bear,-1)
    return bull,bear,kij,top,bot
def resample(ts,o,h,l,c,v,fmt):
    """Aggregate daily into periods by strftime key; returns period arrays and, per day, index of the last COMPLETED period."""
    keys=[time.strftime(fmt,time.gmtime(t)) for t in ts]
    P=[];idx=[]
    for i,k in enumerate(keys):
        if not P or P[-1][0]!=k: P.append([k,h[i],l[i],c[i],v[i]])
        else: p=P[-1]; p[1]=max(p[1],h[i]); p[2]=min(p[2],l[i]); p[3]=c[i]; p[4]+=v[i]
        idx.append(len(P)-2)  # current period not complete -> use previous
    a=lambda j:np.array([p[j] for p in P],float)
    return a(1),a(2),a(3),a(4),np.array(idx)
