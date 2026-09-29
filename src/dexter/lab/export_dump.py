"""
Export the DUMP model for live use (src/dexter/lp/dump.ts reads src/dexter/lp/dump_model.json).

Target: any hourly close in the next 12h at <= 0.7x the close now (lab/dumppop.ts). Population: every traded hour
(stride 2h) of every coin in Pedro's universe (age >=7d, $300k-20M, >=$100k/24h), not only quiet zones: an LP
entry can happen at any hour.

Features: the same live-computable pop.ts subset as the loading model (lp/loading.ts computes them from ~120h of
GMGN candles), so one candle fetch serves both models. c2_* is scored as a variant and only kept if it wins.
Honest numbers: coin-grouped 5-fold CV (no coin in both train and test) and a TIME holdout (train on the first
75% of hours, test on the last 25%: the model never sees the future).

usage: uv run --with scikit-learn --with pandas python src/dexter/lab/export_dump.py
"""
import json, os, sys, time
import numpy as np
import pandas as pd
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import GroupKFold
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

LAB = os.path.join(os.getcwd(), "data", "lab")
OUT = os.path.join(os.getcwd(), "src", "dexter", "lp", "dump_model.json")
BASE_FEATS = ["z_range", "z_usd_log", "z_close_pos", "z_vol_back", "z_up_share", "z_wick", "z_trend", "ret_24h", "ret_72h",
              "vol_ratio_48h", "range_ratio_48h", "usd_24h_log", "quiet_run_h", "big_moves_72h", "h_since_2x", "mcap_log",
              "is_pump"]
C2 = ["c2_vol_peak_share", "c2_higher_lows", "c2_low_slope", "c2_high_slope", "c2_close_vwap", "c2_rv_ratio",
      "c2_vol_slope_72h", "c2_green_vol_share", "c2_to_72h_high", "c2_spring", "c2_dumps_72h"]
TOPS = [0.05, 0.10, 0.20]


def model(pw):
    return make_pipeline(SimpleImputer(strategy="median"), StandardScaler(), LogisticRegression(C=0.1, class_weight={0: 1, 1: pw}, max_iter=3000))


def tops(y, s):
    y = np.asarray(y); o = np.argsort(-np.asarray(s)); base = y.mean(); out = {}
    for f in TOPS:
        k = max(1, int(len(y) * f)); p = y[o[:k]].mean()
        out[f"top{int(f*100)}"] = {"precision": round(float(p), 4), "lift": round(float(p / base), 2), "flagged": k, "caught": int(y[o[:k]].sum())}
    # The other side matters for an LP filter too: how clean is the calmest half?
    k = len(y) // 2
    out["bottom50"] = {"precision": round(float(y[o[-k:]].mean()), 4), "caught": int(y[o[-k:]].sum())}
    return {"base": round(float(base), 4), "auc": round(float(roc_auc_score(y, s)), 3), **out}


def evaluate(d, feats):
    X, y, g = d[feats], d.y.values, d.mint.values
    pw = (len(y) - y.sum()) / y.sum()
    oof = np.zeros(len(d))
    for tr, te in GroupKFold(5).split(X, y, g):
        oof[te] = model(pw).fit(X.iloc[tr], y[tr]).decision_function(X.iloc[te])
    cut = np.quantile(d.zone_to, 0.75)
    tr, te = d.zone_to < cut, d.zone_to >= cut
    ytr = y[tr.values]
    m = model((len(ytr) - ytr.sum()) / ytr.sum()).fit(X[tr], ytr)
    hold = tops(y[te.values], m.decision_function(X[te]))
    hold["test_from"] = time.strftime("%Y-%m-%d %H:%M", time.gmtime(cut))
    return oof, tops(y, oof), hold


def main():
    d = pd.read_csv(os.path.join(LAB, "dumppop.csv"))
    runs = {}
    for name, feats in (("base", BASE_FEATS), ("base+c2", BASE_FEATS + C2)):
        oof, cv, hold = evaluate(d, feats)
        runs[name] = (feats, oof, cv, hold)
        print(f"{name:8} cv auc {cv['auc']} top10 lift {cv['top10']['lift']} | time-holdout auc {hold['auc']} top10 lift {hold['top10']['lift']} (test base {hold['base']})")
    # c2 only earns its place if it wins on BOTH honest tests.
    pick = "base+c2" if all(runs["base+c2"][i]["auc"] > runs["base"][i]["auc"] + 0.01 for i in (2, 3)) else "base"
    feats, oof, cv, hold = runs[pick]
    if "--dry" in sys.argv:
        return
    X, y = d[feats], d.y.values
    final = model((len(y) - y.sum()) / y.sum()).fit(X, y)
    imp, sc, lr = final.named_steps["simpleimputer"], final.named_steps["standardscaler"], final.named_steps["logisticregression"]
    neg = final.decision_function(X[y == 0])
    ref = [float(q) for q in np.quantile(neg, np.linspace(0, 1, 101))]
    # Calibration from OUT-OF-FOLD scores: what share of hours in each percentile band closed <=0.7x within 12h.
    pct = np.searchsorted(np.array(ref), oof) - 1
    calib = []
    for lo, hi in [(0, 50), (50, 80), (80, 90), (90, 95), (95, 101)]:
        m = (pct >= lo) & (pct < hi)
        calib.append({"pctl_from": lo, "pctl_to": min(hi, 100), "hours": int(m.sum()), "dumped_12h": round(float(y[m].mean()), 4) if m.sum() else None,
                      "median_low_12h": round(float(d.fwd_min[m].median()), 3) if m.sum() else None})
    out = {
        "trained": time.strftime("%Y-%m-%d"),
        "target": "any hourly close within 12h at <=0.7x the close now (every traded hour, Pedro's universe)",
        "population": {"rows": int(len(d)), "dumps": int(y.sum()), "coins": int(d.mint.nunique()), "from": time.strftime("%Y-%m-%d", time.gmtime(d.zone_to.min())), "to": time.strftime("%Y-%m-%d", time.gmtime(d.zone_to.max()))},
        "feature_set": pick,
        "cv_coin_grouped": cv,
        "time_holdout": hold,
        "calibration_oof": calib,
        "features": feats,
        "median": [float(v) for v in imp.statistics_],
        "mu": [float(v) for v in sc.mean_],
        "sd": [float(v) for v in sc.scale_],
        "coef": [float(v) for v in lr.coef_[0]],
        "intercept": float(lr.intercept_[0]),
        "neg_score_quantiles": ref,
    }
    json.dump(out, open(OUT, "w"), indent=1)
    print(json.dumps({k: out[k] for k in ("population", "feature_set", "cv_coin_grouped", "time_holdout", "calibration_oof")}, indent=1))
    print("weights:", sorted(zip(feats, [round(c, 3) for c in lr.coef_[0]]), key=lambda x: -abs(x[1]))[:8])


if __name__ == "__main__":
    main()
