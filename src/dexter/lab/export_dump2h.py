"""
The 2h DUMP veto for copy mode (lp/live/runner.ts reads src/dexter/lp/dump2h_model.json via lp/dump2h.ts).

Target: any 5m close within 2h at <= -15% of the close now (tradepop.csv dn15), every 15 min per coin in Pedro's
universe, GeckoTerminal 5m candles. Logistic on the 22 tradepop features. Honest numbers: coin-grouped 5-fold CV and
a time holdout (last 25%). Calibration bands come from out-of-fold scores.

usage: uv run --with scikit-learn --with pandas python src/dexter/lab/export_dump2h.py
"""
import json, os, time
import numpy as np, pandas as pd
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import GroupKFold
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

FEATS = ["r_5m", "r_15m", "r_30m", "r_1h", "r_2h", "r_6h", "r_24h", "vol_30m_vs_6h", "vol_1h_log", "usd_24h_log",
         "vol_spike_30m", "range_1h", "range_6h", "wick_1h", "green_vol_1h", "rv_1h", "rv_ratio", "pos_24h",
         "dd_24h_high", "up_24h_low", "dead_1h", "mcap_log"]
OUT = os.path.join("src", "dexter", "lp", "dump2h_model.json")
d = pd.read_csv(os.path.join("data", "lab", "tradepop.csv")).sort_values("t").reset_index(drop=True)
y = d.dn15.notna().astype(int).values
mk = lambda: make_pipeline(SimpleImputer(strategy="median"), StandardScaler(), LogisticRegression(C=0.1, max_iter=3000, class_weight="balanced"))
oof = np.zeros(len(d))
for tr, te in GroupKFold(5).split(d, y, d.mint):
    oof[te] = mk().fit(d[FEATS].iloc[tr], y[tr]).decision_function(d[FEATS].iloc[te])
cut = np.quantile(d.t, 0.75); tr, te = (d.t < cut).values, (d.t >= cut).values
hold = mk().fit(d[FEATS][tr], y[tr]).decision_function(d[FEATS][te])
def top(yy, s, f):
    o = np.argsort(-s); k = max(1, int(len(yy) * f)); return round(float(yy[o[:k]].mean()), 4)
m = mk().fit(d[FEATS], y)
imp, sc, lr = m.named_steps["simpleimputer"], m.named_steps["standardscaler"], m.named_steps["logisticregression"]
ref = [float(q) for q in np.quantile(m.decision_function(d[FEATS][y == 0]), np.linspace(0, 1, 101))]
pct = np.searchsorted(np.array(ref), oof) - 1
calib = []
for lo, hi in [(0, 50), (50, 80), (80, 90), (90, 95), (95, 101)]:
    k = (pct >= lo) & (pct < hi)
    calib.append({"pctl_from": lo, "pctl_to": min(hi, 100), "rows": int(k.sum()), "dumped_2h": round(float(y[k].mean()), 4) if k.sum() else None})
out = {"trained": time.strftime("%Y-%m-%d"), "target": "a 5m close <= -15% within 2h (GeckoTerminal 5m, Pedro's universe)",
       "population": {"rows": int(len(d)), "dumps": int(y.sum()), "coins": int(d.mint.nunique())},
       "cv_coin_grouped": {"base": round(float(y.mean()), 4), "auc": round(float(roc_auc_score(y, oof)), 3), "top5": top(y, oof, 0.05), "top10": top(y, oof, 0.10)},
       "time_holdout": {"base": round(float(y[te].mean()), 4), "auc": round(float(roc_auc_score(y[te], hold)), 3), "top5": top(y[te], hold, 0.05), "top10": top(y[te], hold, 0.10)},
       "calibration_oof": calib, "features": FEATS, "median": [float(v) for v in imp.statistics_], "mu": [float(v) for v in sc.mean_],
       "sd": [float(v) for v in sc.scale_], "coef": [float(v) for v in lr.coef_[0]], "intercept": float(lr.intercept_[0]), "neg_score_quantiles": ref}
json.dump(out, open(OUT, "w"), indent=1)
print(json.dumps({k: out[k] for k in ("population", "cv_coin_grouped", "time_holdout", "calibration_oof")}, indent=1))
