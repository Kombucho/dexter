"""
ROUNDS: fit a pre-pump model on the full quiet-window population (data/lab/pop.csv, lab/pop.ts), measure lift
where it matters (top 0.5-10% of ALL windows, no reweighting), log every round, and let Jev judge.

Guard rails, because many rounds on ~100 pumps is how you fool yourself:
  dev      coin-grouped 5-fold CV on windows before the holdout cut. Every round is scored here.
  holdout  the latest 25% of confirmed pumps (by time) and every window from then on. The cut is written once
           to data/lab/holdout.json and never moves. Scored only with --final; every peek is counted in the log.
  forward  live scans (data/forward) are the last word; nothing here replaces them.
Lift intervals come from a coin bootstrap (resample coins, 90%), because windows of one coin are not independent.

usage: uv run --with lightgbm --with scikit-learn --with pandas python src/dexter/lab/rounds.py --round 5 \
         --model gbm [--universe "is_pump==1"] [--drop f1,f2] [--final] [--note "..."]
"""
import argparse, json, os, sys, time, urllib.request
import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import GroupKFold
from sklearn.metrics import roc_auc_score
from sklearn.preprocessing import StandardScaler
from sklearn.pipeline import make_pipeline
from sklearn.impute import SimpleImputer

LAB = os.path.join(os.getcwd(), "data", "lab")
TOPS = [0.005, 0.01, 0.02, 0.05, 0.10]
META = {"key", "mint", "zone_to", "y", "fwd", "tradeable"}


def load(pop, extra):
    df = pd.read_csv(os.path.join(LAB, pop))
    for f in extra or []:
        x = pd.read_csv(os.path.join(LAB, f))
        df = df.merge(x, on="key", how="left")
    return df


def holdout_cut(df, pop):
    # One locked cut per population file (universe 1 keeps its original holdout.json).
    p = os.path.join(LAB, "holdout.json" if pop == "pop.csv" else f"holdout_{pop.replace('.csv', '')}.json")
    if os.path.exists(p):
        return json.load(open(p))["cut"]
    t = np.sort(df.loc[df.y == 1, "zone_to"].values)
    cut = int(t[int(len(t) * 0.75)])
    json.dump({"cut": cut, "set_at": int(time.time()), "rule": "latest 25% of confirmed pumps and every window from then on"}, open(p, "w"))
    return cut


def make_model(kind, pos_weight):
    if kind == "logit":
        return make_pipeline(SimpleImputer(strategy="median"), StandardScaler(), LogisticRegression(C=0.1, class_weight={0: 1, 1: pos_weight}, max_iter=2000))
    import lightgbm as lgb
    return lgb.LGBMClassifier(n_estimators=300, learning_rate=0.03, num_leaves=15, min_child_samples=40, subsample=0.8, subsample_freq=1,
                              colsample_bytree=0.8, reg_lambda=5.0, scale_pos_weight=pos_weight, verbose=-1)


def lifts(y, s, groups, boot=300, seed=7):
    """Lift at each top fraction, point estimate + 90% coin-bootstrap interval."""
    y = np.asarray(y); s = np.asarray(s); groups = np.asarray(groups)
    base = y.mean()

    def at(yy, ss):
        order = np.argsort(-ss)
        out = []
        for f in TOPS:
            k = max(1, int(round(len(ss) * f)))
            prec = yy[order[:k]].mean()
            out.append(prec / max(yy.mean(), 1e-9))
        return out

    point = at(y, s)
    rng = np.random.default_rng(seed)
    coins = np.unique(groups)
    idx_by = {c: np.where(groups == c)[0] for c in coins}
    bs = []
    for _ in range(boot):
        pick = rng.choice(coins, len(coins), replace=True)
        ii = np.concatenate([idx_by[c] for c in pick])
        if y[ii].sum() == 0:
            continue
        bs.append(at(y[ii], s[ii]))
    bs = np.array(bs)
    res = []
    for j, f in enumerate(TOPS):
        k = max(1, int(round(len(s) * f)))
        order = np.argsort(-s)
        res.append({"top": f, "lift": round(point[j], 1), "lo90": round(float(np.percentile(bs[:, j], 5)), 1), "hi90": round(float(np.percentile(bs[:, j], 95)), 1),
                    "pumps_caught": int(y[order[:k]].sum()), "flagged": k})
    return {"base_rate": round(float(base), 5), "auc": round(float(roc_auc_score(y, s)), 3), "tops": res}


def jev(summary, history):
    key = None
    for line in open(os.path.join(os.getcwd(), ".env.local")):
        if line.startswith("JEV_API_KEY="):
            key = line.split("=", 1)[1].strip().strip('"')
    if not key:
        return None
    next_opts = {
        "new_candle_features": "Add candle-derived feature families (microstructure, volume profile, multi-scale compression) to stage 1.",
        "narrow_universe": "Restrict the universe to the sub-population where lift is highest (e.g. one launchpad, one mcap band, one age band).",
        "stage2_onchain": "Stage 1 is good enough as a filter: compute on-chain zone features (absorption, wallets, fingerprints) only on its top slice and fit stage 2 there.",
        "social_layer": "Add pump.fun callout features to the stage-1 population.",
        "model_capacity": "Change model capacity or regularisation (trees vs linear, depth, monotone constraints).",
        "relabel_target": "Change the target definition (horizon, multiple, confirmation) because the label is noisy.",
        "more_data": "The dev set is sample-starved: scale up coins before any more modelling.",
        "final_holdout": "Dev results are strong and stable: spend a holdout peek now.",
    }
    body = {"model": "typesafe/jev-1.13", "state": {"latest_round": summary, "history": history[-8:],
            "goal": "lift >= 12x (stretch 42x) at top 0.5-2% of ALL quiet windows, 90% coin-bootstrap lower bound >= 6x, confirmed on a locked time holdout, then forward"},
            "questions": {
                "evidence_sufficient": {"type": "noul", "instructions": "Is `latest_round` strong enough on the dev set to justify a holdout peek? Require the 90% lower bound of lift at some top fraction >= 6x with >= 10 pumps caught."},
                "overfit_risk": {"type": "noul", "instructions": "Given `history` (many configurations tried on the same dev pumps), is the latest dev lift likely inflated by selection across rounds?"},
                "next": {"type": "choice", "instructions": "What should the next round do to raise honest (holdout) lift the most?", "criteria": next_opts},
            }}
    req = urllib.request.Request("https://openrouter.ai/api/alpha/decisions", data=json.dumps(body).encode(),
                                 headers={"authorization": f"Bearer {key}", "content-type": "application/json", "x-title": "Dexter rounds"})
    try:
        j = json.load(urllib.request.urlopen(req, timeout=30))
        a = j["answers"]
        return {"evidence_sufficient": a["evidence_sufficient"].get("noul"), "overfit_risk": a["overfit_risk"].get("noul"),
                "next": a["next"].get("choice"), "next_probs": a["next"].get("probabilities"), "cost": j.get("usage", {}).get("cost")}
    except Exception as e:
        return {"error": str(e)[:200]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--round", required=True)
    ap.add_argument("--model", default="gbm", choices=["gbm", "logit"])
    ap.add_argument("--pop", default="pop.csv", help="population file in data/lab (pop.csv = universe 1, pop_u2.csv = outcome-blind graduates)")
    ap.add_argument("--universe", default="")
    ap.add_argument("--drop", default="", help="feature names or prefixes ending in _ (e.g. c2_)")
    ap.add_argument("--only", default="")
    ap.add_argument("--extra", default="", help="extra feature CSVs keyed by `key`, comma-separated")
    ap.add_argument("--unconfirmed", default="negative", choices=["negative", "exclude"], help="unconfirmed >=3x windows (y=-1)")
    ap.add_argument("--final", action="store_true")
    ap.add_argument("--no-jev", action="store_true")
    ap.add_argument("--note", default="")
    a = ap.parse_args()

    df = load(a.pop, [x for x in a.extra.split(",") if x])
    cut = holdout_cut(df[df.y >= 0], a.pop)
    df = df[df.y >= 0] if a.unconfirmed == "exclude" else df.assign(y=df.y.clip(lower=0))
    if a.universe == "tradeable":  # Pedro's universe, decided at zone end (pop.ts TRADEABLE)
        df = df[df.tradeable == 1]
    elif a.universe:
        df = df.query(a.universe)
    feats = [c for c in df.columns if c not in META]
    if a.only:
        feats = [f for f in feats if any(f.startswith(p) for p in a.only.split(","))]
    feats = [f for f in feats if not any(f == d or (d.endswith("_") and f.startswith(d)) for d in a.drop.split(",") if d)]
    dev = df[df.zone_to < cut].reset_index(drop=True)
    hold = df[df.zone_to >= cut].reset_index(drop=True)
    pw = (len(dev) - dev.y.sum()) / max(1, dev.y.sum())

    oof = np.zeros(len(dev))
    gkf = GroupKFold(n_splits=5)
    for tr, te in gkf.split(dev, dev.y, dev.mint):
        m = make_model(a.model, pw)
        m.fit(dev.loc[tr, feats], dev.y[tr])
        oof[te] = m.predict_proba(dev.loc[te, feats])[:, 1]
    res = {"round": a.round, "pop": a.pop, "t": int(time.time()), "model": a.model, "unconfirmed": a.unconfirmed, "universe": a.universe or "all", "features": feats, "note": a.note,
           "dev": {"windows": len(dev), "pumps": int(dev.y.sum()), "coins": int(dev.mint.nunique()), **lifts(dev.y, oof, dev.mint)}}

    # Stage-1 scores for stage 2 (lab/stage2.ts): out-of-fold on dev, so no window is scored by a model that saw it.
    pd.DataFrame({"key": dev.key, "mint": dev.mint, "zone_to": dev.zone_to, "y": dev.y, "s1": oof}).to_csv(os.path.join(LAB, f"scores_{a.round}.csv"), index=False)
    m = make_model(a.model, pw)
    m.fit(dev[feats], dev.y)
    if a.model == "gbm":
        imp = sorted(zip(feats, m.booster_.feature_importance("gain")), key=lambda x: -x[1])[:10]
        res["top_features"] = [[f, round(float(g), 1)] for f, g in imp]
    else:
        coef = m[-1].coef_[0]
        res["top_features"] = sorted([[f, round(float(c), 3)] for f, c in zip(feats, coef)], key=lambda x: -abs(x[1]))[:10]

    log = os.path.join(LAB, "rounds.jsonl")
    history = [json.loads(l) for l in open(log)] if os.path.exists(log) else []
    if a.final:
        peeks = sum(1 for h in history if h.get("holdout") and h.get("pop", "pop.csv") == a.pop) + 1
        hs = m.predict_proba(hold[feats])[:, 1]
        pd.DataFrame({"key": hold.key, "mint": hold.mint, "zone_to": hold.zone_to, "y": hold.y, "s1": hs}).to_csv(os.path.join(LAB, f"scores_{a.round}_holdout.csv"), index=False)
        res["holdout"] = {"windows": len(hold), "pumps": int(hold.y.sum()), "peek_number": peeks, **lifts(hold.y, hs, hold.mint)}

    print(f"ROUND {a.round} · {a.pop} · {a.model} · unconfirmed {a.unconfirmed} · universe {res['universe']} · {len(feats)} features {('· ' + a.note) if a.note else ''}")
    for part in ["dev", "holdout"]:
        if part not in res:
            continue
        r = res[part]
        print(f"  {part}: {r['windows']} windows · {r['pumps']} pumps · base {r['base_rate']*100:.3f}% · AUC {r['auc']}" + (f" · peek #{r['peek_number']}" if part == "holdout" else ""))
        for x in r["tops"]:
            print(f"    top {x['top']*100:>4.1f}%: lift {x['lift']:>5}x  (90% {x['lo90']}-{x['hi90']})  caught {x['pumps_caught']}/{r['pumps']} in {x['flagged']} flagged")
    print("  top features: " + " · ".join(f"{f} {g}" for f, g in res["top_features"][:6]))
    if not a.no_jev:
        compact = {k: v for k, v in res.items() if k not in ("features",)}
        res["jev"] = jev(compact, [{k: h.get(k) for k in ("round", "model", "universe", "note", "dev", "holdout")} for h in history])
        j = res["jev"] or {}
        if "error" in j or not j:
            print(f"  JEV: {j}")
        else:
            probs = " · ".join(f"{k} {v*100:.0f}%" for k, v in sorted((j.get('next_probs') or {}).items(), key=lambda x: -x[1])[:4])
            print(f"  JEV: evidence sufficient {j['evidence_sufficient']*100:.0f}% · overfit risk {j['overfit_risk']*100:.0f}% · next: {j['next']} ({probs})")
    with open(log, "a") as f:
        f.write(json.dumps(res) + "\n")


if __name__ == "__main__":
    main()
