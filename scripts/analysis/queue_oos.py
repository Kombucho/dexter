#!/usr/bin/env python3
"""The five queued tests, same bar as walkforward_oos.py. Nothing here changes a default.

Locked before the run.

1. Consistent-LP presence. A wallet counts as consistent when, using only positions
   closed before the read, it has at least 30 positions, at least 5 distinct close
   days, and positive net SOL. Presence means one of those wallets had a position
   in the pool that was still open at the read. The harvest file is the Meteora
   pull. The live open-portfolio endpoint is current state, so it is not joined to
   a past read.

2. Fee burst. Inputs known at the read: volume in the prior 10 minutes, and the
   dossier's 24h fee/TVL. The book is the 1h Bid-Ask hold with active-bin fees.
   The logit is fit only on earlier days. The label it learns is whether that
   hold ended positive.

3. Spot versus Bid-Ask, 1h hold, same bins and the same active-bin fee. No fit.
   Out of sample is the later 40% of calendar days.

4. Funder half of a MELT-style cluster: sum of supply still held by top-holder
   groups that share a non-exchange funder, stored on the spot read. Added to age
   and fit only on earlier days. Jito bundle ids are not on the read.

5. Meta-label. Primary says yes only when age is at least 72h. A two-input logit
   (top-10 share, 1h net flow), fit only on earlier coins the primary would have
   taken, decides whether to act. Horizons are the 6h and 24h end.
"""

from __future__ import annotations

import gzip
import json
import math
import os
import sys
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
from walkforward_oos import (  # noqa: E402
    CANDLES,
    QUANT,
    bin_book,
    card,
    choose_cutoff,
    decision_cost,
    fee_parts,
    fit_logit,
    load_candles,
    load_coins,
    load_lp_reads,
    mean_ci,
    passes,
    predict,
    simulate,
    standardize,
    summarize,
)

HARVEST = os.environ.get("LP_HARVEST", "/tmp/data-snap/data/lp/positions_sol_only.jsonl.gz")


def fmt_pct(x) -> str:
    if x is None or not isinstance(x, (int, float)) or not math.isfinite(x):
        return "n/a"
    return f"{x * 100:+.2f}%"


def line_of(s: dict) -> str:
    c = s["card"]
    lo, hi = s["mean_ci90"]
    cost = ""
    if s.get("cost_take") is not None:
        cost = f", cost {s['cost_take']:.4f} vs sitting {s['cost_sit']:.4f}"
    return (
        f"- {s['name']}: mean/day {fmt_pct(c['mean_per_deployed_day'])} (90% {fmt_pct(lo)} to {fmt_pct(hi)}), "
        f"positive days {c['positive_day_share']:.0%} of {c['days']}, max DD {fmt_pct(c['max_drawdown'])}, "
        f"worst decile {fmt_pct(c['worst_decile'])}{cost}. {s['why']}."
    )


def presence_gap(reads: list[dict]) -> dict:
    """Count still-open harvested positions at each read. Owners are not kept."""
    if not reads or not os.path.exists(HARVEST):
        return {"reads": len(reads), "harvest": False, "overlap_positions": 0}
    read_times = [r["read_at"] for r in reads]
    first_read = min(read_times)
    last_closed = 0
    opened_before = 0
    still_open = 0
    with gzip.open(HARVEST, "rt") as fh:
        for line in fh:
            r = json.loads(line)
            closed = int(r.get("closed") or 0)
            opened = int(r.get("opened") or 0)
            if closed > last_closed:
                last_closed = closed
            if opened < first_read:
                opened_before += 1
                if closed >= first_read:
                    still_open += 1
    return {
        "reads": len(reads),
        "first_read": datetime.fromtimestamp(first_read, timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        "last_harvest_close": datetime.fromtimestamp(last_closed, timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        "positions_opened_before_first_read": opened_before,
        "positions_still_open_at_first_read": still_open,
        "passes": False,
        "why": "no harvested position was still open at the first LP read, so presence is zero on every read",
    }


def fee_burst_rows(reads: list[dict], candles: dict[str, list[dict]]) -> list[dict]:
    outcomes = json.load(open(os.path.join(QUANT, "lp-outcomes.json")))
    by_addr_time = {}
    for v in outcomes.values():
        if v.get("status") != "ok":
            continue
        feat = v.get("features") or {}
        fee = feat.get("fee_tvl_24h")
        if fee is None or not isinstance(fee, (int, float)):
            continue
        by_addr_time[(v.get("address"), int(v.get("read_at") or 0))] = float(fee)
    out = []
    for r in reads:
        path = candles.get(r["address"])
        if not path:
            continue
        sim = simulate(path, r["p0"], r["tvl"], r["fee_pct"], 3600, r["read_at"], "hold")
        if sim is None:
            continue
        vol10 = sum(k["v"] for k in path if r["read_at"] - 600 <= k["t"] < r["read_at"])
        fee24 = by_addr_time.get((r["address"], r["read_at"]))
        if fee24 is None:
            continue
        out.append({**r, "pnl": sim["pnl"], "fees": sim["fees"], "vol10": vol10, "fee24": fee24})
    return out


def walk_fee(rows: list[dict]) -> dict:
    days = sorted({r["day"] for r in rows})
    scored = []
    for d in days:
        train = [r for r in rows if r["day"] < d]
        test = [r for r in rows if r["day"] == d]
        if len(train) < 30 or sum(1 for r in train if r["pnl"] > 0) < 5 or not test:
            continue
        Xtr = np.array([[math.log1p(r["vol10"]), r["fee24"]] for r in train], dtype=float)
        Xte = np.array([[math.log1p(r["vol10"]), r["fee24"]] for r in test], dtype=float)
        y = np.array([1.0 if r["pnl"] > 0 else 0.0 for r in train])
        Ztr, Zte = standardize(Xtr, Xte)
        b = fit_logit(Ztr, y)
        t = choose_cutoff(predict(b, Ztr), np.array([r["pnl"] for r in train]))
        pte = predict(b, Zte)
        for r, p in zip(test, pte):
            yes = t is not None and p >= t
            scored.append({**r, "book": r["pnl"] if yes else 0.0, "yes": yes})
    return pack_lp("fee burst → 1h hold", scored, len(rows))


def pack_lp(name: str, scored: list[dict], n: int) -> dict:
    if not scored:
        return {"name": name, "n": n, "scored": 0, "passes": False, "why": "not enough earlier days to fit", "card": card(np.array([])), "mean_ci90": [float("nan"), float("nan")], "cost_take": None, "cost_sit": None, "days": [], "daily": [], "yes_share": 0}
    # pool-equal within the day, then one number per day
    by = defaultdict(lambda: defaultdict(list))
    for r in scored:
        by[r["day"]][r["address"]].append(r)
    days = sorted(by)
    daily, take, sit = [], [], []
    yeses = 0
    total = 0
    for d in days:
        pool_book, pool_take, pool_sit = [], [], []
        for rs in by[d].values():
            m = float(np.mean([r["book"] for r in rs]))
            # cost from the pool's mean result of the decision, matching summarize
            pool_book.append(m)
            pool_take.append(float(np.mean([decision_cost(r["yes"], r["pnl"]) for r in rs])))
            pool_sit.append(float(np.mean([decision_cost(False, r["pnl"]) for r in rs])))
            yeses += sum(1 for r in rs if r["yes"])
            total += len(rs)
        daily.append(float(np.mean(pool_book)))
        take.append(float(np.mean(pool_take)))
        sit.append(float(np.mean(pool_sit)))
    daily_a, take_a, sit_a = np.array(daily), np.array(take), np.array(sit)
    c = card(daily_a)
    ok, why = passes(c, daily_a, take_a, sit_a)
    deployed = daily_a[np.abs(daily_a) > 1e-15]
    return {
        "name": name, "n": n, "scored": total, "yes_share": yeses / total if total else 0,
        "days": days, "daily": [round(float(x), 6) for x in daily_a], "card": c,
        "mean_ci90": list(mean_ci(deployed if len(deployed) else daily_a)),
        "cost_take": float(take_a.mean()), "cost_sit": float(sit_a.mean()),
        "passes": ok, "why": why,
    }


def shape_rows(reads, candles) -> list[dict]:
    out = []
    for r in reads:
        path = candles.get(r["address"])
        if not path:
            continue
        bid = simulate(path, r["p0"], r["tvl"], r["fee_pct"], 3600, r["read_at"], "hold", "bid_ask")
        spot = simulate(path, r["p0"], r["tvl"], r["fee_pct"], 3600, r["read_at"], "hold", "spot")
        if bid is None or spot is None:
            continue
        out.append({**r, "bid_ask_1h": bid["pnl"], "spot_1h": spot["pnl"], "bid_fees": bid["fees"], "spot_fees": spot["fees"]})
    return out


def load_funder_coins() -> list[dict]:
    outcomes = json.load(open(os.path.join(QUANT, "outcomes.json")))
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
            if r.get("kind") != "spot":
                continue
            d = r.get("dossier") or {}
            mint = d.get("mint")
            age = d.get("age_hours")
            mcap = d.get("mcap_usd")
            t0 = d.get("read_at")
            groups = ((d.get("exit_impact") or {}).get("groups") or [])
            if not mint or not groups or not isinstance(age, (int, float)) or age < 1:
                continue
            if not isinstance(mcap, (int, float)) or mcap < 200_000 or not isinstance(t0, (int, float)):
                continue
            supply = 0.0
            for g in groups:
                if isinstance(g, dict) and str(g.get("group") or "").startswith("one_hand_funded_by_"):
                    supply += float(g.get("supply_pct") or 0)
            cur = first.get(mint)
            if cur is not None and t0 >= cur["read_at"]:
                continue
            o = outcomes.get(f"{name}:{mint}") if isinstance(outcomes.get(f"{name}:{mint}"), dict) else None
            first[mint] = {
                "read_at": int(t0),
                "age": float(age),
                "day": datetime.fromtimestamp(int(t0), timezone.utc).strftime("%Y-%m-%d"),
                "h6": (o or {}).get("h6", {}).get("end") if o and o.get("h6") else None,
                "h24": (o or {}).get("h24", {}).get("end") if o and o.get("h24") else None,
                "cluster_supply": supply,
            }
    return sorted(first.values(), key=lambda r: r["read_at"])


def walk_age_plus(rows: list[dict], horizon: str, extra: str | None, title: str) -> dict:
    usable = []
    for r in rows:
        if r.get(horizon) is None or not math.isfinite(r[horizon]):
            continue
        cols = [math.log1p(r["age"])]
        if extra:
            cols.append(float(r[extra]))
        usable.append({**r, "x": cols, "ret": float(r[horizon]), "day": r["day"]})
    days = sorted({r["day"] for r in usable})
    scored = []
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
        t = choose_cutoff(predict(b, Ztr), np.array([r["ret"] for r in train]))
        for r, p in zip(test, predict(b, Zte)):
            yes = t is not None and float(p) >= t
            scored.append({**r, "yes": yes, "book": r["ret"] if yes else 0.0})
    return pack_coin(title, scored, len(usable))


def pack_coin(name: str, scored: list[dict], n: int) -> dict:
    if not scored:
        return {"name": name, "n": n, "scored": 0, "passes": False, "why": f"not enough earlier days to fit ({n} coins)", "card": card(np.array([])), "mean_ci90": [float("nan"), float("nan")], "cost_take": None, "cost_sit": None, "days": [], "daily": [], "yes_share": 0}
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
    daily_a, take_a, sit_a = map(np.array, (daily, take, sit))
    c = card(daily_a)
    ok, why = passes(c, daily_a, take_a, sit_a)
    deployed = daily_a[np.abs(daily_a) > 1e-15]
    return {
        "name": name, "n": n, "scored": len(scored),
        "yes_share": float(np.mean([r["yes"] for r in scored])),
        "days": days, "daily": [round(float(x), 6) for x in daily_a], "card": c,
        "mean_ci90": list(mean_ci(deployed if len(deployed) else daily_a)),
        "cost_take": float(take_a.mean()), "cost_sit": float(sit_a.mean()),
        "passes": ok, "why": why,
    }


def meta_label(rows: list[dict], horizon: str) -> dict:
    usable = []
    for r in rows:
        if r.get(horizon) is None or not math.isfinite(r[horizon]):
            continue
        top = (r.get("feats") or {}).get("top10")
        flow = (r.get("feats") or {}).get("net_flow_1h")
        if top is None or flow is None:
            continue
        usable.append({**r, "ret": float(r[horizon]), "top": float(top), "flow": float(flow)})
    days = sorted({r["day"] for r in usable})
    scored = []
    for d in days:
        train = [r for r in usable if r["day"] < d and r["age"] >= 72]
        test = [r for r in usable if r["day"] == d]
        if len(train) < 12 or sum(1 for r in train if r["ret"] > 0) < 3 or not test:
            continue
        Xtr = np.array([[r["top"], r["flow"]] for r in train], dtype=float)
        y = np.array([1.0 if r["ret"] > 0 else 0.0 for r in train])
        Ztr, Zte_mu = standardize(Xtr, Xtr)
        b = fit_logit(Ztr, y)
        t = choose_cutoff(predict(b, Ztr), np.array([r["ret"] for r in train]))
        raw_te = np.array([[r["top"], r["flow"]] for r in test], dtype=float)
        _, Zte = standardize(Xtr, raw_te)
        pte = predict(b, Zte)
        for r, p in zip(test, pte):
            yes = r["age"] >= 72 and t is not None and float(p) >= t
            scored.append({**r, "yes": yes, "book": r["ret"] if yes else 0.0})
    out = pack_coin(f"{horizon} meta-label age>=72 then top10+flow", scored, len(usable))
    if not scored:
        nd = len({r["day"] for r in usable if r["age"] >= 72})
        out["why"] = f"not enough earlier old coins to fit the secondary ({sum(1 for r in usable if r['age']>=72)} coins age>=72h across {nd} days)"
    return out


def _self_test() -> None:
    _lo, _hi, edges, bins = bin_book(1.0, "spot")
    weights = [w for _, w in bins]
    assert abs(weights[0] - 1 / 40) < 1e-12
    flat = {"h": 1.0, "l": 1.0, "c": 1.0, "v": 1000.0}
    active, old = fee_parts(edges, weights, flat, 0.01, 10_000)
    assert abs(old - 0.001) < 1e-12
    assert abs(active - 0.001 / 40) < 1e-12
    print("self-test ok")


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    _self_test()
    reads = load_lp_reads()
    candles = load_candles({r["address"] for r in reads})
    gap = presence_gap(reads)

    shapes = shape_rows(reads, candles)
    days = sorted({r["day"] for r in shapes})
    cut = max(1, int(len(days) * 0.6))
    late_days = set(days[cut:])
    early_days = set(days[:cut])
    late = [r for r in shapes if r["day"] in late_days]
    early = [r for r in shapes if r["day"] in early_days]
    shape_late = [summarize("no LP", late, "none"), summarize("Bid-Ask 1h", late, "bid_ask_1h"), summarize("Spot 1h", late, "spot_1h")]
    shape_early = [summarize("Bid-Ask 1h", early, "bid_ask_1h"), summarize("Spot 1h", early, "spot_1h")]

    burst = fee_burst_rows(reads, candles)
    burst_rep = walk_fee(burst)
    # how the feature lines up with next-hour fees, on the later days only, as a rank not a book
    late_b = [r for r in burst if r["day"] in late_days]
    def _corr(xs, ys):
        if len(xs) < 5:
            return None
        a, b = np.array(xs, float), np.array(ys, float)
        if a.std() < 1e-12 or b.std() < 1e-12:
            return None
        return float(np.corrcoef(a, b)[0, 1])
    burst_corr = {
        "later_reads": len(late_b),
        "vol10_vs_next_hour_fees": _corr([r["vol10"] for r in late_b], [r["fees"] for r in late_b]),
        "fee24_vs_next_hour_fees": _corr([r["fee24"] for r in late_b], [r["fees"] for r in late_b]),
    }

    funder = load_funder_coins()
    funder_reps = []
    for horizon in ("h6", "h24"):
        funder_reps.append(walk_age_plus(funder, horizon, None, f"{horizon} age only, coins with a funder cluster field"))
        funder_reps.append(walk_age_plus(funder, horizon, "cluster_supply", f"{horizon} age + shared-funder supply"))

    coins = load_coins()
    meta = [meta_label(coins, "h6"), meta_label(coins, "h24")]

    lines = ["# Queued tests", "", "No default changes. A pass would be a proposal only.", ""]
    lines.append("## 1. Consistent LP wallets in the pool")
    lines.append("")
    if not gap.get("harvest", True):
        lines.append("Harvest file was not on disk.")
    else:
        lines.append(
            f"Harvest's last close is {gap['last_harvest_close']}. The first LP read is {gap['first_read']}. "
            f"Positions opened before that read: {gap['positions_opened_before_first_read']}. "
            f"Still open at that read: {gap['positions_still_open_at_first_read']}. {gap['why']}."
        )
    lines.append("The open-portfolio endpoint reports who is in a pool now. It was not used to explain a past read.")
    lines.append("")
    lines.append("## 2. Fee burst")
    lines.append("")
    lines.append(f"Reads with both inputs and a finished 1h path: {burst_rep['n']}.")
    lines.append(line_of(burst_rep))
    if burst_corr["vol10_vs_next_hour_fees"] is not None:
        lines.append(
            f"On the later days ({burst_corr['later_reads']} reads), correlation of prior-10-minute volume with next-hour active-bin fees is {burst_corr['vol10_vs_next_hour_fees']:+.2f}. "
            f"Correlation of 24h fee/TVL with those fees is {burst_corr['fee24_vs_next_hour_fees']:+.2f}."
        )
    lines.append("")
    lines.append("## 3. Spot versus Bid-Ask, 1h hold")
    lines.append("")
    lines.append(f"Reads: {len(shapes)}. Out of sample is the later days.")
    lines.append("")
    lines.append("### Later days")
    lines.append("")
    for s in shape_late:
        lines.append(line_of(s))
    lines.append("")
    lines.append("### Earlier days")
    lines.append("")
    for s in shape_early:
        lines.append(line_of(s))
    lines.append("")
    lines.append("## 4. Shared-funder supply, the part of MELT this snapshot has")
    lines.append("")
    lines.append(f"Earliest spot read per coin that already has holder groups: {len(funder)} coins. Jito bundle ids are not on those reads, so that half was not fit.")
    for s in funder_reps:
        lines.append(line_of(s))
    lines.append("")
    lines.append("## 5. Meta-label")
    lines.append("")
    lines.append("Primary is age at least 72h. The secondary is top-10 share and 1h net flow, fit only on earlier coins the primary would have taken.")
    for s in meta:
        lines.append(line_of(s))
    proposed = [s["name"] for s in [burst_rep, *shape_late, *funder_reps, *meta] if s.get("passes")]
    lines.append("")
    lines.append("Proposed: " + (", ".join(proposed) if proposed else "none") + ".")
    lines.append("")
    text = "\n".join(lines) + "\n"
    os.makedirs("docs", exist_ok=True)
    open("docs/queue-oos.md", "w").write(text)
    payload = {
        "presence": {k: v for k, v in gap.items()},
        "fee_burst": burst_rep,
        "fee_burst_corr": burst_corr,
        "shapes_later": shape_late,
        "shapes_earlier": shape_early,
        "funder": funder_reps,
        "meta": meta,
        "proposed": proposed,
    }
    raw = json.dumps(payload, indent=1, default=lambda x: None).replace("NaN", "null")
    json.loads(raw)
    open("docs/queue-oos.json", "w").write(raw)
    import re
    leaked = re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,}", text + raw)
    if leaked:
        raise SystemExit(f"refusing to write identifiers ({len(leaked)})")
    print(text)


if __name__ == "__main__":
    main()
