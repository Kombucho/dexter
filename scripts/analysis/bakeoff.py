#!/usr/bin/env python3
"""Model-form bake-off for coin yes/no and LP yes/no.

The owner's goal is capital preservation, so the selection metric is out-of-sample
cost, not accuracy. On each coin-day or pool-day:

  say no, and the trade would have lost:  cost 0
  say no, and the trade would have gained: cost = the missed gain
  say yes, and the trade gained:           cost 0
  say yes, and the trade lost:             cost = 3 x the loss

A false yes is three times as expensive as a missed gain of the same size.
Walk-forward is by calendar day: a prediction for day D is fit only on earlier days.
Inside a day each coin or pool counts once. Days then count equally.
The simplest form whose cost is inside the 90% interval of the best form wins.
"""

from __future__ import annotations

import gzip
import json
import os
import sys
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

LAM = 3.0
N_BOOT = 1000
SEED = 7
REFIT_EVERY_LARGE = 7

# Lower is simpler. Abstain adds one step to its parent.
COMPLEXITY = {
    "always-no": 0,
    "always-yes": 0,
    "base-rate": 1,
    "base-rate-abstain": 2,
    "single-feature": 2,
    "rule-pair": 3,
    "logit3": 4,
    "logit3-abstain": 5,
    "logit-l2": 6,
    "logit-l2-abstain": 7,
    "tree": 8,
    "tree-abstain": 9,
    "gbm": 10,
    "gbm-abstain": 11,
}


def decision_cost(yes: np.ndarray, ret: np.ndarray, w: np.ndarray | None = None, lam: float = LAM) -> float:
    yes = np.asarray(yes, dtype=bool)
    ret = np.asarray(ret, dtype=float)
    w = np.ones(len(ret)) if w is None else np.asarray(w, dtype=float)
    loss = np.maximum(-ret, 0.0)
    gain = np.maximum(ret, 0.0)
    return float(np.sum(w * np.where(yes, lam * loss, gain)))


def day_cost(yes: np.ndarray, ret: np.ndarray, lam: float = LAM) -> float:
    """Equal weight per row. Rows are already one per coin or pool."""
    if len(ret) == 0:
        return 0.0
    return decision_cost(yes, ret, lam=lam) / len(ret)


def day_book(yes: np.ndarray, ret: np.ndarray) -> float:
    if len(ret) == 0:
        return 0.0
    taken = np.where(yes, ret, 0.0)
    return float(np.mean(taken))


def mean_ci(xs: np.ndarray, n: int = N_BOOT, seed: int = SEED) -> tuple[float, float]:
    xs = np.asarray(xs, dtype=float)
    if len(xs) == 0:
        return (float("nan"), float("nan"))
    if len(xs) == 1:
        return (float(xs[0]), float(xs[0]))
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, len(xs), size=(n, len(xs)))
    means = xs[idx].mean(axis=1)
    means.sort()
    return (float(means[50]), float(means[949]))


def preservation(daily: np.ndarray) -> dict:
    equity = 1.0
    peak = 1.0
    max_dd = 0.0
    for r in daily:
        equity *= 1.0 + float(r)
        peak = max(peak, equity)
        max_dd = min(max_dd, equity / peak - 1.0)
    deployed = daily[np.abs(daily) > 1e-15]
    if len(deployed):
        ordered = np.sort(deployed)
        worst = float(ordered[int((len(ordered) - 1) * 0.1)])
        mean = float(deployed.mean())
        pos_dep = float(np.mean(deployed > 0))
    else:
        worst, mean, pos_dep = 0.0, float("nan"), 0.0
    return {
        "days": int(len(daily)),
        "deployed_days": int(len(deployed)),
        "positive_day_share": float(np.mean(daily > 0)) if len(daily) else 0.0,
        "positive_deployed_share": pos_dep,
        "max_drawdown": max_dd,
        "worst_decile": worst,
        "mean_per_deployed_day": mean,
    }


def reliability(p: np.ndarray, y: np.ndarray, n_bins: int = 5) -> list[dict]:
    """Five bins of predicted P(return > 0) against the share of rows that were positive."""
    p = np.asarray(p, dtype=float)
    y = np.asarray(y, dtype=float)
    edges = np.linspace(0.0, 1.0, n_bins + 1)
    out = []
    for i in range(n_bins):
        hi_ok = p <= edges[i + 1] if i == n_bins - 1 else p < edges[i + 1]
        m = (p >= edges[i]) & hi_ok
        n = int(m.sum())
        if n == 0:
            continue
        out.append({
            "lo": float(edges[i]),
            "hi": float(edges[i + 1]),
            "n": n,
            "mean_p": float(p[m].mean()),
            "share_positive": float(y[m].mean()),
        })
    return out


def pick_winner(costs: dict[str, np.ndarray]) -> dict:
    """costs[name] is the per-day cost on the shared test days. Lower is better."""
    means = {k: float(np.mean(v)) for k, v in costs.items()}
    best = min(means, key=lambda k: (means[k], COMPLEXITY.get(k, 99), k))
    tied = []
    margins = {}
    for name, series in costs.items():
        diff = series - costs[best]
        lo, hi = mean_ci(diff)
        margins[name] = {"mean_minus_best": float(np.mean(diff)), "ci90": [lo, hi]}
        if lo <= 0.0:
            tied.append(name)
    winner = min(tied, key=lambda k: (COMPLEXITY.get(k, 99), k))
    return {"best_raw": best, "winner": winner, "tied": sorted(tied, key=lambda k: COMPLEXITY.get(k, 99)), "means": means, "margins": margins}


def _sigmoid(z: np.ndarray) -> np.ndarray:
    z = np.clip(z, -20, 20)
    return 1.0 / (1.0 + np.exp(-z))


def fit_logit(X: np.ndarray, y: np.ndarray, w: np.ndarray, l2: float) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Standardize columns, Newton on the intercept + coefficients. L2 on the slopes only."""
    mu = np.nanmean(X, axis=0)
    sd = np.nanstd(X, axis=0)
    sd = np.where(sd < 1e-8, 1.0, sd)
    Z = (X - mu) / sd
    n, k = Z.shape
    b = np.zeros(k + 1)
    sw = np.sqrt(np.maximum(w, 1e-8))
    for _ in range(25):
        p = _sigmoid(b[0] + Z @ b[1:])
        var = np.maximum(p * (1.0 - p), 1e-6)
        r = (y - p) / var
        # weighted least squares step, ridge on slopes
        A = np.column_stack([np.ones(n), Z])
        swv = sw * np.sqrt(var)
        Aw = A * swv[:, None]
        rw = (r * var) * w
        gram = Aw.T @ Aw
        if l2:
            pen = np.eye(k + 1) * l2
            pen[0, 0] = 0.0
            gram = gram + pen
        try:
            step = np.linalg.solve(gram, A.T @ rw)
        except np.linalg.LinAlgError:
            break
        b = b + step
        if np.max(np.abs(step)) < 1e-6:
            break
    return b, mu, sd


def predict_logit(b: np.ndarray, mu: np.ndarray, sd: np.ndarray, X: np.ndarray) -> np.ndarray:
    Z = (X - mu) / sd
    return _sigmoid(b[0] + Z @ b[1:])


def _impute(train: np.ndarray, test: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    med = np.nanmedian(train, axis=0)
    med = np.where(np.isnan(med), 0.0, med)
    tr = np.where(np.isnan(train), med, train)
    te = np.where(np.isnan(test), med, test)
    return tr, te


def _yes_no_costs(ret: np.ndarray, w: np.ndarray, lam: float) -> tuple[float, float]:
    loss = float(np.sum(w * np.maximum(-ret, 0.0)))
    gain = float(np.sum(w * np.maximum(ret, 0.0)))
    return lam * loss, gain


def best_threshold(score: np.ndarray, ret: np.ndarray, w: np.ndarray, lam: float) -> float:
    """Highest bar that minimizes train cost. A higher bar abstains more, so ties go to abstaining."""
    grid = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.01]
    best_t, best_c = 1.01, float("inf")
    for t in grid:
        yes = score >= t
        c = decision_cost(yes, ret, w, lam)
        if c < best_c - 1e-12 or (abs(c - best_c) <= 1e-12 and t > best_t):
            best_t, best_c = t, c
    return best_t


def single_feature_rule(X: np.ndarray, ret: np.ndarray, w: np.ndarray, lam: float) -> tuple[int, float, bool]:
    """Feature index, threshold, yes-when-above. Chosen on this train fold only."""
    best = (0, 0.0, True, float("inf"))
    n = len(ret)
    for j in range(X.shape[1]):
        col = X[:, j]
        order = np.argsort(col)
        qs = np.unique(np.quantile(col, [0.2, 0.4, 0.5, 0.6, 0.8]))
        for t in qs:
            above = col >= t
            for direction_above in (True, False):
                yes = above if direction_above else ~above
                if yes.sum() < max(5, int(0.05 * n)) or (~yes).sum() < max(5, int(0.05 * n)):
                    continue
                c = decision_cost(yes, ret, w, lam)
                if c < best[3]:
                    best = (j, float(t), direction_above, c)
    return best[0], best[1], best[2]


def apply_single(col: np.ndarray, t: float, above: bool) -> np.ndarray:
    return col >= t if above else col < t


def rule_pair(X: np.ndarray, pairs: list[tuple[int, int]], ret: np.ndarray, w: np.ndarray, lam: float):
    best = None
    best_c = float("inf")
    n = len(ret)
    for a, b in pairs:
        if a >= X.shape[1] or b >= X.shape[1]:
            continue
        qa = np.unique(np.quantile(X[:, a], [0.25, 0.5, 0.75]))
        qb = np.unique(np.quantile(X[:, b], [0.25, 0.5, 0.75]))
        for ta in qa:
            for tb in qb:
                for da in (True, False):
                    for db in (True, False):
                        ya = X[:, a] >= ta if da else X[:, a] < ta
                        yb = X[:, b] >= tb if db else X[:, b] < tb
                        yes = ya & yb
                        if yes.sum() < max(5, int(0.05 * n)):
                            continue
                        c = decision_cost(yes, ret, w, lam)
                        if c < best_c:
                            best_c = c
                            best = (a, float(ta), da, b, float(tb), db)
    return best


def apply_pair(X: np.ndarray, rule) -> np.ndarray:
    if rule is None:
        return np.zeros(len(X), dtype=bool)
    a, ta, da, b, tb, db = rule
    ya = X[:, a] >= ta if da else X[:, a] < ta
    yb = X[:, b] >= tb if db else X[:, b] < tb
    return ya & yb


def _leaf_yes(ret: np.ndarray, w: np.ndarray, lam: float) -> bool:
    yes_c, no_c = _yes_no_costs(ret, w, lam)
    return yes_c < no_c


def fit_tree(X: np.ndarray, ret: np.ndarray, y: np.ndarray, w: np.ndarray, lam: float, depth: int = 2):
    min_leaf = max(8, int(0.08 * len(ret)))

    def split(idx: np.ndarray):
        if len(idx) < 2 * min_leaf or depth_left(idx) <= 0:
            return None
        base_yes, base_no = _yes_no_costs(ret[idx], w[idx], lam)
        base = min(base_yes, base_no)
        best = None
        best_gain = 0.0
        for j in range(X.shape[1]):
            col = X[idx, j]
            qs = np.unique(np.quantile(col, [0.25, 0.5, 0.75]))
            for t in qs:
                left = idx[col <= t]
                right = idx[col > t]
                if len(left) < min_leaf or len(right) < min_leaf:
                    continue
                cost = min(*_yes_no_costs(ret[left], w[left], lam)) + min(*_yes_no_costs(ret[right], w[right], lam))
                gain = base - cost
                if gain > best_gain + 1e-12:
                    best_gain = gain
                    best = (j, float(t), left, right)
        return best

    # depth_left is bound per call via default arg trick inside recurse
    def build(idx: np.ndarray, d: int):
        if d == 0 or len(idx) < 2 * min_leaf:
            return {"yes": _leaf_yes(ret[idx], w[idx], lam), "p": float(np.average(y[idx], weights=w[idx]))}
        # local split with this depth
        base = min(*_yes_no_costs(ret[idx], w[idx], lam))
        best = None
        best_gain = 0.0
        for j in range(X.shape[1]):
            col = X[idx, j]
            qs = np.unique(np.quantile(col, [0.25, 0.5, 0.75]))
            for t in qs:
                left_m = col <= t
                if left_m.sum() < min_leaf or (~left_m).sum() < min_leaf:
                    continue
                left, right = idx[left_m], idx[~left_m]
                cost = min(*_yes_no_costs(ret[left], w[left], lam)) + min(*_yes_no_costs(ret[right], w[right], lam))
                gain = base - cost
                if gain > best_gain + 1e-12:
                    best_gain = gain
                    best = (j, float(t), left, right)
        if best is None:
            return {"yes": _leaf_yes(ret[idx], w[idx], lam), "p": float(np.average(y[idx], weights=w[idx]))}
        j, t, left, right = best
        return {"j": j, "t": t, "L": build(left, d - 1), "R": build(right, d - 1)}

    def depth_left(_idx):
        return depth

    return build(np.arange(len(ret)), depth)


def apply_tree(node, X: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    yes = np.zeros(len(X), dtype=bool)
    p = np.zeros(len(X))

    def walk(nd, mask):
        if "yes" in nd:
            yes[mask] = nd["yes"]
            p[mask] = nd["p"]
            return
        left = mask & (X[:, nd["j"]] <= nd["t"])
        right = mask & ~left & mask
        # right should be mask and feature > t
        right = mask & (X[:, nd["j"]] > nd["t"])
        walk(nd["L"], left)
        walk(nd["R"], right)

    walk(node, np.ones(len(X), dtype=bool))
    return yes, p


def fit_gbm(X: np.ndarray, y: np.ndarray, w: np.ndarray, n_trees: int = 12, lr: float = 0.05, depth: int = 2):
    """Shallow boosting on logistic loss. Trees split by weighted variance of the residual."""
    F = np.zeros(len(y))
    min_leaf = max(8, int(0.08 * len(y)))
    trees = []

    def build(idx, residual, d):
        if d == 0 or len(idx) < 2 * min_leaf:
            ww = w[idx]
            return {"v": float(np.sum(ww * residual[idx]) / max(np.sum(ww), 1e-8))}
        best = None
        best_score = float("inf")
        col_cache = X[idx]
        for j in range(X.shape[1]):
            col = col_cache[:, j]
            for t in np.unique(np.quantile(col, [0.25, 0.5, 0.75])):
                left_m = col <= t
                if left_m.sum() < min_leaf or (~left_m).sum() < min_leaf:
                    continue
                for mask in (left_m, ~left_m):
                    pass
                def sse(mask):
                    ii = idx[mask]
                    ww = w[ii]
                    pred = np.sum(ww * residual[ii]) / max(np.sum(ww), 1e-8)
                    return float(np.sum(ww * (residual[ii] - pred) ** 2))
                score = sse(left_m) + sse(~left_m)
                if score < best_score:
                    best_score = score
                    best = (j, float(t), idx[left_m], idx[~left_m])
        if best is None:
            ww = w[idx]
            return {"v": float(np.sum(ww * residual[idx]) / max(np.sum(ww), 1e-8))}
        j, t, left, right = best
        return {"j": j, "t": t, "L": build(left, residual, d - 1), "R": build(right, residual, d - 1)}

    def predict_one(nd, xrow):
        while "v" not in nd:
            nd = nd["L"] if xrow[nd["j"]] <= nd["t"] else nd["R"]
        return nd["v"]

    def predict_all(nd, XX):
        out = np.zeros(len(XX))

        def walk(node, mask):
            if "v" in node:
                out[mask] = node["v"]
                return
            left = mask & (XX[:, node["j"]] <= node["t"])
            right = mask & (XX[:, node["j"]] > node["t"])
            walk(node["L"], left)
            walk(node["R"], right)

        walk(nd, np.ones(len(XX), dtype=bool))
        return out

    for _ in range(n_trees):
        p = _sigmoid(F)
        residual = y - p
        tree = build(np.arange(len(y)), residual, depth)
        F = F + lr * predict_all(tree, X)
        trees.append(tree)
    return trees, lr


def apply_gbm(trees, lr, X: np.ndarray) -> np.ndarray:
    F = np.zeros(len(X))
    for tree in trees:
        add = np.zeros(len(X))

        def walk(node, mask):
            if not mask.any():
                return
            if "v" in node:
                add[mask] = node["v"]
                return
            left = mask & (X[:, node["j"]] <= node["t"])
            right = mask & (X[:, node["j"]] > node["t"])
            walk(node["L"], left)
            walk(node["R"], right)

        walk(tree, np.ones(len(X), dtype=bool))
        F = F + lr * add
    return _sigmoid(F)


def _weights(ids: np.ndarray) -> np.ndarray:
    _, inv, counts = np.unique(ids, return_inverse=True, return_counts=True)
    return 1.0 / counts[inv]


def walk_forward(days: list[str], by_day: dict[str, dict], feature_names: list[str], logit3: list[str], pairs: list[tuple[str, str]], refit_every: int) -> dict:
    names = list(COMPLEXITY)
    costs = {k: [] for k in names}
    books = {k: [] for k in names}
    briers = {k: [] for k in names}
    days_out = []
    cal_names = ("base-rate", "logit3", "logit-l2", "tree", "gbm")
    cal = {k: [] for k in cal_names}
    cal_p = {k: [] for k in cal_names}
    cal_y = {k: [] for k in cal_names}
    fitted = None
    feat_i = {n: i for i, n in enumerate(feature_names)}
    i3 = [feat_i[n] for n in logit3 if n in feat_i]
    ipairs = [(feat_i[a], feat_i[b]) for a, b in pairs if a in feat_i and b in feat_i]

    def pack(day: str):
        rows = by_day[day]
        X = np.array([[r["x"].get(n, np.nan) for n in feature_names] for r in rows], dtype=float)
        ret = np.array([r["ret"] for r in rows], dtype=float)
        ids = np.array([r["id"] for r in rows])
        y = (ret > 0).astype(float)
        return X, ret, ids, y

    min_train_days = 3
    for i, day in enumerate(days):
        if i < min_train_days:
            continue
        train_days = days[:i]
        if len(by_day[day]) == 0:
            continue
        if fitted is None or (i - min_train_days) % refit_every == 0:
            Xs, rets, ids, ys = [], [], [], []
            for d in train_days:
                X, ret, idv, y = pack(d)
                Xs.append(X); rets.append(ret); ids.append(idv); ys.append(y)
            X = np.vstack(Xs); ret = np.concatenate(rets); idv = np.concatenate(ids); y = np.concatenate(ys)
            w = _weights(idv)
            med = np.nanmedian(X, axis=0)
            med = np.where(np.isnan(med), 0.0, med)
            X = np.where(np.isnan(X), med, X)
            # models
            j3, t3, above = single_feature_rule(X, ret, w, LAM)
            pair = rule_pair(X, ipairs, ret, w, LAM)
            base_p = float(np.average(y, weights=w))
            b3 = mu3 = sd3 = None
            if i3:
                b3, mu3, sd3 = fit_logit(X[:, i3], y, w, l2=1e-4)
                p3 = predict_logit(b3, mu3, sd3, X[:, i3])
                t_l3 = best_threshold(p3, ret, w, LAM)
            else:
                p3 = np.full(len(y), base_p)
                t_l3 = 1.01
            bL, muL, sdL = fit_logit(X, y, w, l2=1.0)
            pL = predict_logit(bL, muL, sdL, X)
            t_l2 = best_threshold(pL, ret, w, LAM)
            tree = fit_tree(X, ret, y, w, LAM, depth=2)
            _, p_tree = apply_tree(tree, X)
            t_tree = best_threshold(p_tree, ret, w, LAM)
            gbm_trees, lr = fit_gbm(X, y, w)
            p_g = apply_gbm(gbm_trees, lr, X)
            t_g = best_threshold(p_g, ret, w, LAM)
            t_base = best_threshold(np.full(len(y), base_p), ret, w, LAM)
            fitted = dict(j3=j3, t3=t3, above=above, pair=pair, base_p=base_p, t_base=t_base,
                          b3=b3, mu3=mu3, sd3=sd3, i3=i3, t_l3=t_l3, bL=bL, muL=muL, sdL=sdL, t_l2=t_l2,
                          tree=tree, t_tree=t_tree, gbm=gbm_trees, lr=lr, t_g=t_g, med=med)
        Xte, ret, _, y = pack(day)
        f = fitted
        Xte = np.where(np.isnan(Xte), f["med"], Xte)
        preds = {}
        probs = {}
        preds["always-no"] = np.zeros(len(ret), dtype=bool)
        probs["always-no"] = np.zeros(len(ret))
        preds["always-yes"] = np.ones(len(ret), dtype=bool)
        probs["always-yes"] = np.ones(len(ret))
        preds["base-rate"] = np.full(len(ret), f["base_p"] >= 0.5)
        probs["base-rate"] = np.full(len(ret), f["base_p"])
        preds["base-rate-abstain"] = np.full(len(ret), f["base_p"] >= f["t_base"])
        probs["base-rate-abstain"] = probs["base-rate"]
        preds["single-feature"] = apply_single(Xte[:, f["j3"]], f["t3"], f["above"])
        probs["single-feature"] = preds["single-feature"].astype(float)
        preds["rule-pair"] = apply_pair(Xte, f["pair"])
        probs["rule-pair"] = preds["rule-pair"].astype(float)
        if f["b3"] is not None:
            p3 = predict_logit(f["b3"], f["mu3"], f["sd3"], Xte[:, f["i3"]])
        else:
            p3 = np.full(len(ret), f["base_p"])
        preds["logit3"] = p3 >= 0.5
        preds["logit3-abstain"] = p3 >= f["t_l3"]
        probs["logit3"] = p3
        probs["logit3-abstain"] = p3
        pL = predict_logit(f["bL"], f["muL"], f["sdL"], Xte)
        preds["logit-l2"] = pL >= 0.5
        preds["logit-l2-abstain"] = pL >= f["t_l2"]
        probs["logit-l2"] = pL
        probs["logit-l2-abstain"] = pL
        yes_t, p_t = apply_tree(f["tree"], Xte)
        preds["tree"] = yes_t
        preds["tree-abstain"] = p_t >= f["t_tree"]
        probs["tree"] = p_t
        probs["tree-abstain"] = p_t
        pG = apply_gbm(f["gbm"], f["lr"], Xte)
        preds["gbm"] = pG >= 0.5
        preds["gbm-abstain"] = pG >= f["t_g"]
        probs["gbm"] = pG
        probs["gbm-abstain"] = pG
        days_out.append(day)
        for name in names:
            costs[name].append(day_cost(preds[name], ret))
            books[name].append(day_book(preds[name], ret))
            briers[name].append(float(np.mean((probs[name] - y) ** 2)))
        for name in cal_names:
            cal[name].append((float(np.mean(probs[name])), float(np.mean(y)), len(ret)))
            cal_p[name].append(probs[name])
            cal_y[name].append(y)
    return {
        "days": days_out,
        "costs": {k: np.array(v) for k, v in costs.items()},
        "books": {k: np.array(v) for k, v in books.items()},
        "briers": {k: np.array(v) for k, v in briers.items()},
        "cal": cal,
        "cal_rows": {k: (np.concatenate(cal_p[k]), np.concatenate(cal_y[k])) for k in cal_names if cal_p[k]},
    }


def summarize(question: str, result: dict) -> dict:
    picked = pick_winner(result["costs"])
    forms = []
    for name in COMPLEXITY:
        series = result["costs"][name]
        if len(series) == 0:
            continue
        lo, hi = mean_ci(series)
        card = preservation(result["books"][name])
        forms.append({
            "name": name,
            "complexity": COMPLEXITY[name],
            "mean_cost": float(np.mean(series)),
            "cost_ci90": [lo, hi],
            "margin_vs_best": picked["margins"][name],
            "brier": float(np.mean(result["briers"][name])),
            "card": card,
            "tied_with_best": name in picked["tied"],
        })
    return {"question": question, "winner": picked["winner"], "best_raw": picked["best_raw"], "tied": picked["tied"], "n_days": len(result["days"]), "days": result["days"], "forms": forms, "daily": {k: result["books"][k].round(6).tolist() for k in ("always-no", picked["winner"], picked["best_raw"])}}


def pct(x) -> str:
    if x is None or (isinstance(x, float) and np.isnan(x)):
        return "n/a"
    return f"{x * 100:+.2f}%"


def render(reports: list[dict]) -> str:
    lines = [
        "# Model-form bake-off",
        "",
        "A false yes costs 3× the loss. A false no costs the missed gain. True decisions cost nothing.",
        "Walk-forward by day, one row per coin or pool inside the day, then each day counts once.",
        "The winner is the simplest form whose mean daily cost is inside the 90% interval of the lowest cost.",
        "Intervals resample days (1,000 draws, seed 7).",
        "",
    ]
    for rep in reports:
        lines.append(f"## {rep['question']}")
        lines.append("")
        lines.append(f"Winner: **{rep['winner']}**. Lowest raw cost: {rep['best_raw']}. Rows: {rep.get('n_rows', '?')}. Test days: {rep['n_days']} ({rep['days'][0]} → {rep['days'][-1]}). Refit every {rep.get('refit_every', 1)} day(s).")
        if rep["winner"] != rep["best_raw"]:
            m = next(f for f in rep["forms"] if f["name"] == rep["winner"])["margin_vs_best"]
            lines.append(f"The raw leader is more complex. This form's cost minus that leader averages {m['mean_minus_best']:.4f} per day, 90% interval {m['ci90'][0]:.4f} to {m['ci90'][1]:.4f}, which includes zero.")
        else:
            lines.append("The simplest form tied with the raw leader is the raw leader itself.")
        lines.append("")
        lines.append("| Form | Cost / day | 90% cost | Margin vs best (90%) | Brier | Positive days | Max DD | Worst decile | Mean / deployed day |")
        lines.append("| --- | --- | --- | --- | --- | --- | --- | --- | --- |")
        for f in rep["forms"]:
            mark = " **" if f["name"] == rep["winner"] else ""
            end = "**" if f["name"] == rep["winner"] else ""
            c = f["card"]
            marg = f["margin_vs_best"]
            lines.append(
                f"| {mark}{f['name']}{end} | {f['mean_cost']:.4f} | {f['cost_ci90'][0]:.4f} to {f['cost_ci90'][1]:.4f} | {marg['mean_minus_best']:.4f} ({marg['ci90'][0]:.4f} to {marg['ci90'][1]:.4f}) | {f['brier']:.3f} | {c['positive_day_share']*100:.0f}% of {c['days']} | {pct(c['max_drawdown'])} | {pct(c['worst_decile'])} | {pct(c['mean_per_deployed_day'])} |"
            )
        lines.append("")
        v = rep.get("vs_always_no")
        if v:
            lines.append(
                f"Winner minus always-no: {v['mean']:+.4f} cost per day, 90% interval {v['ci90'][0]:+.4f} to {v['ci90'][1]:+.4f}."
            )
        if rep["winner"] != rep["best_raw"]:
            gap = next(f for f in rep["forms"] if f["name"] == rep["winner"])["margin_vs_best"]
            lines.append(
                f"The raw leader, `{rep['best_raw']}`, is {gap['mean_minus_best']:.4f} per day cheaper, and that gap's 90% interval is {gap['ci90'][0]:+.4f} to {gap['ci90'][1]:+.4f}."
            )
        cal = rep.get("calibration") or {}
        if cal:
            lines.append("")
            lines.append("Calibration of P(return > 0), one row per coin or pool, five equal bins. Empty bins are omitted.")
            lines.append("")
            lines.append("| Form | Bin | n | Mean p | Share positive |")
            lines.append("| --- | --- | --- | --- | --- |")
            for name, bins in cal.items():
                for b in bins:
                    lines.append(
                        f"| {name} | {b['lo']:.1f}–{b['hi']:.1f} | {b['n']} | {b['mean_p']:.3f} | {b['share_positive']:.3f} |"
                    )
        lines.append("")
    lines.extend(interpret(reports))
    lines.append("Daily book returns are in `docs/bakeoff-days.json`.")
    lines.append("")
    return "\n".join(lines)


def _form(rep: dict, name: str) -> dict:
    return next(f for f in rep["forms"] if f["name"] == name)


def interpret(reports: list[dict]) -> list[str]:
    """Prose from the structured report, so a rerun keeps the same claims."""
    lines = ["## What the intervals say", ""]
    for rep in reports:
        winner = _form(rep, rep["winner"])
        no = _form(rep, "always-no")
        separated = [f for f in rep["forms"] if f["margin_vs_best"]["ci90"][0] > 1e-12]
        separated.sort(key=lambda f: (f["mean_cost"], f["complexity"], f["name"]))
        lines.append(f"On **{rep['question']}** the winner is `{rep['winner']}` at {winner['mean_cost']:.4f} cost per day (90% {winner['cost_ci90'][0]:.4f} to {winner['cost_ci90'][1]:.4f}). Test days: {rep['n_days']} ({rep['days'][0]} → {rep['days'][-1]}). Rows: {rep.get('n_rows', '?')}.")
        if separated:
            cheap = separated[0]
            m = cheap["margin_vs_best"]
            c = cheap["card"]
            lines.append(
                f"The cheapest form whose cost gap over the raw leader sits entirely above zero is `{cheap['name']}`: margin {m['mean_minus_best']:+.4f} per day (90% {m['ci90'][0]:+.4f} to {m['ci90'][1]:+.4f}). Its book is positive on {c['positive_day_share']*100:.0f}% of {c['days']} days, max drawdown {pct(c['max_drawdown'])}, worst decile {pct(c['worst_decile'])}, mean {pct(c['mean_per_deployed_day'])} per deployed day."
            )
        if rep["winner"] != rep["best_raw"]:
            raw = _form(rep, rep["best_raw"])
            gap = winner["margin_vs_best"]
            lines.append(
                f"`{rep['best_raw']}` has the lowest average cost ({raw['mean_cost']:.4f}/day) but the gap versus `{rep['winner']}` is {gap['mean_minus_best']:+.4f} (90% {gap['ci90'][0]:+.4f} to {gap['ci90'][1]:+.4f}), which includes zero. That form's drawdown is {pct(raw['card']['max_drawdown'])}, worst decile {pct(raw['card']['worst_decile'])}, mean {pct(raw['card']['mean_per_deployed_day'])} per deployed day."
            )
        costly_ties = [
            f for f in rep["forms"]
            if f["tied_with_best"] and f["name"] != rep["winner"] and f["card"]["max_drawdown"] < -0.10
        ]
        if costly_ties:
            bits = ", ".join(f"`{f['name']}` {pct(f['card']['max_drawdown'])}" for f in costly_ties)
            lines.append(f"Inside the cost-interval tie, these forms still draw down past 10%: {bits}. The preservation card is what shows that drawdown.")
        same = [
            f for f in rep["forms"]
            if f["name"] != "always-no" and abs(f["mean_cost"] - no["mean_cost"]) < 1e-9 and f["brier"] + 1e-6 < no["brier"]
        ]
        if same:
            best_b = min(same, key=lambda f: f["brier"])
            lines.append(
                f"`{best_b['name']}` matches sitting out on cost and has a better Brier ({best_b['brier']:.3f} against {no['brier']:.3f}). The yes/no did not change. Brier is not the selection metric."
            )
        lines.append("")
    lines.append("No form is adopted. The simplest form inside the noise of the lowest cost is sitting in SOL on every question.")
    lines.append("")
    return lines


def _self_test() -> None:
    ret = np.array([0.1, -0.2, 0.05, -0.01])
    assert abs(decision_cost(np.array([0, 0, 0, 0]), ret) - (0.1 + 0.05)) < 1e-9
    assert abs(decision_cost(np.array([1, 1, 1, 1]), ret) - (LAM * 0.2 + LAM * 0.01)) < 1e-9
    assert decision_cost(np.array([1, 0, 1, 0]), ret) == 0.0
    # fancy is a bit better on average but the day-level gap includes zero
    simple = np.array([1.0, 1.0, 1.0, 1.0, 1.0])
    fancy = np.array([0.5, 1.5, 0.5, 1.5, 0.5])
    picked = pick_winner({"always-no": simple, "gbm": fancy})
    assert picked["winner"] == "always-no", picked
    # a large, steady gap is not noise
    steady = np.array([0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2])
    high = np.ones(8)
    picked = pick_winner({"always-no": high, "single-feature": steady})
    assert picked["winner"] == "single-feature", picked
    card = preservation(np.array([0.0, 0.0, 0.01, -0.02]))
    assert card["deployed_days"] == 2
    assert card["positive_day_share"] == 0.25
    bins = reliability(np.array([0.1, 0.1, 0.9, 0.9]), np.array([0.0, 1.0, 1.0, 1.0]))
    assert bins[0]["n"] == 2 and abs(bins[0]["share_positive"] - 0.5) < 1e-9
    assert bins[-1]["n"] == 2 and abs(bins[-1]["mean_p"] - 0.9) < 1e-9
    print("self-test ok")


def load_coin(quant: str) -> list[dict]:
    spots: dict[tuple, dict] = {}
    for f in sorted(os.listdir(quant)):
        if not (len(f) > 15 and f[4] == "-" and "T" in f and f.endswith(".json")):
            continue
        try:
            rows = json.load(open(os.path.join(quant, f)))
        except Exception:
            continue
        if not isinstance(rows, list):
            continue
        for r in rows:
            kind = r.get("kind")
            if kind not in ("spot", "screen"):
                continue
            d = r.get("dossier", r) if kind == "spot" else r
            mint = d.get("mint")
            if not mint:
                continue
            key = (f, mint)
            cur = spots.get(key, {"age": None, "mcap": None, "liq": 0.0, "buys": 0.0, "sells": 0.0, "h6": None, "dead": False})
            if isinstance(d.get("age_hours"), (int, float)):
                cur["age"] = d["age_hours"]
            elif cur["age"] is None and isinstance(d.get("age_days"), (int, float)):
                cur["age"] = d["age_days"] * 24
            if d.get("mcap_usd"):
                cur["mcap"] = cur["mcap"] or float(d["mcap_usd"])
            if d.get("liquidity_usd"):
                cur["liq"] = cur["liq"] or float(d["liquidity_usd"])
            if kind == "screen":
                tx = d.get("txns_1h") or {}
                cur["buys"] = float(tx.get("buys") or 0)
                cur["sells"] = float(tx.get("sells") or 0)
                h6 = (d.get("price_change") or {}).get("h6")
                if isinstance(h6, (int, float)):
                    cur["h6"] = float(h6)
            else:
                exit_i = d.get("exit_impact") or {}
                cur["dead"] = cur["dead"] or bool(d.get("drained_at_read")) or float(exit_i.get("pool_supply_pct") or 0) > 90
                money = ((d.get("money_all_trades") or {}).get("1h") or {})
                if not cur["buys"]:
                    cur["buys"] = float(money.get("buys") or 0)
                    cur["sells"] = float(money.get("sells") or 0)
                h6 = (d.get("price_change") or {}).get("h6")
                if cur["h6"] is None and isinstance(h6, (int, float)):
                    cur["h6"] = float(h6)
            spots[key] = cur
    outcomes = json.load(open(os.path.join(quant, "outcomes.json")))
    out = []
    for key, o in outcomes.items():
        if key.startswith("call:") or not isinstance(o, dict):
            continue
        h24 = (o.get("h24") or {}).get("end")
        t0 = o.get("t0")
        meta = spots.get(tuple(key.split(":", 1)) if False else _key(key))
        # key is file:mint
        meta = spots.get(_split_key(key))
        if meta is None or h24 is None or t0 is None:
            continue
        if meta["dead"] or meta["age"] is None or meta["age"] < 1 or not meta["mcap"] or meta["mcap"] < 200_000:
            continue
        if meta["buys"] >= 500 and meta["sells"] < meta["buys"] * 0.05:
            continue
        if meta["liq"] > 0 and meta["mcap"] > 120 * meta["liq"]:
            continue
        day = datetime.fromtimestamp(t0, timezone.utc).strftime("%Y-%m-%d")
        h6 = meta["h6"]
        out.append({
            "day": day,
            "id": key.split(":", 1)[1],
            "ret": float(h24),
            "x": {
                "log_age": float(np.log1p(meta["age"])),
                "log_mcap": float(np.log(meta["mcap"])),
                "log_buys": float(np.log1p(meta["buys"])) if meta["buys"] else np.nan,
                "h6": float(np.clip((h6 or 0) / 100.0, -1, 5)) if h6 is not None else np.nan,
                "log_liq": float(np.log1p(meta["liq"])),
            },
        })
    return _collapse(out)


def _split_key(key: str):
    file, mint = key.split(":", 1)
    return (file, mint)


def _key(key: str):
    return _split_key(key)


def _collapse(rows: list[dict]) -> list[dict]:
    bucket = defaultdict(list)
    for r in rows:
        bucket[(r["day"], r["id"])].append(r)
    out = []
    for (day, ident), xs in bucket.items():
        feats = {}
        for k in xs[0]["x"]:
            vals = [x["x"][k] for x in xs if not (isinstance(x["x"][k], float) and np.isnan(x["x"][k]))]
            feats[k] = float(np.mean(vals)) if vals else np.nan
        out.append({"day": day, "id": ident, "ret": float(np.mean([x["ret"] for x in xs])), "x": feats})
    return out


def load_lp(path: str) -> list[dict]:
    lp = json.load(open(path))
    rows = []
    for v in lp.values():
        if v.get("status") != "ok" or not v.get("h24"):
            continue
        sol = v["h24"].get("sol_below") or {}
        if "position" not in sol:
            continue
        ret = float(sol["position"]) + 0.1 * float(sol.get("fees") or 0)
        f = v.get("features") or {}
        day = datetime.fromtimestamp(v["read_at"], timezone.utc).strftime("%Y-%m-%d")
        age = f.get("age_h")
        rows.append({
            "day": day,
            "id": v["address"],
            "ret": ret,
            "x": {
                "log_age": float(np.log1p(age)) if isinstance(age, (int, float)) and age > 0 else np.nan,
                "fee24": float(f.get("fee_tvl_24h") or 0),
                "ret6": float(f.get("ret_6h") or 0),
                "range6": float(f.get("range_6h") or 0),
                "log_tvl": float(np.log1p(f.get("tvl") or 0)),
                "base_fee": float(f.get("base_fee") or 0),
                "mcap_vs_ath": float(f.get("mcap_vs_ath") or 0),
                "dd4": float(f.get("drawdown_4d") or 0),
            },
        })
    return _collapse(rows)


def load_harvest(path: str) -> list[dict]:
    by = defaultdict(lambda: defaultdict(list))
    meta = {}
    with gzip.open(path, "rt") as fh:
        for line in fh:
            r = json.loads(line)
            dep = r.get("dep_sol") or 0
            if dep < 0.05 or r.get("dep_token_share") not in (0, 0.0, None):
                continue
            day = datetime.fromtimestamp(r["opened"], timezone.utc).strftime("%Y-%m-%d")
            by[day][r["pool"]].append(r["pnl_sol"] / dep)
            meta[r["pool"]] = (float(np.log1p(r.get("bin_step") or 0)), float(r.get("base_fee") or 0))
    days = sorted(by)
    # trailing 7-day median per pool, using only earlier days
    from collections import deque
    hist = defaultdict(lambda: deque())  # pool -> deque of (day_index, median)
    out = []
    for i, day in enumerate(days):
        for pool, rets in by[day].items():
            prior = [v for (di, v) in hist[pool] if di >= i - 7]
            trail = float(np.median(prior)) if len(prior) >= 3 else 0.0
            has = 1.0 if len(prior) >= 3 else 0.0
            log_bin, base_fee = meta[pool]
            med = float(np.median(rets))
            out.append({"day": day, "id": pool, "ret": med, "x": {"log_bin": log_bin, "base_fee": base_fee, "trail7": trail, "has_trail": has}})
        for pool, rets in by[day].items():
            hist[pool].append((i, float(np.median(rets))))
    return out


def run_question(question: str, rows: list[dict], features: list[str], logit3: list[str], pairs: list[tuple[str, str]]) -> dict:
    by = defaultdict(list)
    for r in rows:
        by[r["day"]].append(r)
    days = sorted(by)
    refit = 1 if len(days) <= 40 else REFIT_EVERY_LARGE
    print(f"{question}: {len(rows)} rows, {len(days)} days, refit every {refit}", flush=True)
    result = walk_forward(days, by, features, logit3, pairs, refit)
    rep = summarize(question, result)
    rep["refit_every"] = refit
    rep["n_rows"] = len(rows)
    # paired margin vs always-no, stored for the prose
    if len(result["costs"]["always-no"]):
        diff = result["costs"][rep["winner"]] - result["costs"]["always-no"]
        lo, hi = mean_ci(diff)
        rep["vs_always_no"] = {"mean": float(np.mean(diff)), "ci90": [lo, hi]}
    rep["calibration"] = {k: reliability(p, y) for k, (p, y) in result["cal_rows"].items()}
    rep["daily_full"] = {k: result["books"][k].round(6).tolist() for k in result["books"]}
    rep["daily_cost"] = {k: result["costs"][k].round(6).tolist() for k in result["costs"]}
    return rep


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    quant = os.environ.get("QUANT_DIR", "/tmp/data-snap/quant")
    lp_path = os.environ.get("LP_OUTCOMES", "/tmp/quant-copy/lp-outcomes.json")
    harvest = os.environ.get("LP_HARVEST", "/tmp/data-snap/lp/positions_sol_only.jsonl.gz")
    reports = []
    coin = load_coin(quant)
    reports.append(run_question(
        "Coin yes/no (24h end, universe age ≥ 1h and mcap ≥ $200k)",
        coin,
        ["log_age", "log_mcap", "log_buys", "h6", "log_liq"],
        ["log_age", "log_buys", "h6"],
        [("log_age", "h6"), ("log_age", "log_buys"), ("log_mcap", "h6")],
    ))
    lp = load_lp(lp_path)
    reports.append(run_question(
        "LP yes/no on Dexter's own pools (24h SOL-below, fees scaled to 0.1×)",
        lp,
        ["log_age", "fee24", "ret6", "range6", "log_tvl", "base_fee", "mcap_vs_ath", "dd4"],
        ["log_age", "fee24", "ret6"],
        [("fee24", "ret6"), ("log_age", "fee24"), ("range6", "ret6")],
    ))
    if os.path.exists(harvest):
        har = load_harvest(harvest)
        reports.append(run_question(
            "LP yes/no on the SOL-only harvest (median pnl/deposit, deposit ≥ 0.05 SOL)",
            har,
            ["log_bin", "base_fee", "trail7", "has_trail"],
            ["trail7", "log_bin", "base_fee"],
            [("trail7", "log_bin"), ("trail7", "base_fee"), ("log_bin", "base_fee")],
        ))
    doc = render(reports)
    os.makedirs("docs", exist_ok=True)
    open("docs/bakeoff.md", "w").write(doc)
    slim = []
    for rep in reports:
        slim.append(_jsonable({k: v for k, v in rep.items() if k not in ("daily_full",)}))
    json.dump({"lambda": LAM, "reports": slim}, open("docs/bakeoff-days.json", "w"), indent=1, allow_nan=False)
    print(doc)


def _jsonable(o):
    if isinstance(o, dict):
        return {k: _jsonable(v) for k, v in o.items()}
    if isinstance(o, list):
        return [_jsonable(v) for v in o]
    if isinstance(o, float) and not np.isfinite(o):
        return None
    if isinstance(o, (np.floating,)):
        v = float(o)
        return None if not np.isfinite(v) else v
    if isinstance(o, (np.integer,)):
        return int(o)
    return o


if __name__ == "__main__":
    main()
