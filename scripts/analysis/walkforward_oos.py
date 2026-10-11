#!/usr/bin/env python3
"""Walk-forward tests. Nothing here changes a default.

Locked before the run.

LP, SOL-below, Bid-Ask, 40 bins, range from the price down 50%:
  hold_1h, hold_6h, hold_24h: mark at the horizon.
  stop: first 5m candle whose low marks the position under 0.75. Fill at 0.75,
        or at the close if the close is already worse. Scored inside 1h, 6h, 24h.
  out of range: first 5m candle whose close is outside [0.5 * price, price].
        Fill at the position value of that close. Same three horizons.
  volume dying: after the first hour, first candle whose trailing hour of volume
        is under 25% of the first hour. It cannot fire inside a 1h hold.
        Scored inside 6h and 24h.
  no LP: return 0.

Fees: base fee times the candle's volume times the share of OUR capital that sits
in bins the candle actually traded, divided by pool TVL at the read. Capital
outside those bins earns nothing. The old pool-average fee is printed beside it
and is not used for a pass.

Coin, first in-universe read of each mint, horizons 6h and 24h, the label is the
end return (not the wick):
  sit: say no.
  age >= 72h: pre-registered yes.
  age logit, and age plus one candidate, fit only on earlier days. The yes-cutoff
  is the train cost minimum. A tie goes to sitting out.
  Candidates: insider supply still held, bundler supply still held, deployer
  launch count, deployer supply still held, top-10 share, holder count, 1h net flow.

A false yes costs 3 times the loss. A false no costs the missed gain.
A rule is proposed only when its out-of-sample days have a positive mean, a 90%
interval strictly above zero, drawdown inside 10%, worst decile inside 5%, at
least half the days positive, at least 3 days, and a cost below sitting whose
interval also sits above zero.
"""

from __future__ import annotations

import json
import math
import os
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

LAM = 3.0
SEED = 7
BINS = 40
BELOW = 0.5
QUANT = os.environ.get("QUANT_DIR", "/tmp/data-snap/data/quant")
CANDLES = os.environ.get("CANDLE_DIR", "/tmp/lp-candles")


def mean_ci(xs: np.ndarray) -> tuple[float, float]:
    xs = np.asarray(xs, dtype=float)
    xs = xs[np.isfinite(xs)]
    if len(xs) == 0:
        return float("nan"), float("nan")
    if len(xs) == 1:
        return float(xs[0]), float(xs[0])
    rng = np.random.default_rng(SEED)
    idx = rng.integers(0, len(xs), size=(1000, len(xs)))
    means = np.sort(xs[idx].mean(axis=1))
    return float(means[50]), float(means[949])


def card(daily: np.ndarray) -> dict:
    equity, peak, max_dd = 1.0, 1.0, 0.0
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
        worst, mean, pos_dep = 0.0, 0.0, 0.0
    return {
        "days": int(len(daily)),
        "deployed_days": int(len(deployed)),
        "positive_day_share": float(np.mean(daily > 1e-15)) if len(daily) else 0.0,
        "max_drawdown": float(max_dd),
        "worst_decile": worst,
        "mean_per_deployed_day": mean,
        "positive_deployed_share": pos_dep,
        "compounded": float(equity - 1.0),
    }


def decision_cost(yes: bool, ret: float) -> float:
    if yes and ret < 0:
        return LAM * (-ret)
    if (not yes) and ret > 0:
        return ret
    return 0.0


def passes(c: dict, daily: np.ndarray, take_cost: np.ndarray, sit_cost: np.ndarray) -> tuple[bool, str]:
    if c["deployed_days"] < 3:
        return False, f"deployed on {c['deployed_days']} days"
    if not (c["mean_per_deployed_day"] > 0 and c["compounded"] > 0):
        return False, "mean or compounded is not positive"
    if c["max_drawdown"] < -0.10:
        return False, "drawdown past 10%"
    if c["worst_decile"] < -0.05:
        return False, "worst decile past 5%"
    if c["positive_deployed_share"] < 0.5:
        return False, "under half the days positive"
    lo, _ = mean_ci(daily[np.abs(daily) > 1e-15])
    if not (lo > 0):
        return False, "90% interval of the mean includes a loss or zero"
    gap = sit_cost - take_cost
    glo, _ = mean_ci(gap)
    if not (glo > 0):
        return False, "cost versus sitting is inside the noise"
    return True, "clears the bar"


def fmt_pct(x: float) -> str:
    if x is None or not math.isfinite(x):
        return "n/a"
    return f"{x * 100:+.2f}%"


def bin_book(p0: float, shape: str = "bid_ask"):
    lo, hi = p0 * (1 - BELOW), p0
    edges = [lo * (hi / lo) ** (i / BINS) for i in range(BINS + 1)]
    raw = [(BINS - i) if shape == "bid_ask" else 1.0 for i in range(BINS)]
    tw = float(sum(raw))
    centers = []
    weights = []
    for i in range(BINS):
        centers.append(lo * (hi / lo) ** ((i + 0.5) / BINS))
        weights.append(raw[i] / tw)
    return lo, hi, edges, list(zip(centers, weights))


def value_at(bins, p: float) -> float:
    return sum((w / b) * p if p < b else w for b, w in bins)


def fee_parts(edges, weights, candle, fee: float, tvl: float) -> tuple[float, float]:
    """Active-bin fee, and the old pool-average fee, for one candle."""
    span = max(candle["h"] - candle["l"], 1e-18)
    inside = max(0.0, min(candle["h"], edges[-1]) - max(candle["l"], edges[0]))
    frac = 1.0 if candle["h"] == candle["l"] else inside / span
    old = (fee * candle["v"] * frac) / max(tvl, 1.0) if inside > 0 or candle["h"] == candle["l"] and edges[0] <= candle["c"] <= edges[-1] else 0.0
    if candle["h"] < edges[0] or candle["l"] > edges[-1]:
        old = 0.0
    w = 0.0
    for i, wt in enumerate(weights):
        if candle["h"] >= edges[i] and candle["l"] <= edges[i + 1]:
            w += wt
    active = (fee * candle["v"] * w) / max(tvl, 1.0)
    return active, old


def simulate(path: list[dict], p0: float, tvl: float, fee_pct: float, horizon_s: int, t0: int, mode: str, shape: str = "bid_ask"):
    fee = fee_pct / 100.0
    lo, hi, edges, bins = bin_book(p0, shape)
    weights = [w for _, w in bins]
    window = [k for k in path if t0 <= k["t"] < t0 + horizon_s]
    if len(window) < 6 or window[-1]["t"] < t0 + horizon_s - 900:
        return None
    fees = 0.0
    old_fees = 0.0
    first_v = sum(k["v"] for k in window[:12])
    pos = None
    for i, k in enumerate(window):
        a, o = fee_parts(edges, weights, k, fee, tvl)
        fees += a
        old_fees += o
        if mode == "stop" and value_at(bins, k["l"]) < 0.75:
            mark = value_at(bins, k["c"])
            pos = mark if mark < 0.75 else 0.75
            break
        if mode == "oor" and (k["c"] < lo or k["c"] > hi):
            pos = value_at(bins, k["c"])
            break
        if mode == "voldie" and i >= 12 and first_v > 0:
            trail = sum(window[j]["v"] for j in range(i - 11, i + 1))
            if trail < 0.25 * first_v:
                pos = value_at(bins, k["c"])
                break
    if pos is None:
        pos = value_at(bins, window[-1]["c"])
    return {"pnl": pos + fees - 1.0, "fees": fees, "old_fees": old_fees, "position": pos - 1.0}


def load_candles(addresses: set[str]) -> dict[str, list[dict]]:
    out = {}
    for addr in addresses:
        folder = os.path.join(CANDLES, addr)
        if not os.path.isdir(folder):
            continue
        bars = []
        for name in os.listdir(folder):
            try:
                chunk = json.load(open(os.path.join(folder, name)))
            except Exception:
                continue
            if not isinstance(chunk, list):
                continue
            for c in chunk:
                if not isinstance(c, dict) or "timestamp" not in c:
                    continue
                bars.append({"t": int(c["timestamp"]), "h": float(c["high"]), "l": float(c["low"]), "c": float(c["close"]), "v": float(c.get("volume") or 0)})
        bars.sort(key=lambda k: k["t"])
        dedup = []
        for b in bars:
            if dedup and dedup[-1]["t"] == b["t"]:
                dedup[-1] = b
            else:
                dedup.append(b)
        if dedup:
            out[addr] = dedup
    return out


def load_lp_reads() -> list[dict]:
    rows = []
    outcomes = json.load(open(os.path.join(QUANT, "lp-outcomes.json")))
    for key, v in outcomes.items():
        if v.get("status") != "ok":
            continue
        feat = v.get("features") or {}
        tvl = feat.get("tvl")
        fee = feat.get("base_fee")
        if not v.get("address") or not v.get("p0") or not tvl or not fee:
            continue
        rows.append({
            "address": v["address"],
            "read_at": int(v["read_at"]),
            "p0": float(v["p0"]),
            "tvl": float(tvl),
            "fee_pct": float(fee),
            "day": datetime.fromtimestamp(int(v["read_at"]), timezone.utc).strftime("%Y-%m-%d"),
        })
    rows.sort(key=lambda r: r["read_at"])
    return rows


def pool_day_means(rows: list[dict], field: str) -> tuple[list[str], np.ndarray]:
    by = defaultdict(lambda: defaultdict(list))
    for r in rows:
        if r.get(field) is None:
            continue
        by[r["day"]][r["address"]].append(r[field])
    days = sorted(by)
    vals = []
    for d in days:
        pools = by[d]
        vals.append(float(np.mean([np.mean(v) for v in pools.values()])))
    return days, np.array(vals, dtype=float)


def cost_days(rows: list[dict], field: str) -> tuple[np.ndarray, np.ndarray]:
    by = defaultdict(lambda: defaultdict(list))
    for r in rows:
        if r.get(field) is None:
            continue
        by[r["day"]][r["address"]].append(r[field])
    take, sit = [], []
    for d in sorted(by):
        # one number per pool, then the day's cost is the mean across pools
        pool_take, pool_sit = [], []
        for vals in by[d].values():
            m = float(np.mean(vals))
            pool_take.append(decision_cost(True, m))
            pool_sit.append(decision_cost(False, m))
        take.append(float(np.mean(pool_take)))
        sit.append(float(np.mean(pool_sit)))
    return np.array(take), np.array(sit)


def summarize(name: str, rows: list[dict], field: str) -> dict:
    days, daily = pool_day_means(rows, field)
    if field == "none":
        daily = np.zeros(len({r["day"] for r in rows}))
        days = sorted({r["day"] for r in rows})
        take = np.zeros(len(days))
        sit = np.zeros(len(days))
    else:
        take, sit = cost_days(rows, field)
    c = card(daily)
    deployed = daily[np.abs(daily) > 1e-15]
    lo, hi = mean_ci(deployed if len(deployed) else daily)
    ok, why = (False, "sitting out is the default") if field == "none" else passes(c, daily, take, sit)
    return {
        "name": name,
        "days": days,
        "daily": [round(float(x), 6) for x in daily],
        "card": c,
        "mean_ci90": [lo, hi],
        "cost_take": float(np.mean(take)) if len(take) else None,
        "cost_sit": float(np.mean(sit)) if len(sit) else None,
        "cost_gap_ci90": list(mean_ci(sit - take)) if len(take) else [None, None],
        "passes": ok,
        "why": why,
    }


def line_of(s: dict) -> str:
    c = s["card"]
    lo, hi = s["mean_ci90"]
    return (
        f"- {s['name']}: mean/day {fmt_pct(c['mean_per_deployed_day'])} (90% {fmt_pct(lo)} to {fmt_pct(hi)}), "
        f"positive days {c['positive_day_share']:.0%} of {c['days']}, max DD {fmt_pct(c['max_drawdown'])}, "
        f"worst decile {fmt_pct(c['worst_decile'])}, cost {s['cost_take']:.4f} vs sitting {s['cost_sit']:.4f}. {s['why']}."
    )


def day_table(s: dict) -> str:
    cells = [f"{d[5:]} {fmt_pct(v)}" for d, v in zip(s["days"], s["daily"])]
    return f"  {s['name']}: " + ", ".join(cells)


# ---------- coins ----------

def dig(d: dict, path: str):
    cur = d
    for part in path.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None
        cur = cur[part]
    if isinstance(cur, bool) or not isinstance(cur, (int, float)) or not math.isfinite(cur):
        return None
    return float(cur)


def first_of(d: dict, paths: list[str]):
    for p in paths:
        v = dig(d, p)
        if v is not None:
            return v
    return None


CANDIDATES = [
    ("insider_held", ["gmgn.insider", "launch_forensics.insiders_hold_pct"]),
    ("bundler_held", ["gmgn.bundler", "cohorts_smart_and_bundlers.bundlers.holding_pct", "holders_structure.gmgn_bundler_pct"]),
    ("deployer_launches", ["launch_forensics.dev_launches_7d", "holders_structure.gmgn_creator_launches"]),
    ("deployer_held", ["gmgn.dev_team", "holders_structure.gmgn_dev_team_hold_rate", "holders_structure.gmgn_creator_hold_rate"]),
    ("top10", ["gmgn.top10", "holders_structure.gmgn_top10_rate"]),
    ("holders", ["gmgn.holders", "holders_structure.gmgn_holders", "holders"]),
    ("net_flow_1h", []),
]


def load_coins() -> list[dict]:
    outcomes = json.load(open(os.path.join(QUANT, "outcomes.json")))
    by_key = {k: v for k, v in outcomes.items() if isinstance(v, dict) and v.get("status") == "ok"}
    first: dict[str, dict] = {}
    for name in sorted(os.listdir(QUANT)):
        if not (len(name) > 15 and "T" in name and name.endswith(".json")):
            continue
        try:
            rows = json.load(open(os.path.join(QUANT, name)))
        except Exception:
            continue
        if not isinstance(rows, list):
            continue
        for r in rows:
            if r.get("kind") not in ("spot", "screen"):
                continue
            d = r.get("dossier", r) if r.get("kind") == "spot" else r
            mint = d.get("mint")
            age = d.get("age_hours")
            mcap = d.get("mcap_usd")
            t0 = d.get("read_at")
            if not mint or not isinstance(age, (int, float)) or age < 1 or not isinstance(mcap, (int, float)) or mcap < 200_000:
                continue
            if not isinstance(t0, (int, float)):
                continue
            cur = first.get(mint)
            if cur is None or t0 < cur["read_at"]:
                o = by_key.get(f"{name}:{mint}")
                m1 = ((d.get("money_all_trades") or {}).get("1h") or {})
                tx = d.get("txns_1h") if isinstance(d.get("txns_1h"), dict) else {}
                buys = m1.get("buys") if isinstance(m1.get("buys"), (int, float)) else tx.get("buys")
                sells = m1.get("sells") if isinstance(m1.get("sells"), (int, float)) else tx.get("sells")
                flow = None
                if isinstance(buys, (int, float)) and isinstance(sells, (int, float)) and (buys + sells) > 0:
                    flow = (float(buys) - float(sells)) / (float(buys) + float(sells))
                feats = {"net_flow_1h": flow}
                for label, paths in CANDIDATES:
                    if label == "net_flow_1h":
                        continue
                    feats[label] = first_of(d, paths)
                first[mint] = {
                    "mint": mint,
                    "symbol": d.get("symbol") or "?",
                    "read_at": int(t0),
                    "age": float(age),
                    "day": datetime.fromtimestamp(int(t0), timezone.utc).strftime("%Y-%m-%d"),
                    "h6": (o or {}).get("h6", {}).get("end") if o and o.get("h6") else None,
                    "h24": (o or {}).get("h24", {}).get("end") if o and o.get("h24") else None,
                    "feats": feats,
                }
    return sorted(first.values(), key=lambda r: r["read_at"])


def fit_logit(X: np.ndarray, y: np.ndarray, l2: float = 0.5) -> np.ndarray:
    n, k = X.shape
    Z = np.column_stack([np.ones(n), X])
    b = np.zeros(k + 1)
    pen = np.ones(k + 1)
    pen[0] = 0.0
    for _ in range(30):
        eta = np.clip(Z @ b, -20, 20)
        p = 1 / (1 + np.exp(-eta))
        w = np.maximum(p * (1 - p), 1e-6)
        grad = Z.T @ (y - p) - l2 * pen * b
        H = Z.T @ (Z * w[:, None]) + l2 * np.diag(pen)
        try:
            step = np.linalg.solve(H, grad)
        except np.linalg.LinAlgError:
            break
        b = b + step
        if np.max(np.abs(step)) < 1e-6:
            break
    return b


def predict(b: np.ndarray, X: np.ndarray) -> np.ndarray:
    Z = np.column_stack([np.ones(len(X)), X])
    eta = np.clip(Z @ b, -20, 20)
    return 1 / (1 + np.exp(-eta))


def standardize(train: np.ndarray, test: np.ndarray):
    mu = train.mean(axis=0)
    sd = train.std(axis=0)
    sd = np.where(sd < 1e-8, 1.0, sd)
    return (train - mu) / sd, (test - mu) / sd


def choose_cutoff(p: np.ndarray, ret: np.ndarray) -> float | None:
    """None means sit. Ties go to sitting out."""
    best_t, best_c = None, float(np.mean([decision_cost(False, r) for r in ret]))
    for t in (0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9):
        c = float(np.mean([decision_cost(bool(pi >= t), r) for pi, r in zip(p, ret)]))
        if c < best_c - 1e-12:
            best_t, best_c = t, c
    return best_t


def walk_coin(rows: list[dict], horizon: str, extra: str | None) -> dict:
    usable = []
    for r in rows:
        if r[horizon] is None or not math.isfinite(r[horizon]):
            continue
        cols = [math.log1p(r["age"])]
        if extra:
            v = r["feats"].get(extra)
            if v is None or not math.isfinite(v):
                continue
            cols.append(v)
        usable.append({**r, "x": cols, "ret": float(r[horizon])})
    days = sorted({r["day"] for r in usable})
    scored = []
    cutoffs = []
    for d in days:
        train = [r for r in usable if r["day"] < d]
        test = [r for r in usable if r["day"] == d]
        if len(train) < 25 or sum(1 for r in train if r["ret"] > 0) < 5 or not test:
            continue
        Xtr = np.array([r["x"] for r in train], dtype=float)
        Xte = np.array([r["x"] for r in test], dtype=float)
        y = np.array([1.0 if r["ret"] > 0 else 0.0 for r in train])
        Ztr, Zte = standardize(Xtr, Xte)
        b = fit_logit(Ztr, y)
        ptr = predict(b, Ztr)
        pte = predict(b, Zte)
        t = choose_cutoff(ptr, np.array([r["ret"] for r in train]))
        cutoffs.append(t)
        for r, p in zip(test, pte):
            yes = t is not None and p >= t
            scored.append({**r, "yes": yes, "book": r["ret"] if yes else 0.0})
    out = pack_coin(f"{horizon} age" + (f"+{extra}" if extra else " only"), scored, cutoffs, len(usable))
    if not scored:
        nd = len({r["day"] for r in usable})
        out["why"] = f"not enough earlier days to fit ({len(usable)} coins across {nd} days)"
    return out


def pack_coin(name: str, scored: list[dict], cutoffs: list, n_usable: int) -> dict:
    if not scored:
        return {"name": name, "n": n_usable, "scored": 0, "passes": False, "why": "not enough earlier days to fit", "days": [], "daily": [], "card": card(np.array([])), "mean_ci90": [float("nan"), float("nan")], "cost_take": None, "cost_sit": None, "cost_gap_ci90": [None, None], "yes_share": 0, "cutoffs": []}
    by = defaultdict(list)
    for r in scored:
        by[r["day"]].append(r)
    days = sorted(by)
    daily, take, sit = [], [], []
    for d in days:
        rs = by[d]
        daily.append(float(np.mean([r["book"] for r in rs])))
        take.append(float(np.mean([decision_cost(r["yes"], r["ret"]) for r in rs])))
        sit.append(float(np.mean([decision_cost(False, r["ret"]) for r in rs])))
    daily_a, take_a, sit_a = np.array(daily), np.array(take), np.array(sit)
    c = card(daily_a)
    ok, why = passes(c, daily_a, take_a, sit_a)
    deployed = daily_a[np.abs(daily_a) > 1e-15]
    return {
        "name": name,
        "n": n_usable,
        "scored": len(scored),
        "yes_share": float(np.mean([r["yes"] for r in scored])),
        "days": days,
        "daily": [round(float(x), 6) for x in daily_a],
        "card": c,
        "mean_ci90": list(mean_ci(deployed if len(deployed) else daily_a)),
        "cost_take": float(take_a.mean()),
        "cost_sit": float(sit_a.mean()),
        "cost_gap_ci90": list(mean_ci(sit_a - take_a)),
        "passes": ok,
        "why": why,
        "cutoffs": [("sit" if t is None else t) for t in cutoffs],
    }


def pre_registered_age(rows: list[dict], horizon: str) -> dict:
    usable = [r for r in rows if r[horizon] is not None and math.isfinite(r[horizon])]
    cut = int(len(usable) * 0.6)
    late = usable[cut:]
    scored = []
    for r in late:
        yes = r["age"] >= 72
        scored.append({"day": r["day"], "yes": yes, "ret": float(r[horizon]), "book": float(r[horizon]) if yes else 0.0})
    out = pack_coin(f"{horizon} age>=72h on the later coins", scored, [], len(usable))
    out["cutoffs"] = ["pre-registered"]
    return out


def sit_coin(rows: list[dict], horizon: str) -> dict:
    usable = [r for r in rows if r[horizon] is not None and math.isfinite(r[horizon])]
    by = defaultdict(list)
    for r in usable:
        by[r["day"]].append(float(r[horizon]))
    days = sorted(by)
    sit = np.array([float(np.mean([decision_cost(False, x) for x in by[d]])) for d in days])
    daily = np.zeros(len(days))
    c = card(daily)
    return {
        "name": f"{horizon} sit",
        "n": len(usable),
        "scored": len(usable),
        "yes_share": 0.0,
        "days": days,
        "daily": [0.0] * len(days),
        "card": c,
        "mean_ci90": [0.0, 0.0],
        "cost_take": 0.0,
        "cost_sit": float(sit.mean()) if len(sit) else None,
        "cost_gap_ci90": [0.0, 0.0],
        "passes": False,
        "why": "the default. Its cost is the missed gain, reported on each rule as cost versus sitting",
        "cutoffs": ["sit"],
        "missed_gain_cost": float(sit.mean()) if len(sit) else None,
    }


def _self_test() -> None:
    p0 = 1.0
    lo, hi, edges, bins = bin_book(p0)
    weights = [w for _, w in bins]
    assert abs(sum(weights) - 1) < 1e-9
    assert abs(weights[-1] - (1 / 820)) < 1e-12
    flat = {"h": 1.0, "l": 1.0, "c": 1.0, "v": 1000.0}
    active, old = fee_parts(edges, weights, flat, 0.01, 10_000)
    assert abs(old - 0.001) < 1e-12
    assert abs(active - 0.001 / 820) < 1e-12
    far = {"h": 3.0, "l": 3.0, "c": 3.0, "v": 1e6}
    a2, o2 = fee_parts(edges, weights, far, 0.01, 10_000)
    assert a2 == 0 and o2 == 0
    # two flat hours at the price: active fee is the top bin only
    path = [{"t": 0, "h": 1, "l": 1, "c": 1, "v": 1000}, {"t": 300, "h": 1, "l": 1, "c": 1, "v": 1000}]
    # horizon window uses t0; craft timestamps inside 1h and stretch the requirement by using a short check via fee only
    assert value_at(bins, 1.0) == 1.0
    assert value_at(bins, 0.5) < 1
    print("self-test ok")


def main() -> None:
    if os.environ.get("SELF_TEST"):
        _self_test()
        return
    _self_test()
    reads = load_lp_reads()
    addrs = {r["address"] for r in reads}
    candles = load_candles(addrs)
    covered = [r for r in reads if r["address"] in candles]
    modes = []
    for horizon, seconds in (("1h", 3600), ("6h", 6 * 3600), ("24h", 24 * 3600)):
        for mode in ("hold", "stop", "oor", "voldie"):
            if mode == "voldie" and horizon == "1h":
                continue
            modes.append((f"{mode}_{horizon}", horizon, seconds, mode if mode != "hold" else "hold"))
    scored_rows = []
    fee_note = []
    for r in covered:
        path = candles[r["address"]]
        # p0 from the sim file is the read's reference. Keep it. Candles supply the path.
        item = dict(r)
        for name, _h, seconds, mode in modes:
            sim = simulate(path, r["p0"], r["tvl"], r["fee_pct"], seconds, r["read_at"], "hold" if mode == "hold" else mode)
            item[name] = None if sim is None else sim["pnl"]
            if sim and name == "hold_1h":
                fee_note.append((sim["fees"], sim["old_fees"]))
        scored_rows.append(item)
    have = [r for r in scored_rows if r.get("hold_24h") is not None]
    days_all = sorted({r["day"] for r in have})
    cut = max(1, int(len(days_all) * 0.6))
    early_days, late_days = set(days_all[:cut]), set(days_all[cut:])
    early = [r for r in have if r["day"] in early_days]
    late = [r for r in have if r["day"] in late_days]

    def block(title: str, subset: list[dict]) -> list[dict]:
        out = [summarize("no LP", subset, "none")]
        for name, *_ in modes:
            out.append(summarize(name, subset, name))
        return out

    lp_all, lp_early, lp_late = block("all", have), block("early", early), block("late", late)
    old_sum = sum(o for _, o in fee_note)
    new_sum = sum(a for a, _ in fee_note)
    coins = load_coins()
    coin_reports = []
    for horizon in ("h6", "h24"):
        coin_reports.append(sit_coin(coins, horizon))
        coin_reports.append(pre_registered_age(coins, horizon))
        coin_reports.append(walk_coin(coins, horizon, None))
        for label, _paths in CANDIDATES:
            coin_reports.append(walk_coin(coins, horizon, label))

    lines = ["# Walk-forward, before any default change", ""]
    lines.append("No rule below is adopted. A pass would be a proposal, and the printed decision stays sit in SOL.")
    lines.append("")
    lines.append("## LP, fees only in the bins the price traded")
    lines.append("")
    lines.append(f"Reads with a stored LP outcome and a candle cache: {len(have)} of {len(reads)} outcomes, {len(candles)} of {len(addrs)} pools. The other pools have no cache and were not fetched.")
    if fee_note and old_sum:
        lines.append(f"On the 1h holds that completed, active-bin fees sum to {new_sum / old_sum:.3f} times the pool-average fee the old sim would have booked.")
    lines.append("Out of sample is the later days, the last 40% of calendar days. The earlier days are the description.")
    lines.append("")
    lines.append("### Later days")
    lines.append("")
    for s in lp_late:
        lines.append(line_of(s))
    lines.append("")
    lines.append("Per day, pool-weighted:")
    lines.append("")
    for s in lp_late:
        if s["name"] != "no LP":
            lines.append(day_table(s))
    lines.append("")
    lines.append("### Earlier days")
    lines.append("")
    for s in lp_early:
        lines.append(line_of(s))
    lines.append("")
    proposed = [s["name"] for s in lp_late if s["passes"]]
    lines.append("Proposed from the LP test: " + (", ".join(proposed) if proposed else "none") + ".")
    lines.append("")
    lines.append("## Coins")
    lines.append("")
    lines.append("One row per coin, the earliest in-universe read. The walk-forward fits only on earlier days and scores the day. `age>=72h` is not fit; its window is the later 40% of coins. Sitting is the default on every row.")
    lines.append("")
    for s in coin_reports:
        c = s["card"]
        lo, hi = s["mean_ci90"]
        extra = ""
        if s.get("cost_take") is not None and s["name"].endswith("sit") is False and "sit" not in s["name"]:
            extra = f" Cost {s['cost_take']:.4f} vs sitting {s['cost_sit']:.4f}."
        yes = f" Said yes on {s['yes_share']:.0%} of {s['scored']} scored coins." if s.get("scored") else ""
        lines.append(
            f"- {s['name']}: usable {s['n']}, mean/day {fmt_pct(c['mean_per_deployed_day'])} (90% {fmt_pct(lo)} to {fmt_pct(hi)}), "
            f"positive days {c['positive_day_share']:.0%} of {c['days']}, max DD {fmt_pct(c['max_drawdown'])}, "
            f"worst decile {fmt_pct(c['worst_decile'])}.{yes}{extra} {s['why']}."
        )
    proposed_c = [s["name"] for s in coin_reports if s["passes"]]
    lines.append("")
    lines.append("Proposed from the coin test: " + (", ".join(proposed_c) if proposed_c else "none") + ".")
    lines.append("")
    lines.append("## Real Meteora positions")
    lines.append("")
    lines.append("The forward TVL log's first hour is 2026-10-11 21:00 UTC, 107 pools, one point each. The harvest file closes on 2026-09-28. No closed position in that file was open during the logged hour, so the capture multiple is still blank. The hourly fee and volume history over the harvest window is not in this snapshot.")
    lines.append("")
    text = "\n".join(lines) + "\n"
    os.makedirs("docs", exist_ok=True)
    open("docs/walkforward-oos.md", "w").write(text)
    payload = {
        "lp_later": [{k: v for k, v in s.items()} for s in lp_late],
        "lp_earlier": lp_early,
        "coins": coin_reports,
        "fee_active_over_old_1h": (new_sum / old_sum) if old_sum else None,
        "proposed_lp": proposed,
        "proposed_coin": proposed_c,
    }
    json.dump(payload, open("docs/walkforward-oos.json", "w"), indent=1, default=lambda x: None)
    print(text)


if __name__ == "__main__":
    main()
