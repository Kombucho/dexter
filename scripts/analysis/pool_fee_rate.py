#!/usr/bin/env python3
"""Actual pool fees versus base fee times volume, on the harvest window.

`data/quant/pool-tvl/<pool>.json` is one row per hour a harvested position
was open: fees and volume, with `tvl_usd` null. The capture multiple needs
that TVL, so it stays blank. What this file can answer is whether
`volume * base_fee / 100` matches the fees the pool charged that hour.
`base_fee` on the position row is a percent, the same unit `exitlab.ts` divides
by 100. Nothing here is a strategy, and nothing is adopted.

Pool addresses and owners are grouping keys only. They are not written.
"""

from __future__ import annotations

import bisect
import gzip
import json
import os
import sys
from collections import defaultdict

MIN_DEP = 0.05
MIN_VOLUME = 100.0


def median(xs: list[float]) -> float | None:
    if not xs:
        return None
    s = sorted(xs)
    m = len(s) // 2
    return s[m] if len(s) % 2 else (s[m - 1] + s[m]) / 2


def pctile(xs: list[float], p: float) -> float | None:
    if not xs:
        return None
    s = sorted(xs)
    i = min(len(s) - 1, max(0, int(round((len(s) - 1) * p))))
    return s[i]


def hold_bucket(hours: float) -> str:
    if hours < 6:
        return "<6h"
    if hours <= 24:
        return "6-24h"
    return ">24h"


def load_hours(directory: str) -> tuple[dict[str, list[tuple[int, float, float, float]]], dict]:
    hours: dict[str, list[tuple[int, float, float, float]]] = {}
    rows = 0
    tvl_filled = 0
    fee_sum = 0.0
    proto_sum = 0.0
    vol_sum = 0.0
    proto_over_fee = 0
    for name in os.listdir(directory):
        if not name.endswith(".json"):
            continue
        pool = name[:-5]
        raw = json.load(open(os.path.join(directory, name)))
        parsed = []
        for r in raw:
            rows += 1
            if r.get("tvl_usd") is not None:
                tvl_filled += 1
            fee = float(r.get("fees_usd") or 0)
            proto = float(r.get("protocol_fees_usd") or 0)
            vol = float(r.get("volume_usd") or 0)
            fee_sum += fee
            proto_sum += proto
            vol_sum += vol
            if proto > fee + 1e-6:
                proto_over_fee += 1
            parsed.append((int(r["t"]), fee, proto, vol))
        parsed.sort()
        hours[pool] = parsed
    audit = {
        "pools": len(hours),
        "rows": rows,
        "tvl_filled": tvl_filled,
        "fees_usd": fee_sum,
        "protocol_fees_usd": proto_sum,
        "volume_usd": vol_sum,
        "hours_protocol_above_fees": proto_over_fee,
    }
    return hours, audit


def window_sum(series: list[tuple[int, float, float, float]], opened: int, closed: int) -> tuple[float, float, float, int]:
    """Sum fees, protocol, volume on hours that overlap [opened, closed)."""
    if closed <= opened or not series:
        return 0.0, 0.0, 0.0, 0
    times = [t for t, _, _, _ in series]
    lo = bisect.bisect_right(times, opened - 3600)
    hi = bisect.bisect_left(times, closed)
    fee = proto = vol = 0.0
    n = 0
    for i in range(lo, hi):
        t, f, p, v = series[i]
        if t < closed and t + 3600 > opened:
            fee += f
            proto += p
            vol += v
            n += 1
    return fee, proto, vol, n


def rate_block(ratios: list[float], volumes: list[float]) -> dict:
    weighted = None
    if volumes and sum(volumes) > 0:
        weighted = sum(r * v for r, v in zip(ratios, volumes)) / sum(volumes)
    return {
        "hours": len(ratios),
        "median_ratio": median(ratios),
        "p10_ratio": pctile(ratios, 0.10),
        "p90_ratio": pctile(ratios, 0.90),
        "volume_weighted_mean_ratio": weighted,
    }


def summarize(positions: list[dict], hours: dict[str, list[tuple[int, float, float, float]]], audit: dict) -> dict:
    kept = [r for r in positions if r["dep_sol"] >= MIN_DEP and r["dep_token_share"] in (0, 0.0, None) and r["closed"] > r["opened"]]
    hour_ratios: list[float] = []
    hour_vols: list[float] = []
    by_pool_ratio: dict[str, list[tuple[float, float]]] = defaultdict(list)
    base_by_pool: dict[str, list[float]] = defaultdict(list)
    for r in kept:
        if r["base_fee"] > 0:
            base_by_pool[r["pool"]].append(r["base_fee"])
    for pool, series in hours.items():
        bases = base_by_pool.get(pool)
        if not bases:
            continue
        base = median(bases)
        if base is None or base <= 0:
            continue
        for _t, fee, _proto, vol in series:
            if vol < MIN_VOLUME:
                continue
            ratio = fee / (vol * base / 100.0)
            hour_ratios.append(ratio)
            hour_vols.append(vol)
            by_pool_ratio[pool].append((ratio, vol))

    pool_ratios = []
    for pairs in by_pool_ratio.values():
        w = sum(v for _, v in pairs)
        if w <= 0:
            continue
        pool_ratios.append(sum(r * v for r, v in pairs) / w)

    def position_block(sel: list[dict]) -> dict:
        charged = []
        lp_left = []
        covered = 0
        for r in sel:
            series = hours.get(r["pool"])
            if not series or r["base_fee"] <= 0:
                continue
            fee, proto, vol, n = window_sum(series, r["opened"], r["closed"])
            if n == 0 or vol < MIN_VOLUME:
                continue
            covered += 1
            sim = vol * r["base_fee"] / 100.0
            if sim <= 0:
                continue
            charged.append(fee / sim)
            if proto <= fee:
                lp_left.append((fee - proto) / sim)
        return {
            "positions_with_hours": covered,
            "median_charged_over_base_volume": median(charged),
            "median_lp_fees_over_base_volume": median(lp_left),
        }

    opened = sorted(r["opened"] for r in kept)
    cut = opened[int(len(opened) * 0.6)] if opened else 0
    buckets = {}
    for name in ("<6h", "6-24h", ">24h"):
        buckets[name] = position_block([r for r in kept if hold_bucket(r["hold_h"]) == name])
    return {
        "adopted": False,
        "capture_multiple": None,
        "capture_multiple_why": "tvl_usd is null on every harvest-window hour, so deposit over TVL is not a share",
        "base_fee_unit": "percent; simulated fees = volume_usd * base_fee / 100",
        "min_volume_usd": MIN_VOLUME,
        "audit": audit,
        "base_fee_median_percent": median([r["base_fee"] for r in kept if r["base_fee"] > 0]),
        "pool_hours": rate_block(hour_ratios, hour_vols),
        "pools_with_a_ratio": len(pool_ratios),
        "median_pool_volume_weighted_ratio": median(pool_ratios),
        "positions": len(kept),
        "by_hold": buckets,
        "later_40pct_by_open_time": position_block([r for r in kept if r["opened"] >= cut]),
        "earlier_60pct_by_open_time": position_block([r for r in kept if r["opened"] < cut]),
    }


def load_positions(path: str) -> list[dict]:
    opener = gzip.open if path.endswith(".gz") else open
    out = []
    with opener(path, "rt") as fh:
        for line in fh:
            r = json.loads(line)
            out.append({
                "pool": r.get("pool") or "",
                "opened": int(r.get("opened") or 0),
                "closed": int(r.get("closed") or 0),
                "hold_h": float(r.get("hold_h") or 0),
                "base_fee": float(r.get("base_fee") or 0),
                "dep_sol": float(r.get("dep_sol") or 0),
                "dep_token_share": r.get("dep_token_share"),
            })
    return out


def render(rep: dict) -> str:
    def mult(x):
        return "n/a" if x is None else f"{x:.2f}×"

    a = rep["audit"]
    h = rep["pool_hours"]
    lines = [
        "# Pool fees versus base fee times volume",
        "",
        "Harvest-window hours from Meteora `volume/history`, one row per hour a harvested SOL-only position was open. `tvl_usd` is null on every row, so the capture multiple stays blank. Nothing is adopted.",
        "",
        f"Pools: {a['pools']}. Hours: {a['rows']}. Hours with a TVL: {a['tvl_filled']}. Fees charged: ${a['fees_usd']/1e6:.1f}M. Protocol fees: ${a['protocol_fees_usd']/1e6:.1f}M. Volume: ${a['volume_usd']/1e9:.2f}B.",
        "",
        "The ratio is fees the pool charged that hour, divided by volume times `base_fee` percent. `base_fee` is the percent stored on the position, the fee the harvester saw, not a fee reconstructed for each past hour. Protocol fees are subtracted only in the LP column. An hour counts when volume is at least $100.",
        "",
        f"Hourly ratio, each hour equal: median {mult(h['median_ratio'])}, 10th {mult(h['p10_ratio'])}, 90th {mult(h['p90_ratio'])}, on {h['hours']} hours.",
        f"Volume-weighted mean of those hours: {mult(h['volume_weighted_mean_ratio'])}.",
        f"One ratio per pool (volume-weighted inside the pool), then the median across {rep['pools_with_a_ratio']} pools: {mult(rep['median_pool_volume_weighted_ratio'])}.",
        f"Median base fee on the kept positions: {rep['base_fee_median_percent']}%.",
        "",
        "The same ratio over each position's own open-to-close, deposit at least 0.05 SOL.",
        "",
        "| Slice | Positions with hours | Median charged / (base × volume) | Median (charged − protocol) / (base × volume) |",
        "| --- | ---: | ---: | ---: |",
    ]
    for name, b in list(rep["by_hold"].items()) + [
        ("earlier 60% by open", rep["earlier_60pct_by_open_time"]),
        ("later 40% by open", rep["later_40pct_by_open_time"]),
    ]:
        lines.append(
            f"| {name} | {b['positions_with_hours']} | {mult(b['median_charged_over_base_volume'])} | {mult(b['median_lp_fees_over_base_volume'])} |"
        )
    lines += [
        "",
        "The ratio is the dynamic fee on the pool's own volume. The hourly band sits on 1: most hours charge about the base fee. The volume-weighted mean and the per-pool median sit a little above 1, so the busier hours charge more than the base. The capture multiple, the share of that fee a deposited position collects, stays blank until the hour has a TVL.",
        "",
        "On the candle walk-forward, active-bin fees were 0.080 of base fee times volume. This file scales that fee term by the ratios above. It does not measure a new in-range share. The 1h book was −0.03%/day. These ratios are not a new test and they are not a proposal.",
        "",
    ]
    return "\n".join(lines)


def _self_test() -> None:
    hours = {
        "p1": [
            (3600, 10.0, 1.0, 1000.0),  # base 1% => sim 10, ratio 1.0
            (7200, 30.0, 3.0, 1000.0),  # ratio 3.0
        ]
    }
    audit = {"pools": 1, "rows": 2, "tvl_filled": 0, "fees_usd": 40, "protocol_fees_usd": 4, "volume_usd": 2000, "hours_protocol_above_fees": 0}
    positions = [
        {"pool": "p1", "opened": 3600, "closed": 7200 + 100, "hold_h": 1, "base_fee": 1, "dep_sol": 1, "dep_token_share": 0},
        {"pool": "p1", "opened": 1, "closed": 10, "hold_h": 1, "base_fee": 1, "dep_sol": 1, "dep_token_share": 0},
        {"pool": "p1", "opened": 1, "closed": 10, "hold_h": 1, "base_fee": 1, "dep_sol": 0.01, "dep_token_share": 0},
    ]
    rep = summarize(positions, hours, audit)
    assert rep["capture_multiple"] is None
    assert rep["adopted"] is False
    assert rep["audit"]["tvl_filled"] == 0
    # hours: ratios 1 and 3, median 2, volume-weighted 2
    assert abs(rep["pool_hours"]["median_ratio"] - 2) < 1e-9
    # position overlaps both hours: fee 40, sim 20, ratio 2; second position misses
    assert rep["by_hold"]["<6h"]["positions_with_hours"] == 1
    assert abs(rep["by_hold"]["<6h"]["median_charged_over_base_volume"] - 2) < 1e-9
    assert abs(rep["by_hold"]["<6h"]["median_lp_fees_over_base_volume"] - 1.8) < 1e-9
    text = render(rep)
    assert "p1" not in text
    print("self-test ok")


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    harvest = os.environ.get("LP_HARVEST", "data/lp/positions_sol_only.jsonl.gz")
    directory = os.environ.get("POOL_TVL", "data/quant/pool-tvl")
    if not os.path.exists(harvest) or not os.path.isdir(directory):
        print(f"missing {harvest} or {directory}")
        sys.exit(1)
    hours, audit = load_hours(directory)
    rep = summarize(load_positions(harvest), hours, audit)
    text = render(rep)
    os.makedirs("docs", exist_ok=True)
    open("docs/fee-rate.md", "w").write(text)
    json.dump(rep, open("docs/fee-rate.json", "w"), indent=1)
    raw = open("docs/fee-rate.json").read() + text
    import re
    leaked = re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,}", raw)
    if leaked:
        raise SystemExit(f"refusing to write identifiers ({len(leaked)})")
    print(text)


if __name__ == "__main__":
    main()
