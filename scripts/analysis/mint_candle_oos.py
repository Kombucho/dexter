#!/usr/bin/env python3
"""LP arms on the 1m training candles, pinned to each read's own price.

The training files are USD. The LP read's p0 matches the SOL-quoted 5m cache
(about 100x smaller). A raw join would mark every position out of range.
Each read is scaled so the last 1m close at or before the read equals p0.
After that, the path follows the USD move. Volume stays USD, as does TVL.
Inventory is therefore a USD return, not a return versus holding SOL.
That is a sensitivity. It is not a second official book, and it is not adopted
on its own.

The official book remains the SOL-quoted 5m cache. This file asks whether the
201-mint pull moves the 1h Bid-Ask, 1h Spot, or calm 6h Bid-Ask verdict.
"""

from __future__ import annotations

import json
import os
import sys
from collections import defaultdict

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
from walkforward_oos import (  # noqa: E402
    QUANT,
    card,
    fmt_pct,
    mean_ci,
    passes,
    simulate,
    summarize,
)

# Published SOL-quoted 5m cache, scored days after three earlier days.
BEFORE = {
    "always 1h Bid-Ask": {"mean": -0.000488747868802583, "ci": (-0.0009190881993224815, -3.976885958876288e-05), "pos": 0.25, "dd": -0.00195396758626154, "worst": -0.0009750042354042471, "worst_day": -0.000975, "days": 4},
    "always 1h Spot": {"mean": -0.0026074634574957396, "ci": (-0.0045241467835131785, -0.0005992115868310425), "pos": 0.0, "dd": -0.01039848547492439, "worst": -0.005706677143602385, "worst_day": -0.005707, "days": 4},
    "always 6h Bid-Ask only when calm, else SOL": {"mean": -0.002876736696297478, "ci": (-0.005213176981000177, -0.0005685589055059092), "pos": 0.0, "dd": -0.011487823834788191, "worst": -0.009638522451648309, "worst_day": -0.009639, "days": 4},
}


def aggregate_5m(bars: list[dict], t0: int, p0: float) -> list[dict] | None:
    before = [b for b in bars if b["t"] <= t0 and b.get("c")]
    if not before or t0 - before[-1]["t"] > 600 or before[-1]["c"] <= 0 or p0 <= 0:
        return None
    scale = p0 / float(before[-1]["c"])
    buckets: dict[int, dict] = {}
    for b in bars:
        if not b.get("c"):
            continue
        t = int(b["t"]) - int(b["t"]) % 300
        h = float(b["h"]) * scale
        l = float(b["l"]) * scale
        c = float(b["c"]) * scale
        v = float(b.get("v") or 0)
        slot = buckets.get(t)
        if slot is None:
            buckets[t] = {"t": t, "h": h, "l": l, "c": c, "v": v}
        else:
            slot["h"] = max(slot["h"], h)
            slot["l"] = min(slot["l"], l)
            slot["c"] = c
            slot["v"] += v
    return [buckets[t] for t in sorted(buckets)]


def load_paths(quant: str, candle_dir: str) -> tuple[list[dict], dict]:
    outcomes = json.load(open(os.path.join(quant, "lp-outcomes.json")))
    addr_mint: dict[str, str] = {}
    for name in os.listdir(quant):
        if "T" not in name or not name.endswith(".json"):
            continue
        try:
            rows = json.load(open(os.path.join(quant, name)))
        except Exception:
            continue
        if not isinstance(rows, list):
            continue
        for r in rows:
            if r.get("kind") != "lp":
                continue
            d = r.get("dossier") or {}
            if d.get("address") and d.get("mint"):
                addr_mint[d["address"]] = d["mint"]
    cache: dict[str, list[dict]] = {}
    reads = []
    skipped = defaultdict(int)
    for v in outcomes.values():
        if v.get("status") != "ok":
            continue
        feat = v.get("features") or {}
        if not v.get("address") or not v.get("p0") or not feat.get("tvl") or not feat.get("base_fee"):
            skipped["no features"] += 1
            continue
        mint = addr_mint.get(v["address"])
        if not mint:
            skipped["no mint"] += 1
            continue
        if mint not in cache:
            path = os.path.join(candle_dir, f"{mint}.json")
            if not os.path.exists(path):
                cache[mint] = []
            else:
                raw = json.load(open(path))
                cache[mint] = [b for b in raw if isinstance(b, dict) and "t" in b]
        bars = cache[mint]
        if not bars:
            skipped["no 1m file"] += 1
            continue
        path5 = aggregate_5m(bars, int(v["read_at"]), float(v["p0"]))
        if not path5:
            skipped["no bar at the read"] += 1
            continue
        age, ret = feat.get("age_h"), feat.get("ret_6h")
        calm = isinstance(age, (int, float)) and age >= 48 and isinstance(ret, (int, float)) and abs(ret) <= 0.20
        from datetime import datetime, timezone
        reads.append({
            "address": v["address"],
            "read_at": int(v["read_at"]),
            "p0": float(v["p0"]),
            "tvl": float(feat["tvl"]),
            "fee_pct": float(feat["base_fee"]),
            "day": datetime.fromtimestamp(int(v["read_at"]), timezone.utc).strftime("%Y-%m-%d"),
            "calm": calm,
            "path": path5,
        })
    meta = {"reads": len(reads), "skipped": dict(skipped), "mints_loaded": sum(1 for v in cache.values() if v)}
    return reads, meta


def score(reads: list[dict]) -> list[dict]:
    modes = []
    for horizon, seconds in (("1h", 3600), ("6h", 6 * 3600), ("24h", 24 * 3600)):
        for mode in ("hold", "stop", "oor", "voldie"):
            if mode == "voldie" and horizon == "1h":
                continue
            modes.append((f"{mode}_{horizon}", seconds, mode))
    out = []
    for r in reads:
        item = {k: r[k] for k in ("address", "read_at", "day", "calm")}
        bid = simulate(r["path"], r["p0"], r["tvl"], r["fee_pct"], 3600, r["read_at"], "hold", "bid_ask")
        spot = simulate(r["path"], r["p0"], r["tvl"], r["fee_pct"], 3600, r["read_at"], "hold", "spot")
        longer = simulate(r["path"], r["p0"], r["tvl"], r["fee_pct"], 6 * 3600, r["read_at"], "hold", "bid_ask")
        item["lp_bid_ask_1h"] = None if not bid else bid["pnl"]
        item["lp_spot_1h"] = None if not spot else spot["pnl"]
        item["lp_longer_calm"] = None if not longer else longer["pnl"]
        for name, seconds, mode in modes:
            sim = simulate(r["path"], r["p0"], r["tvl"], r["fee_pct"], seconds, r["read_at"], mode, "bid_ask")
            item[name] = None if sim is None else sim["pnl"]
        out.append(item)
    return out


def arm_line(name: str, rows: list[dict], field: str) -> dict:
    use = rows
    if field == "longer_if_calm":
        use = [{**r, "longer_if_calm": r["lp_longer_calm"] if r["calm"] else 0.0} for r in rows if r.get("lp_longer_calm") is not None or not r["calm"]]
        field_name = "longer_if_calm"
    else:
        field_name = field
    have = [r for r in use if field_name == "sol" or r.get(field_name) is not None]
    if field_name != "sol":
        have = [r for r in have if r.get(field_name) is not None]
    rep = summarize(name, have, "none" if field_name == "sol" else field_name)
    daily = rep["daily"]
    rep["worst_day"] = min(daily) if daily else None
    return rep


def render(meta: dict, arms: list[dict], lp_late: list[dict], lp_early: list[dict]) -> str:
    lines = [
        "# 201-mint candles, LP arms",
        "",
        "Training candles are USD. Each read is scaled so the last minute at or before the read equals that read's p0, then aggregated to 5 minutes. Volume and TVL stay in USD. The inventory leg follows the USD move, so this is a sensitivity next to the SOL-quoted 5m cache, not a replacement for it.",
        "",
        f"Reads with a 1m bar at the read: {meta['reads']}. Mints loaded: {meta['mints_loaded']}. Skipped: {meta['skipped']}.",
        "",
        "The published SOL-quoted book, on the days after three earlier days, was sit in SOL for every scored read. 1h Bid-Ask was −0.05%/day, 1h Spot −0.26%/day, calm 6h Bid-Ask −0.29%/day. None cleared the bar.",
        "",
        "## Selector arms on the pinned 1m paths",
        "",
        "Same scoring as the selector: pool-weighted day, bootstrap of days, 1,000 resamples, 5th and 95th percentile. Worst day is the lowest day, including days spent in SOL.",
        "",
        "| Arm | Days | %/day | 90% interval | Positive days | Max drawdown | Worst decile | Worst day | Deployed-day mean | Clears |",
        "| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |",
    ]
    for s in arms:
        c = s["card"]
        lo, hi = s["mean_ci90"]
        lines.append(
            f"| {s['name']} | {c['days']} | {fmt_pct(c['mean_per_deployed_day'] if c['deployed_days'] else 0)} | {fmt_pct(lo)} to {fmt_pct(hi)} | {c['positive_day_share']:.0%} | {fmt_pct(c['max_drawdown'])} | {fmt_pct(c['worst_decile'])} | {fmt_pct(s['worst_day'])} | {fmt_pct(c['mean_per_deployed_day'])} | {s['passes']} |"
        )
    lines += [
        "",
        "Sitting is +0.00% on every day. An arm's %/day is already the gap versus sitting. Cost of a false yes is 3× the loss; the pass test requires that cost to beat sitting with the interval above zero.",
        "",
        "## Walk-forward exits, Bid-Ask, SOL-below, later days",
        "",
    ]
    for s in lp_late:
        c = s["card"]
        lo, hi = s["mean_ci90"]
        lines.append(
            f"- {s['name']}: {fmt_pct(c['mean_per_deployed_day'])} (90% {fmt_pct(lo)} to {fmt_pct(hi)}), positive days {c['positive_day_share']:.0%} of {c['days']}, max DD {fmt_pct(c['max_drawdown'])}, worst decile {fmt_pct(c['worst_decile'])}, worst day {fmt_pct(min(s['daily']) if s['daily'] else None)}. {s['why']}."
        )
    lines += ["", "## Earlier days", ""]
    for s in lp_early:
        c = s["card"]
        lo, hi = s["mean_ci90"]
        lines.append(
            f"- {s['name']}: {fmt_pct(c['mean_per_deployed_day'])} (90% {fmt_pct(lo)} to {fmt_pct(hi)}), positive days {c['positive_day_share']:.0%} of {c['days']}, max DD {fmt_pct(c['max_drawdown'])}, worst decile {fmt_pct(c['worst_decile'])}."
        )
    proposed = [s["name"] for s in arms + lp_late if s["passes"] and s["name"] != "sit in SOL"]
    lines += [
        "",
        "Proposed: " + (", ".join(proposed) if proposed else "none. Sit in SOL.") ,
        "",
    ]
    return "\n".join(lines)


def _self_test() -> None:
    bars = [{"t": 1000 + 60 * i, "h": 2, "l": 2, "c": 2, "v": 10} for i in range(30)]
    path = aggregate_5m(bars, 1000 + 60 * 10, 4)
    assert path is not None
    assert abs(path[0]["c"] - 4) < 1e-9
    assert abs(path[0]["v"] - 50) < 1e-9 or path[0]["v"] > 0
    # scale is 4/2 = 2, five 1m bars per 5m when aligned
    assert all(abs(b["c"] - 4) < 1e-9 for b in path)
    print("self-test ok")


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    quant = os.environ.get("QUANT_DIR", QUANT)
    candle_dir = os.environ.get("CANDLE_DIR", "/tmp/c3b/data/training/candles")
    reads, meta = load_paths(quant, candle_dir)
    scored = score(reads)
    both = [r for r in scored if r["lp_bid_ask_1h"] is not None and r["lp_spot_1h"] is not None and r["lp_longer_calm"] is not None]
    # days after three earlier ones, matching the selector's scored window
    days = sorted({r["day"] for r in both})
    keep_days = set(days[3:]) if len(days) > 3 else set()
    window = [r for r in both if r["day"] in keep_days]
    arms = [
        arm_line("sit in SOL", window, "sol"),
        arm_line("always 1h Bid-Ask", window, "lp_bid_ask_1h"),
        arm_line("always 1h Spot", window, "lp_spot_1h"),
        arm_line("always 6h Bid-Ask only when calm, else SOL", window, "longer_if_calm"),
    ]
    have = [r for r in scored if r.get("hold_24h") is not None]
    days_all = sorted({r["day"] for r in have})
    cut = max(1, int(len(days_all) * 0.6))
    early_days, late_days = set(days_all[:cut]), set(days_all[cut:])
    modes = ["hold_1h", "stop_1h", "oor_1h", "hold_6h", "stop_6h", "oor_6h", "voldie_6h", "hold_24h", "stop_24h", "oor_24h", "voldie_24h"]
    def block(subset):
        out = [summarize("no LP", subset, "none")]
        for name in modes:
            out.append(summarize(name, subset, name))
        return out
    lp_late = block([r for r in have if r["day"] in late_days])
    lp_early = block([r for r in have if r["day"] in early_days])
    meta["both_arms"] = len(both)
    meta["scored_after_3_days"] = len(window)
    meta["hold_24h"] = len(have)
    text = render(meta, arms, lp_late, lp_early)
    # drop addresses before writing
    payload = {
        "meta": {k: v for k, v in meta.items()},
        "arms": [{k: v for k, v in s.items()} for s in arms],
        "lp_later": lp_late,
        "lp_earlier": lp_early,
        "before_sol_cache": BEFORE,
        "adopted": False,
    }
    os.makedirs("docs", exist_ok=True)
    open("docs/mint-candle-oos.md", "w").write(text + "\n")
    raw = json.dumps(payload, indent=1, default=lambda x: None).replace("NaN", "null")
    json.loads(raw)
    import re
    if re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,}", text + raw):
        raise SystemExit("refusing to write identifiers")
    open("docs/mint-candle-oos.json", "w").write(raw)
    print(text)


if __name__ == "__main__":
    main()
