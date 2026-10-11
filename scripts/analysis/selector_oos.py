#!/usr/bin/env python3
"""Strategy selector, walk-forward. The menu's capital arms are fit only on earlier days.

Locked before the run.

  sol              return 0
  lp_bid_ask_1h    1h SOL-below, Bid-Ask, fees only in bins the candle traded
  lp_spot_1h       1h SOL-below, Spot, same fees
  lp_longer_calm   6h SOL-below, Bid-Ask, offered only when the pool's coin is
                   at least 48h old and the prior 6h return is inside ±20%

Watch and avoid deploy nothing, so they tie sol and the tie stays sol.
An arm is eligible from its own past only: 3 days, mean above 0, 90% interval
above 0, drawdown inside 10%, worst decile inside 5%, half the days positive.
The eligible arm with the highest mean is taken. Equal means stay in SOL.

A false yes costs 3 times the loss. A false no costs the missed gain.
The selector is proposed only if its own out-of-sample book clears that bar
and beats sitting. Otherwise the printed choice stays sit in SOL.
"""

from __future__ import annotations

import json
import math
import os
import sys
from collections import defaultdict

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
from walkforward_oos import (  # noqa: E402
    QUANT,
    card,
    decision_cost,
    load_candles,
    load_lp_reads,
    mean_ci,
    passes,
    simulate,
)

ARMS = ("lp_bid_ask_1h", "lp_spot_1h", "lp_longer_calm")


def clears(a: dict) -> bool:
    return a["days"] >= 3 and a["mean"] > 0 and a["ci_lo"] > 0 and a["max_dd"] >= -0.10 and a["worst"] >= -0.05 and a["pos"] >= 0.5


def pick(records: list[dict]) -> str:
    ok = [a for a in records if clears(a)]
    if not ok:
        return "sol"
    best = max(a["mean"] for a in ok)
    top = [a for a in ok if a["mean"] == best]
    if len(top) != 1:
        return "sol"
    return top[0]["arm"]


def fmt_pct(x) -> str:
    if x is None or not isinstance(x, (int, float)) or not math.isfinite(x):
        return "n/a"
    return f"{x * 100:+.2f}%"


def arm_stat(daily: np.ndarray, arm: str) -> dict:
    c = card(daily)
    deployed = daily[np.abs(daily) > 1e-15]
    lo, _hi = mean_ci(deployed if len(deployed) else daily)
    return {
        "arm": arm,
        "days": c["deployed_days"],
        "mean": c["mean_per_deployed_day"],
        "ci_lo": lo,
        "max_dd": c["max_drawdown"],
        "worst": c["worst_decile"],
        "pos": c["positive_deployed_share"],
    }


def daily_of(rows: list[dict], field: str) -> np.ndarray:
    by = defaultdict(lambda: defaultdict(list))
    for r in rows:
        by[r["day"]][r["address"]].append(r[field])
    if not by:
        return np.array([])
    return np.array([float(np.mean([float(np.mean(v)) for v in by[d].values()])) for d in sorted(by)])


def book_report(name: str, rows: list[dict], field: str) -> dict:
    """field 'sol' is zeros. Otherwise the row field is the return taken on every read."""
    by = defaultdict(lambda: defaultdict(list))
    for r in rows:
        ret = 0.0 if field == "sol" else r[field]
        by[r["day"]][r["address"]].append((ret, field != "sol"))
    days = sorted(by)
    daily, take, sit = [], [], []
    for d in days:
        pool_ret, pool_take, pool_sit = [], [], []
        for rs in by[d].values():
            m = float(np.mean([x[0] for x in rs]))
            pool_ret.append(m)
            pool_take.append(float(np.mean([decision_cost(x[1], x[0]) for x in rs])))
            pool_sit.append(float(np.mean([decision_cost(False, x[0]) for x in rs])))
        daily.append(float(np.mean(pool_ret)))
        take.append(float(np.mean(pool_take)))
        sit.append(float(np.mean(pool_sit)))
    daily_a = np.array(daily)
    take_a, sit_a = np.array(take), np.array(sit)
    c = card(daily_a)
    deployed = daily_a[np.abs(daily_a) > 1e-15]
    if field == "sol":
        ok, why = False, "the default"
    else:
        ok, why = passes(c, daily_a, take_a, sit_a)
    return {
        "name": name, "days": days, "daily": [round(float(x), 6) for x in daily_a], "card": c,
        "mean_ci90": list(mean_ci(deployed if len(deployed) else daily_a)),
        "cost_take": float(take_a.mean()) if len(take_a) else None,
        "cost_sit": float(sit_a.mean()) if len(sit_a) else None,
        "passes": ok, "why": why,
    }


def policy_rows(rows: list[dict]) -> tuple[list[dict], dict]:
    days = sorted({r["day"] for r in rows})
    chosen = []
    counts = defaultdict(int)
    for d in days:
        train = [r for r in rows if r["day"] < d]
        test = [r for r in rows if r["day"] == d]
        if len({r["day"] for r in train}) < 3 or not test:
            continue
        stats = {}
        for calm in (False, True):
            bucket = [r for r in train if r["calm"] is calm]
            recs = []
            for arm in ARMS:
                if arm == "lp_longer_calm" and not calm:
                    continue
                series = daily_of(bucket, arm)
                if len(series) == 0:
                    continue
                recs.append(arm_stat(series, arm))
            stats[calm] = recs
        for r in test:
            arm = pick(stats[r["calm"]])
            ret = 0.0 if arm == "sol" else r[arm]
            counts[arm] += 1
            chosen.append({**r, "choice": arm, "book": ret})
    return chosen, dict(counts)


def line(s: dict) -> str:
    c = s["card"]
    lo, hi = s["mean_ci90"]
    return (
        f"- {s['name']}: mean/day {fmt_pct(c['mean_per_deployed_day'])} (90% {fmt_pct(lo)} to {fmt_pct(hi)}), "
        f"positive days {c['positive_day_share']:.0%} of {c['days']}, max DD {fmt_pct(c['max_drawdown'])}, "
        f"worst decile {fmt_pct(c['worst_decile'])}, cost {s['cost_take']:.4f} vs sitting {s['cost_sit']:.4f}. {s['why']}."
    )


def main() -> None:
    reads = load_lp_reads()
    outcomes = json.load(open(os.path.join(QUANT, "lp-outcomes.json")))
    feat = {}
    for v in outcomes.values():
        if v.get("status") != "ok":
            continue
        f = v.get("features") or {}
        feat[(v.get("address"), int(v.get("read_at") or 0))] = f
    candles = load_candles({r["address"] for r in reads})
    rows = []
    for r in reads:
        f = feat.get((r["address"], r["read_at"])) or {}
        age, ret = f.get("age_h"), f.get("ret_6h")
        calm = isinstance(age, (int, float)) and age >= 48 and isinstance(ret, (int, float)) and abs(ret) <= 0.20
        path = candles.get(r["address"])
        if not path:
            continue
        bid = simulate(path, r["p0"], r["tvl"], r["fee_pct"], 3600, r["read_at"], "hold", "bid_ask")
        spot = simulate(path, r["p0"], r["tvl"], r["fee_pct"], 3600, r["read_at"], "hold", "spot")
        longer = simulate(path, r["p0"], r["tvl"], r["fee_pct"], 6 * 3600, r["read_at"], "hold", "bid_ask")
        if not bid or not spot or not longer:
            continue
        rows.append({
            **r, "calm": calm,
            "lp_bid_ask_1h": bid["pnl"], "lp_spot_1h": spot["pnl"], "lp_longer_calm": longer["pnl"],
        })
    chosen, counts = policy_rows(rows)
    # single strategies on the same reads the selector scored
    scored_keys = {(r["address"], r["read_at"]) for r in chosen}
    same = [r for r in rows if (r["address"], r["read_at"]) in scored_keys]
    longer_book = []
    for r in same:
        longer_book.append({**r, "longer_if_calm": r["lp_longer_calm"] if r["calm"] else 0.0})
    reports = [
        book_report("selector", [{**r, "ret": r["book"]} for r in chosen], "ret"),
        book_report("always SOL", same, "sol"),
        book_report("always 1h Bid-Ask", same, "lp_bid_ask_1h"),
        book_report("always 1h Spot", same, "lp_spot_1h"),
        book_report("always 6h Bid-Ask only when calm, else SOL", longer_book, "longer_if_calm"),
    ]
    # fix selector cost: book_report treats field != sol as always-yes. For the selector, yes is choice != sol.
    # Rebuild the selector report properly.
    by = defaultdict(lambda: defaultdict(list))
    for r in chosen:
        by[r["day"]][r["address"]].append(r)
    days = sorted(by)
    daily, take, sit = [], [], []
    for d in days:
        pr, pt, ps = [], [], []
        for rs in by[d].values():
            pr.append(float(np.mean([x["book"] for x in rs])))
            pt.append(float(np.mean([decision_cost(x["choice"] != "sol", x["book"]) for x in rs])))
            ps.append(float(np.mean([decision_cost(False, x["book"]) for x in rs])))
        daily.append(float(np.mean(pr)))
        take.append(float(np.mean(pt)))
        sit.append(float(np.mean(ps)))
    daily_a, take_a, sit_a = np.array(daily), np.array(take), np.array(sit)
    c = card(daily_a)
    deployed = daily_a[np.abs(daily_a) > 1e-15]
    ok, why = passes(c, daily_a, take_a, sit_a)
    selector = {
        "name": "selector", "days": days, "daily": [round(float(x), 6) for x in daily_a], "card": c,
        "mean_ci90": list(mean_ci(deployed if len(deployed) else daily_a)),
        "cost_take": float(take_a.mean()) if len(take_a) else None,
        "cost_sit": float(sit_a.mean()) if len(sit_a) else None,
        "passes": ok, "why": why,
    }
    reports[0] = selector

    calm_n = sum(1 for r in rows if r["calm"])
    lines = [
        "# Strategy selector",
        "",
        "The printed choice stays sit in SOL unless this book clears the bar.",
        "",
        f"Reads with all three arms: {len(rows)}. Calm (age at least 48h and prior 6h return inside ±20%): {calm_n}.",
        f"Scored reads, after three earlier days: {len(chosen)}. Choices: " + ", ".join(f"{k} {v}" for k, v in sorted(counts.items())),
        "",
        "Per day, pool-weighted, the selector:",
        "",
    ]
    for d, v in zip(selector["days"], selector["daily"]):
        lines.append(f"- {d}: {fmt_pct(v)}")
    lines.append("")
    for s in reports:
        lines.append(line(s))
    lines.append("")
    lines.append("Proposed: " + ("the selector" if selector["passes"] else "none. Sit in SOL.") )
    lines.append("")
    text = "\n".join(lines) + "\n"
    os.makedirs("docs", exist_ok=True)
    open("docs/selector.md", "w").write(text)
    raw = json.dumps({"counts": counts, "calm_reads": calm_n, "reports": reports, "adopted": selector["passes"]}, indent=1, default=lambda x: None).replace("NaN", "null")
    json.loads(raw)
    open("docs/selector.json", "w").write(raw)
    import re
    if re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,}", text + raw):
        raise SystemExit("refusing to write identifiers")
    print(text)


if __name__ == "__main__":
    main()
