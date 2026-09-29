"""
COPY QUALITY (Pedro, 29 Sep: "would be amazing if Jev was able to use the training to distinguish genuine winners
from the loopers and losing coins"). At the moment a wallet opens a fast memecoin LP position, how likely is that
position to beat our copy cost?

Population: harvest positions (lp/harvest.ts: real Meteora positions of ~2k LP wallets), SOL pairs, not majors,
>= 0.2 SOL, held <= 3h (the kind we copy), opened since FROM, by wallets with >= MIN_PRIOR closed positions before it.
Features: ONLY what was known at open time:
  wallet    its fast positions CLOSED before this open: count, mean/median return, win share, median hold, share of
            holds under 2 min (loopers), and how many it OPENED in the prior 1h / 24h (burst activity)
  pool      the wallet's own prior closed positions in this pool: count and mean return
  position  deposit (log SOL), token share of the deposit, bins, range width, bin step, base fee, hour
Label: return >= COST (the position beats a copy's round-trip cost). Honest test: train on the first 75% of time,
score the last 25%; results in money (mean return per position by predicted decile).

usage: uv run --with scikit-learn --with pandas --with lightgbm python src/dexter/lab/copyquality.py [harvest.jsonl ...]
"""
import json, math, os, sys, time
from bisect import bisect_left
from collections import defaultdict
import numpy as np, pandas as pd
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

FROM = pd.Timestamp("2026-08-01").timestamp()
COST = 0.02
MIN_PRIOR = 10
MAJORS = {"JitoSOL", "USDC", "USDT", "JUP", "cbBTC", "mSOL", "bSOL", "jupSOL", "WBTC", "ETH", "INF", "SOL"}
OUT = os.path.join("src", "dexter", "lp", "copyquality_model.json")
FEATS = ["w_n_log", "w_mean", "w_median", "w_win", "w_med_hold", "w_fast_share", "w_open_1h", "w_open_24h", "w_pool_n",
         "w_pool_mean", "dep_log", "tok_share", "bins", "width_log", "bin_step", "base_fee", "hour"]


def load(paths):
    rows = []
    for p in paths:
        with open(p) as f:
            for line in f:
                if line.strip():
                    rows.append(json.loads(line))
    d = pd.DataFrame(rows).drop_duplicates("position", keep="last")
    d = d[d.closed.notna() & d.pnl_sol.notna() & (d.dep_sol >= 0.2) & ~d.symbol.isin(MAJORS)].copy()
    d["ret"] = (d.pnl_sol / d.dep_sol).clip(-1, 5)
    return d


def featurize(d):
    fast = d[d.hold_h <= 3].sort_values("opened")
    out = []
    for owner, g in fast.groupby("owner", sort=False):
        g = g.sort_values("opened")
        closed = g.sort_values("closed")
        c_t = closed.closed.to_numpy()
        c_ret = closed.ret.to_numpy()
        c_hold = closed.hold_h.to_numpy()
        c_pool = closed.pool.to_numpy()
        o_t = g.opened.to_numpy()
        for r in g.itertuples(index=False):
            if r.opened < FROM:
                continue
            k = bisect_left(c_t, r.opened)  # positions closed before this open
            if k < MIN_PRIOR:
                continue
            pr, ph = c_ret[:k], c_hold[:k]
            same = c_pool[:k] == r.pool
            j1, j24 = bisect_left(o_t, r.opened - 3600), bisect_left(o_t, r.opened - 86400)
            i0 = bisect_left(o_t, r.opened)
            out.append({
                "owner": owner, "t": r.opened, "ret": r.ret, "hold_h": r.hold_h,
                "w_n_log": math.log10(k), "w_mean": float(pr.mean()), "w_median": float(np.median(pr)), "w_win": float((pr > 0).mean()),
                "w_med_hold": float(np.median(ph)), "w_fast_share": float((ph < 2 / 60).mean()),
                "w_open_1h": i0 - j1, "w_open_24h": i0 - j24,
                "w_pool_n": int(same.sum()), "w_pool_mean": float(pr[same].mean()) if same.any() else np.nan,
                "dep_log": math.log10(r.dep_sol), "tok_share": r.dep_token_share if r.dep_token_share == r.dep_token_share else np.nan,
                "bins": r.bins, "width_log": math.log10(r.max_price / r.min_price) if r.min_price and r.max_price else np.nan,
                "bin_step": r.bin_step, "base_fee": r.base_fee, "hour": time.gmtime(r.opened).tm_hour,
            })
    return pd.DataFrame(out).sort_values("t").reset_index(drop=True)


def main():
    paths = sys.argv[1:] or [os.path.join("data", "lp", "positions.jsonl")]
    t0 = time.time()
    d = load(paths)
    f = featurize(d)
    f["y"] = (f.ret >= COST).astype(int)
    print(f"population: {len(f)} fast positions by {f.owner.nunique()} wallets since {time.strftime('%Y-%m-%d', time.gmtime(FROM))} · {f.y.mean():.1%} beat {COST:.0%} · built in {time.time() - t0:.0f}s")
    cut = np.quantile(f.t, 0.75)
    tr, te = f[f.t < cut], f[f.t >= cut]
    print(f"train {len(tr)} · holdout {len(te)} from {time.strftime('%m-%d %H:%M', time.gmtime(cut))}")
    models = {"logit": make_pipeline(SimpleImputer(strategy="median"), StandardScaler(), LogisticRegression(C=0.1, max_iter=3000))}
    if "--lgbm" in sys.argv or True:
        from lightgbm import LGBMClassifier
        models["lgbm"] = LGBMClassifier(n_estimators=400, learning_rate=0.03, num_leaves=31, min_child_samples=200, subsample=0.8, subsample_freq=1, colsample_bytree=0.8, verbose=-1)
    res = {}
    for name, m in models.items():
        m.fit(tr[FEATS], tr.y)
        s = m.predict_proba(te[FEATS])[:, 1]
        auc = roc_auc_score(te.y, s)
        q = pd.qcut(s, 10, labels=False, duplicates="drop")
        cal = te.assign(q=q, s=s).groupby("q").agg(pred=("s", "mean"), beat_cost=("y", "mean"), mean_ret=("ret", "mean"), median_ret=("ret", "median"), crash_share=("ret", lambda x: (x <= -0.15).mean()), n=("y", "size"))
        res[name] = (m, s, auc)
        print(f"\n{name}: holdout AUC {auc:.3f} · base beat-cost {te.y.mean():.1%} · base mean ret {te.ret.mean():+.2%}")
        print(cal.round(4).to_string())
    # Export the logistic model (simple to score live) with calibration from the holdout.
    m, s, auc = res["logit"]
    imp, sc, lr = m.named_steps["simpleimputer"], m.named_steps["standardscaler"], m.named_steps["logisticregression"]
    qs = [float(x) for x in np.quantile(s, np.linspace(0, 1, 11))]
    bands = []
    for i in range(10):
        k = (s >= qs[i]) & (s <= qs[i + 1])
        bands.append({"from": qs[i], "to": qs[i + 1], "beat_cost": round(float(te.y[k].mean()), 4), "mean_ret": round(float(te.ret[k].mean()), 4), "median_ret": round(float(te.ret[k].median()), 4), "crash_share": round(float((te.ret[k] <= -0.15).mean()), 4)})
    print("\nlogit weights:", sorted(zip(FEATS, [round(c, 3) for c in lr.coef_[0]]), key=lambda x: -abs(x[1])))
    if "--export" in sys.argv:
        json.dump({"trained": time.strftime("%Y-%m-%d"), "target": f"fast memecoin LP position return >= {COST:.0%} (beats a copy's cost)", "holdout_auc": round(auc, 3),
                   "holdout_base": {"beat_cost": round(float(te.y.mean()), 4), "mean_ret": round(float(te.ret.mean()), 4)}, "features": FEATS,
                   "median": [float(v) for v in imp.statistics_], "mu": [float(v) for v in sc.mean_], "sd": [float(v) for v in sc.scale_], "coef": [float(v) for v in lr.coef_[0]],
                   "intercept": float(lr.intercept_[0]), "bands": bands}, open(OUT, "w"), indent=1)
        print("wrote", OUT)


def export_net(paths):
    """The live model: LightGBM on 'net > 0' (return after a realistic copy cost: 0.3% + 2% of the token share), trained
    on ALL positions; quintile bands measured on list-like wallets in the time holdout (a model trained on the first
    75% only), so the bands Jev reads are out-of-sample."""
    from lightgbm import LGBMClassifier
    d = load(paths)
    f = featurize(d)
    f["net"] = f.ret - (0.003 + 0.02 * f.tok_share.fillna(0))
    f["y"] = (f.net > 0).astype(int)
    cut = np.quantile(f.t, 0.75)
    tr, te = f[f.t < cut], f[f.t >= cut]
    mk = lambda: LGBMClassifier(n_estimators=400, learning_rate=0.03, num_leaves=31, min_child_samples=200, subsample=0.8, subsample_freq=1, colsample_bytree=0.8, verbose=-1)
    s = mk().fit(tr[FEATS], tr.y).predict_proba(te[FEATS])[:, 1]
    ll = ((te.w_mean > 0.02) & (te.w_n_log >= math.log10(20)) & (te.w_fast_share <= 0.3)).to_numpy()
    L = te[ll].assign(s=s[ll])
    qs = [float(x) for x in np.quantile(L.s, np.linspace(0, 1, 6))]
    bands = []
    for i in range(5):
        k = (L.s >= qs[i]) & (L.s <= qs[i + 1])
        bands.append({"from": qs[i], "to": qs[i + 1], "positions": int(k.sum()), "win_after_cost": round(float((L.net[k] > 0).mean()), 3), "mean_after_cost": round(float(L.net[k].mean()), 4),
                      "median_after_cost": round(float(L.net[k].median()), 4), "crash_share": round(float((L.ret[k] <= -0.15).mean()), 3), "median_hold_min": round(float(60 * L.hold_h[k].median()), 1)})
    final = mk().fit(f[FEATS], f.y)
    out = {"trained": time.strftime("%Y-%m-%d"), "target": "copy nets > 0 after 0.3% + 2% of token share (fast memecoin LP position of a known wallet)",
           "holdout": {"from": time.strftime("%Y-%m-%d %H:%M", time.gmtime(cut)), "list_like_positions": int(ll.sum()), "auc_list_like": round(float(roc_auc_score(L.y, L.s)), 3)},
           "features": FEATS, "bands": bands, "model": final.booster_.dump_model(),
           # Parity check for the live evaluator (lp/copyquality.ts): feature rows (NaN as null) and LightGBM's own P.
           "test_vectors": [{"x": [None if (v != v) else float(v) for v in row], "p": float(pp)} for row, pp in zip(f[FEATS].tail(20).to_numpy(), final.predict_proba(f[FEATS].tail(20))[:, 1])]}
    json.dump(out, open(os.path.join("src", "dexter", "lp", "copyquality_model.json"), "w"))
    print(json.dumps({k: out[k] for k in ("holdout", "bands")}, indent=1))


if __name__ == "__main__" and "--export-net" in sys.argv:
    export_net([a for a in sys.argv[1:] if not a.startswith("--")])
elif __name__ == "__main__":
    main()
