"""
The 2h TRADE models (Pedro, 29 Sep: "a bot that apes in, reaps rewards and is out looking for the same setup").

Population: lab/tradepop.ts, one decision point per 15 min per coin in Pedro's universe, 5m GeckoTerminal closes.
Trade: enter at the close; exit at +TP (first close at/above) or -SL (first close at/below) or at 2h; minus COST.
Models: P(TP first) = the PUMP model, P(SL first) = the DUMP model, both on the same 5m features; expected value
EV = P_up*TP - P_dn*SL + (1 - P_up - P_dn)*mean_timeout_return - COST decides "ape or not".

Honesty rules:
  - the TP/SL pair is chosen on the DEV period (first 75% of time) only; the last 25% is scored once, at the end;
  - coin-grouped CV inside dev (no coin in both train and test);
  - results are money: mean trade return and trades/day when the bot only apes in the top slice of EV.

usage: uv run --with scikit-learn --with pandas --with lightgbm python src/dexter/lab/export_trade.py [--model lgbm]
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
OUT = os.path.join(os.getcwd(), "src", "dexter", "lp", "trade_model.json")
FEATS = ["r_5m", "r_15m", "r_30m", "r_1h", "r_2h", "r_6h", "r_24h", "vol_30m_vs_6h", "vol_1h_log", "usd_24h_log",
         "vol_spike_30m", "range_1h", "range_6h", "wick_1h", "green_vol_1h", "rv_1h", "rv_ratio", "pos_24h",
         "dd_24h_high", "up_24h_low", "dead_1h", "mcap_log"]
UPS, DNS = [5, 10, 20, 30, 50], [5, 10, 15, 20, 30]
COST = float(os.environ.get("COST", 0.02))  # round trip: swap fees + slippage on a $300k-20M memecoin (assumption)
MODEL = "lgbm" if "--model" in sys.argv and sys.argv[sys.argv.index("--model") + 1] == "lgbm" else "logit"
TOPS = [0.01, 0.05, 0.10, 0.20]


def trade(d, tp, sl):
    """Per-row outcome of the tp/sl/2h trade: +1 TP first, -1 SL first, 0 timeout; and the return after COST."""
    u, n = d[f"up{tp}"], d[f"dn{sl}"]
    up = u.notna() & (n.isna() | (u < n))
    dn = n.notna() & (u.isna() | (n < u))
    ret = np.where(up, tp / 100, np.where(dn, -sl / 100, d.ret_2h - 1)) - COST
    return np.where(up, 1, np.where(dn, -1, 0)), ret


def model():
    if MODEL == "lgbm":
        from lightgbm import LGBMClassifier
        return LGBMClassifier(n_estimators=300, learning_rate=0.03, num_leaves=15, min_child_samples=200, subsample=0.8, subsample_freq=1, colsample_bytree=0.8, verbose=-1)
    return make_pipeline(SimpleImputer(strategy="median"), StandardScaler(), LogisticRegression(C=0.1, max_iter=3000))


def fitp(Xtr, ytr, Xte):
    m = model().fit(Xtr, ytr)
    return m.predict_proba(Xte)[:, 1], m


def ev(pu, pd_, tp, sl, timeout_mean):
    return pu * tp / 100 - pd_ * sl / 100 + (1 - pu - pd_) * timeout_mean - COST


def slices(score, ret, days):
    o = np.argsort(-score); out = {"all": {"trades_per_day": round(len(ret) / days, 1), "mean_ret": round(float(ret.mean()), 4)}}
    for f in TOPS:
        k = max(1, int(len(ret) * f)); r = ret[o[:k]]
        out[f"top{int(f*100)}"] = {"trades_per_day": round(k / days, 1), "mean_ret": round(float(r.mean()), 4), "win_rate": round(float((r > 0).mean()), 3), "n": k}
    return out


def exit_min(d, tp, sl):
    """Minutes until the position is closed (TP, SL or the 2h timeout)."""
    u, n = d[f"up{tp}"].to_numpy(dtype=float), d[f"dn{sl}"].to_numpy(dtype=float)
    return np.fmin(np.fmin(np.nan_to_num(u, nan=120), np.nan_to_num(n, nan=120)), 120)


def bot(d, ev_, ret, tp, sl, thr):
    """The bot as it would run: ape when EV >= thr, ONE open position per coin, no re-entry until it exits.
    Signals 15 min apart on the same coin are one trade, not many."""
    ex = exit_min(d, tp, sl)
    busy = {}
    taken = []
    for i in np.argsort(d.t.to_numpy(), kind="stable"):
        if ev_[i] < thr:
            continue
        m, t = d.mint.iat[i], d.t.iat[i]
        if busy.get(m, -1) > t:
            continue
        busy[m] = t + ex[i] * 60
        taken.append(i)
    r = ret[taken] if taken else np.array([])
    days_ = max(1e-9, (d.t.max() - d.t.min()) / 86400)
    return {"trades": len(taken), "per_day": round(len(taken) / days_, 1), "coins": int(d.mint.iloc[taken].nunique()) if taken else 0,
            "mean_ret": round(float(r.mean()), 4) if len(r) else None, "win_rate": round(float((r > 0).mean()), 3) if len(r) else None,
            "total_ret_units": round(float(r.sum()), 2) if len(r) else 0.0}


def oof_ev(d, tp, sl):
    y, ret = trade(d, tp, sl)
    X, g = d[FEATS], d.mint.values
    pu, pdn = np.zeros(len(d)), np.zeros(len(d))
    for tr, te in GroupKFold(5).split(X, y, g):
        pu[te], _ = fitp(X.iloc[tr], (y[tr] == 1).astype(int), X.iloc[te])
        pdn[te], _ = fitp(X.iloc[tr], (y[tr] == -1).astype(int), X.iloc[te])
    tmean = float((d.ret_2h - 1)[y == 0].mean()) if (y == 0).any() else 0.0
    return ev(pu, pdn, tp, sl, tmean), ret, y, pu, pdn


def main():
    d = pd.read_csv(os.path.join(LAB, "tradepop.csv"))
    d = d.sort_values("t").reset_index(drop=True)
    cut = np.quantile(d.t, 0.75)
    dev, hold = d[d.t < cut].reset_index(drop=True), d[d.t >= cut].reset_index(drop=True)
    days = lambda x: max(1e-9, (x.t.max() - x.t.min()) / 86400)
    print(f"population {len(d)} rows, {d.mint.nunique()} coins, {time.strftime('%m-%d', time.gmtime(d.t.min()))} → {time.strftime('%m-%d', time.gmtime(d.t.max()))}; holdout from {time.strftime('%m-%d %H:%M', time.gmtime(cut))}; model {MODEL}; cost {COST:.0%}")

    # 1. Ape-everything baseline per TP/SL (dev only), and 2. the model's top-5% on dev (coin-grouped OOF).
    grid = []
    for tp in UPS:
        for sl in DNS:
            y, ret = trade(dev, tp, sl)
            e, r, _, _, _ = oof_ev(dev, tp, sl)
            s = slices(e, r, days(dev))
            grid.append({"tp": tp, "sl": sl, "p_tp_first": round(float((y == 1).mean()), 3), "p_sl_first": round(float((y == -1).mean()), 3), "base_ret": round(float(ret.mean()), 4), "top5_ret": s["top5"]["mean_ret"], "top10_ret": s["top10"]["mean_ret"]})
    g = pd.DataFrame(grid)
    print("\nDEV grid (mean return per trade after cost; base = ape everything, top5/top10 = ape only in the model's best slice):")
    print(g.to_string(index=False))
    best = g.sort_values("top5_ret", ascending=False).iloc[0]
    tp, sl = int(best.tp), int(best.sl)
    print(f"\nchosen on dev: TP +{tp}% / SL -{sl}% / out at 2h")

    # 3. Holdout, scored once: train on all of dev, score the last 25% of time.
    yd, _ = trade(dev, tp, sl)
    yh, rh = trade(hold, tp, sl)
    pu, mu = fitp(dev[FEATS], (yd == 1).astype(int), hold[FEATS])
    pdn, md = fitp(dev[FEATS], (yd == -1).astype(int), hold[FEATS])
    tmean = float((dev.ret_2h - 1)[yd == 0].mean())
    eh = ev(pu, pdn, tp, sl, tmean)
    hs = slices(eh, rh, days(hold))
    auc = lambda y, s: round(float(roc_auc_score(y, s)), 3) if 0 < y.mean() < 1 else None
    print(f"\nHOLDOUT ({hold.mint.nunique()} coins, {days(hold):.1f} days): pump AUC {auc((yh == 1).astype(int), pu)}, dump AUC {auc((yh == -1).astype(int), pdn)}")
    for k, v in hs.items():
        print(f"  {k:6} {v}")
    # The bot on holdout: thresholds fixed from DEV's out-of-fold EV distribution (no peeking at holdout).
    e_dev, _, _, _, _ = oof_ev(dev, tp, sl)
    print("\nBOT on holdout (1 position per coin, threshold from dev EV percentiles; total = sum of per-trade returns in position units):")
    bots = {}
    for pct in (80, 90, 95, 99):
        thr = float(np.percentile(e_dev, pct))
        bots[f"dev_top{100 - pct}"] = bot(hold, eh, rh, tp, sl, thr) | {"ev_threshold": round(thr, 4)}
        print(f"  EV ≥ dev p{pct} ({thr:+.4f}): {bots[f'dev_top{100 - pct}']}")
    bots["ape_everything"] = bot(hold, np.ones(len(hold)), rh, tp, sl, 0.5)
    print(f"  ape everything (1/coin):      {bots['ape_everything']}")
    # Calibration on holdout: does predicted EV rank realised returns?
    q = pd.qcut(eh, 10, labels=False, duplicates="drop")
    cal = pd.DataFrame({"q": q, "ev": eh, "ret": rh}).groupby("q").agg(pred_ev=("ev", "mean"), real_ret=("ret", "mean"), n=("ret", "size")).round(4)
    print("\nholdout by predicted-EV decile (9 = best):")
    print(cal.to_string())

    if "--dry" in sys.argv:
        return
    out = {"trained": time.strftime("%Y-%m-%d"), "model": MODEL, "tp": tp, "sl": sl, "horizon_min": 120, "cost": COST, "features": FEATS,
           "dev_grid": grid, "holdout": {"from": int(cut), "coins": int(hold.mint.nunique()), "days": round(days(hold), 1), "slices": hs,
           "bot": bots, "pump_auc": auc((yh == 1).astype(int), pu), "dump_auc": auc((yh == -1).astype(int), pdn)}, "timeout_mean": tmean}
    json.dump(out, open(OUT, "w"), indent=1)
    print(f"\nwrote {OUT} (metrics only; live scoring weights are exported once the numbers earn it)")


if __name__ == "__main__":
    main()
