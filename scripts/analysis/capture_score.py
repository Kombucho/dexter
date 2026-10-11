#!/usr/bin/env python3
"""Fee numerator on closed SOL-only DLMM positions.

Capture = position fees / the fees the pool-average formula would have paid
over that position's own hours. Historical pool TVL is not on any endpoint
this file can read, so the multiple is left blank. A blank multiple is not
an LP-yes.

The file is the harvester's JSONL (one position per line). Owner, pool, and
mint are never printed.
"""

from __future__ import annotations

import gzip
import json
import os
import sys
from collections import defaultdict

MIN_DEP = 0.05


def hold_bucket(hours: float) -> str:
    if hours < 6:
        return "<6h"
    if hours <= 24:
        return "6-24h"
    return ">24h"


def median(xs: list[float]) -> float | None:
    if not xs:
        return None
    s = sorted(xs)
    m = len(s) // 2
    return s[m] if len(s) % 2 else (s[m - 1] + s[m]) / 2


def summarize(rows: list[dict]) -> dict:
    """rows: hold_h, fees_sol, pnl_sol, dep_sol, pool, opened, bins. No owner."""
    kept = [r for r in rows if r["dep_sol"] >= MIN_DEP and r["dep_token_share"] in (0, 0.0, None)]
    by_pool: dict[str, list[dict]] = defaultdict(list)
    for r in kept:
        by_pool[r["pool"]].append(r)
    opened = sorted(r["opened"] for r in kept)
    cut = opened[int(len(opened) * 0.6)] if opened else 0

    def block(sel: list[dict]) -> dict:
        pools: dict[str, list[dict]] = defaultdict(list)
        for r in sel:
            pools[r["pool"]].append(r)
        fee_pos = [r["fees_sol"] / r["dep_sol"] for r in sel]
        pnl_pos = [r["pnl_sol"] / r["dep_sol"] for r in sel]
        fee_pool = [median([x["fees_sol"] / x["dep_sol"] for x in v]) for v in pools.values()]
        pnl_pool = [median([x["pnl_sol"] / x["dep_sol"] for x in v]) for v in pools.values()]
        fee_pool = [x for x in fee_pool if x is not None]
        pnl_pool = [x for x in pnl_pool if x is not None]
        return {
            "positions": len(sel),
            "pools": len(pools),
            "median_fee_per_deposit": median(fee_pos),
            "median_pnl_per_deposit": median(pnl_pos),
            "pool_median_fee_per_deposit": median(fee_pool),
            "pool_median_pnl_per_deposit": median(pnl_pool),
        }

    buckets = {}
    for name in ("<6h", "6-24h", ">24h"):
        buckets[name] = block([r for r in kept if hold_bucket(r["hold_h"]) == name])
    later = [r for r in kept if r["opened"] >= cut]
    return {
        "positions": len(kept),
        "pools": len(by_pool),
        "min_deposit_sol": MIN_DEP,
        "capture_multiple": None,
        "capture_multiple_why": "historical pool TVL is not in this file and is not on the Meteora data API; today's TVL is not a denominator",
        "adopted": False,
        "by_hold": buckets,
        "later_40pct_by_open_time": block(later),
        "by_width": {
            "under_40_bins": block([r for r in kept if r["bins"] < 40]),
            "40_to_80_bins": block([r for r in kept if 40 <= r["bins"] <= 80]),
            "over_80_bins": block([r for r in kept if r["bins"] > 80]),
        },
    }


def load_jsonl(path: str) -> list[dict]:
    opener = gzip.open if path.endswith(".gz") else open
    out = []
    with opener(path, "rt") as fh:
        for line in fh:
            r = json.loads(line)
            dep = r.get("dep_sol") or 0
            out.append({
                "hold_h": float(r.get("hold_h") or 0),
                "fees_sol": float(r.get("fees_sol") or 0),
                "pnl_sol": float(r.get("pnl_sol") or 0),
                "dep_sol": float(dep),
                "dep_token_share": r.get("dep_token_share"),
                "pool": r.get("pool") or "",
                "opened": int(r.get("opened") or 0),
                "bins": int(r.get("bins") or 0),
            })
    return out


def render(rep: dict) -> str:
    def pct(x):
        return "n/a" if x is None else f"{x * 100:+.2f}%"

    lines = [
        "# SOL-only fee numerator",
        "",
        "Closed SOL-only positions, deposit at least 0.05 SOL. Fee and PnL are divided by the SOL deposited.",
        "The capture multiple is blank: the pool's TVL during those hours is not in the file.",
        "Nothing here is adopted.",
        "",
        f"Positions: {rep['positions']}. Pools: {rep['pools']}. Adopted: {rep['adopted']}.",
        "",
        "| Hold | Positions | Pools | Median fee/deposit | Median PnL/deposit | Pool-median fee | Pool-median PnL |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for name, b in rep["by_hold"].items():
        lines.append(
            f"| {name} | {b['positions']} | {b['pools']} | {pct(b['median_fee_per_deposit'])} | {pct(b['median_pnl_per_deposit'])} | {pct(b['pool_median_fee_per_deposit'])} | {pct(b['pool_median_pnl_per_deposit'])} |"
        )
    later = rep["later_40pct_by_open_time"]
    lines += [
        "",
        f"Later 40% by open time: {later['positions']} positions, {later['pools']} pools, median fee/deposit {pct(later['median_fee_per_deposit'])}, median PnL/deposit {pct(later['median_pnl_per_deposit'])}.",
        "",
        "Width is descriptive. It is not a filter that was chosen on the early positions and then adopted.",
        "",
        "| Width | Positions | Median fee/deposit | Median PnL/deposit |",
        "| --- | ---: | ---: | ---: |",
    ]
    for name, b in rep["by_width"].items():
        lines.append(f"| {name} | {b['positions']} | {pct(b['median_fee_per_deposit'])} | {pct(b['median_pnl_per_deposit'])} |")
    lines.append("")
    return "\n".join(lines)


def _self_test() -> None:
    rows = [
        {"hold_h": 1, "fees_sol": 0.01, "pnl_sol": -0.02, "dep_sol": 1, "dep_token_share": 0, "pool": "p1", "opened": 1, "bins": 10},
        {"hold_h": 1, "fees_sol": 0.03, "pnl_sol": 0.01, "dep_sol": 1, "dep_token_share": 0, "pool": "p1", "opened": 2, "bins": 10},
        {"hold_h": 10, "fees_sol": 0.05, "pnl_sol": 0.02, "dep_sol": 1, "dep_token_share": 0, "pool": "p2", "opened": 3, "bins": 50},
        {"hold_h": 30, "fees_sol": 1, "pnl_sol": 1, "dep_sol": 0.01, "dep_token_share": 0, "pool": "p3", "opened": 4, "bins": 100},
        {"hold_h": 2, "fees_sol": 9, "pnl_sol": 9, "dep_sol": 1, "dep_token_share": 0.5, "pool": "p4", "opened": 5, "bins": 10},
    ]
    rep = summarize(rows)
    assert rep["positions"] == 3, rep["positions"]
    assert rep["capture_multiple"] is None
    assert rep["adopted"] is False
    assert abs(rep["by_hold"]["<6h"]["median_fee_per_deposit"] - 0.02) < 1e-9
    assert "p1" not in json.dumps({k: v for k, v in rep.items() if k != "by_hold"})
    text = render(rep)
    assert "p1" not in text and "owner" not in text
    print("self-test ok")


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    path = os.environ.get("LP_HARVEST", "data/lp/positions_sol_only.jsonl.gz")
    if not os.path.exists(path):
        print(f"no harvest file at {path}")
        sys.exit(1)
    rep = summarize(load_jsonl(path))
    # the pool id was only a grouping key
    text = render(rep)
    os.makedirs("docs", exist_ok=True)
    open("docs/capture.md", "w").write(text)
    json.dump(rep, open("docs/capture.json", "w"), indent=1)
    raw = open("docs/capture.json").read() + text
    import re
    leaked = re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,}", raw)
    if leaked:
        raise SystemExit(f"refusing to write identifiers ({len(leaked)})")
    print(text)


if __name__ == "__main__":
    main()
