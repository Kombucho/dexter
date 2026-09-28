# Universe comparison: describe U1 vs U2 and score U2 with a U1-trained model (the flattery test).
import sys, json; sys.argv=["x","--round","tmp"]; sys.path.insert(0,"src/dexter/lab")
import rounds as R, numpy as np, pandas as pd
from sklearn.model_selection import GroupKFold
u1=pd.read_csv("data/lab/pop_x2_h24_z6.csv"); u2=pd.read_csv("data/lab/pop_u2p_x2_h24_z6.csv")
for d in (u1,u2): d["y"]=d.y.clip(lower=0)
feats=[c for c in u1.columns if c not in R.META and not c.startswith("c2_")]
def desc(d,name):
    c=d.groupby("mint").agg(n=("y","size"),p=("y","max"))
    print(f"{name}: {d.mint.nunique()} coins with windows · {len(d)} windows · base {d.y.mean()*100:.2f}% · coins that ever 2x'd {c.p.mean()*100:.0f}% · pump.fun {d.is_pump.mean()*100:.0f}%")
    q=lambda col: " / ".join(f"{v:.2f}" for v in d[col].quantile([.25,.5,.75]))
    print(f"   mcap_log q25/50/75 {q('mcap_log')} · age_h_log {q('age_h_log')} · usd_24h_log {q('usd_24h_log')} · z_range {q('z_range')}")
desc(u1,"U1 (hand-picked)"); desc(u2,"U2 (all graduates)")
# restrict U1 to pump.fun coins for an apples-to-apples view
desc(u1[u1.is_pump==1],"U1 pump.fun only")
def cv(d):
    pw=(len(d)-d.y.sum())/d.y.sum(); o=np.zeros(len(d))
    for tr,te in GroupKFold(5).split(d,d.y,d.mint):
        m=R.make_model("logit",pw); m.fit(d.iloc[tr][feats],d.y.iloc[tr]); o[te]=m.predict_proba(d.iloc[te][feats])[:,1]
    return o
def show(name,d,s):
    r=R.lifts(d.y.values,s,d.mint.values)
    print(f"\n{name}: AUC {r['auc']} · base {r['base_rate']*100:.2f}%")
    for x in r["tops"]: print(f"   top {x['top']*100:>4.1f}%: {x['pumps_caught']}/{x['flagged']} flagged went 2x = {x['pumps_caught']/x['flagged']*100:.0f}% · lift {x['lift']}x ({x['lo90']}-{x['hi90']})")
pw=(len(u1)-u1.y.sum())/u1.y.sum(); m=R.make_model("logit",pw); m.fit(u1[feats],u1.y)
show("TRAIN U1 → SCORE U2 (never-seen coins, fair universe)", u2, m.predict_proba(u2[feats])[:,1])
show("U2 on its own (coin-held-out CV)", u2, cv(u2))
