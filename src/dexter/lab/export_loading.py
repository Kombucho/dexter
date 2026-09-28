"""
Export the LOADING model for live use (src/dexter/lp/loading.ts reads src/dexter/lp/loading_model.json).

Target: a 6h quiet zone followed by >=2x (held on two hourly closes, >=$10k moved) within 24h: the best honest
result of the pump-zone research. Population: Pedro's tradeable universe (age >=7d, $300k-20M, >=$100k/24h) from
universe 1 (pop_x2_h24_z6.csv) + the outcome-blind graduates of universe 2 (pop_u2s_x2_h24_z6.csv), pooled.
Unconfirmed spikes (y=-1) count as failures.

Features: pop.ts candle features that can be computed from ~120h of live candles. Left out on purpose:
  c2_*                     no gain in round 7
  dd_ath, up_atl, age_h_log need the coin's full history (training saw up to 30 days; live sees ~5)
  prior_pumps              needs on-chain-verified past pumps, not available live
  hour_utc, dow            linear day-of-week over a 30-day window is a calendar artifact (it got +0.35 weight)
Honest numbers: coin-grouped 5-fold CV on the pool, plus universe 1 -> universe 2 transfer.

usage: uv run --with scikit-learn --with pandas python src/dexter/lab/export_loading.py
"""
import json, os, time
import numpy as np
import pandas as pd
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import GroupKFold
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

LAB = os.path.join(os.getcwd(), "data", "lab")
OUT = os.path.join(os.getcwd(), "src", "dexter", "lp", "loading_model.json")
FEATS = ["z_range", "z_usd_log", "z_close_pos", "z_vol_back", "z_up_share", "z_wick", "z_trend", "ret_24h", "ret_72h",
         "vol_ratio_48h", "range_ratio_48h", "usd_24h_log", "quiet_run_h", "big_moves_72h", "h_since_2x", "mcap_log",
         "is_pump"]
TOPS = [0.02, 0.05, 0.10]


def load(name, src):
    d = pd.read_csv(os.path.join(LAB, name))
    d = d[d.tradeable == 1].copy()
    d["y"] = d.y.clip(lower=0)
    d["src"] = src
    return d


def model(pw):
    return make_pipeline(SimpleImputer(strategy="median"), StandardScaler(), LogisticRegression(C=0.1, class_weight={0: 1, 1: pw}, max_iter=3000))


def tops(y, s):
    y = np.asarray(y); o = np.argsort(-np.asarray(s)); base = y.mean(); out = {}
    for f in TOPS:
        k = max(1, int(len(y) * f)); p = y[o[:k]].mean()
        out[f"top{int(f*100)}"] = {"precision": round(float(p), 4), "lift": round(float(p / base), 2), "flagged": k, "caught": int(y[o[:k]].sum())}
    return {"base": round(float(base), 4), "auc": round(float(roc_auc_score(y, s)), 3), **out}


def main():
    u1 = load("pop_x2_h24_z6.csv", "u1")
    u2 = load("pop_u2s_x2_h24_z6.csv", "u2")
    d = pd.concat([u1, u2], ignore_index=True)
    X, y, g = d[FEATS], d.y.values, d.mint.values
    pw = (len(y) - y.sum()) / y.sum()

    oof = np.zeros(len(d))
    for tr, te in GroupKFold(5).split(X, y, g):
        m = model(pw).fit(X.iloc[tr], y[tr])
        oof[te] = m.decision_function(X.iloc[te])
    cv = tops(y, oof)
    t = model((len(u1) - u1.y.sum()) / u1.y.sum()).fit(u1[FEATS], u1.y)
    transfer = tops(u2.y.values, t.decision_function(u2[FEATS]))

    final = model(pw).fit(X, y)
    imp, sc, lr = final.named_steps["simpleimputer"], final.named_steps["standardscaler"], final.named_steps["logisticregression"]
    neg = final.decision_function(X[y == 0])
    ref = [float(q) for q in np.quantile(neg, np.linspace(0, 1, 101))]
    # Calibration from OUT-OF-FOLD scores: what share of windows in each percentile band went >=2x within 24h.
    pct = np.searchsorted(np.array(ref), oof) - 1
    bands = [(0, 50), (50, 80), (80, 90), (90, 95), (95, 98), (98, 101)]
    calib = []
    for lo, hi in bands:
        m = (pct >= lo) & (pct < hi)
        calib.append({"pctl_from": lo, "pctl_to": min(hi, 100), "windows": int(m.sum()), "went_2x_24h": round(float(y[m].mean()), 4) if m.sum() else None})
    out = {
        "trained": time.strftime("%Y-%m-%d"),
        "target": ">=2x (held on 2 hourly closes, >=$10k moved) within 24h after a 6h quiet zone (range <=1.8x, >=$2k traded)",
        "population": {"rows": int(len(d)), "pumps": int(y.sum()), "coins": int(d.mint.nunique()), "u1_rows": int(len(u1)), "u2_rows": int(len(u2))},
        "cv_coin_grouped": cv,
        "transfer_u1_to_u2": transfer,
        "calibration_oof": calib,
        "features": FEATS,
        "median": [float(v) for v in imp.statistics_],
        "mu": [float(v) for v in sc.mean_],
        "sd": [float(v) for v in sc.scale_],
        "coef": [float(v) for v in lr.coef_[0]],
        "intercept": float(lr.intercept_[0]),
        "neg_score_quantiles": ref,
    }
    json.dump(out, open(OUT, "w"), indent=1)
    print(json.dumps({k: out[k] for k in ("population", "cv_coin_grouped", "transfer_u1_to_u2", "calibration_oof")}, indent=1))
    print("weights:", sorted(zip(FEATS, [round(c, 3) for c in lr.coef_[0]]), key=lambda x: -abs(x[1]))[:8])


if __name__ == "__main__":
    main()
