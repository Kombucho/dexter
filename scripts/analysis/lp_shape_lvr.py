#!/usr/bin/env python3
"""Trailing net LVR, wide equal-weight ranges, and a 10% exit.

Locked before the run. Widths, the gate, and the exit were not chosen from
this result.

Trailing net, on the 6 hours before the read, for one equal-weight range
±15% around the price then:
  realized LVR = gain of the LP's own delta hedge minus the LP's inventory
  change, summed over 5-minute closes
  net = fees in that window minus that LVR
The gate deploys a forward arm only when net is above 0. Otherwise sit in SOL.
The fee-sort contrast deploys only when 24h fee/TVL is at or above the median
of the earlier calendar days. That median is not computed on the later days.

Forward arms, all marked at 1 hour, active-bin fees, capital normalized so
the position is worth 1 at entry:
  SOL-below Bid-Ask, down 50% (the current shape)
  equal weight, centered, half-width 10%, 15%, and 25%
  equal weight, half-width twice the prior 6h quadratic variation, clipped
  to 5–50%

Exits, on the current shape and on ±10% and ±15%, inside the same hour:
  hold to the hour
  first close outside the range
  first low that marks the position under 0.90, filled at that close or at 0.90

A book is proposed only when the days after three earlier days and the later
40% of calendar days both have a positive mean, a 90% interval above 0,
drawdown inside 10%, worst day inside 5%, at least half the deployed days
positive, at least 3 deployed days, and a cost below sitting.
"""

from __future__ import annotations

import json
import math
import os
import sys
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
from mint_candle_oos import aggregate_5m  # noqa: E402
from walkforward_oos import (  # noqa: E402
    BINS,
    QUANT,
    bin_book,
    card,
    decision_cost,
    fee_parts,
    fmt_pct,
    mean_ci,
    passes,
    value_at,
)

LOOKBACK = 6 * 3600
WIDTHS = (0.10, 0.15, 0.25)


def qty(bins, p: float) -> float:
    return sum(w / b for b, w in bins if p < b)


def centered(p0: float, width: float):
    lo, hi = p0 * (1.0 - width), p0 * (1.0 + width)
    if lo <= 0 or hi <= lo:
        return None
    edges = [lo * (hi / lo) ** (i / BINS) for i in range(BINS + 1)]
    raw = [(lo * (hi / lo) ** ((i + 0.5) / BINS), 1.0) for i in range(BINS)]
    v0 = value_at(raw, p0)
    if v0 <= 0:
        return None
    bins = [(b, w / v0) for b, w in raw]
    weights = [w for _, w in bins]
    return lo, hi, edges, bins, weights


def below_book(p0: float):
    lo, hi, edges, bins = bin_book(p0, "bid_ask")
    return lo, hi, edges, bins, [w for _, w in bins]


def quad_var(path: list[dict], t0: int) -> float | None:
    closes = {}
    for b in path:
        if t0 - LOOKBACK <= b["t"] < t0 and b["c"] > 0:
            closes[b["t"]] = b["c"]
    ts = sorted(closes)
    rets = []
    for a, c in zip(ts, ts[1:]):
        if c - a <= 600 and closes[a] > 0 and closes[c] > 0:
            rets.append(math.log(closes[c] / closes[a]))
    if len(rets) < 24:
        return None
    return math.sqrt(sum(r * r for r in rets))


def walk(path, book, tvl, fee_pct, t0, horizon, mode: str) -> dict | None:
    lo, hi, edges, bins, weights = book
    fee = fee_pct / 100.0
    window = [k for k in path if t0 <= k["t"] < t0 + horizon]
    if len(window) < 6 or window[-1]["t"] < t0 + horizon - 900:
        return None
    fees = 0.0
    p_prev = window[0]["c"] if mode == "trail" else None
    # entry price is the book's p0, passed as the first close only for the trail
    pos = None
    p_mark = None
    q = None
    v_prev = None
    lvr = 0.0
    start = window[0]["t"]
    for k in window:
        a, _ = fee_parts(edges, weights, k, fee, tvl)
        fees += a
        if mode == "trail":
            p = k["c"]
            if q is None:
                q = qty(bins, p)
                v_prev = value_at(bins, p)
                p_prev = p
            else:
                v = value_at(bins, p)
                lvr += q * (p - p_prev) - (v - v_prev)
                q = qty(bins, p)
                v_prev = v
                p_prev = p
            continue
        if mode == "stop10" and value_at(bins, k["l"]) < 0.90:
            mark = value_at(bins, k["c"])
            pos = mark if mark < 0.90 else 0.90
            break
        if mode == "oor" and (k["c"] < lo or k["c"] > hi):
            pos = value_at(bins, k["c"])
            break
        p_mark = k["c"]
    if mode == "trail":
        if v_prev is None:
            return None
        return {"net": fees - lvr, "fees": fees, "lvr": lvr, "bars": len(window), "start": start}
    if pos is None:
        pos = value_at(bins, p_mark if p_mark is not None else window[-1]["c"])
    return {"pnl": pos + fees - 1.0}


def price_at(path, t: int) -> float | None:
    prior = [b for b in path if b["t"] <= t]
    if not prior or t - prior[-1]["t"] > 900:
        return None
    return prior[-1]["c"]


def load(quant: str, candle_dir: str) -> tuple[list[dict], dict]:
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
    cache: dict[str, list] = {}
    out = []
    skipped = defaultdict(int)
    for v in outcomes.values():
        feat = v.get("features") or {}
        if v.get("status") != "ok" or not v.get("p0") or not feat.get("tvl") or not feat.get("base_fee"):
            continue
        mint = addr_mint.get(v["address"])
        if not mint:
            skipped["no mint"] += 1
            continue
        if mint not in cache:
            path = os.path.join(candle_dir, f"{mint}.json")
            raw = json.load(open(path)) if os.path.exists(path) else []
            cache[mint] = [b for b in raw if isinstance(b, dict) and "t" in b]
        bars = cache[mint]
        if not bars:
            skipped["no 1m"] += 1
            continue
        t0 = int(v["read_at"])
        path5 = aggregate_5m(bars, t0, float(v["p0"]))
        if not path5:
            skipped["no bar"] += 1
            continue
        p_then = price_at(path5, t0 - LOOKBACK)
        ref = centered(p_then, 0.15) if p_then else None
        trail = walk(path5, ref, float(feat["tvl"]), float(feat["base_fee"]), t0 - LOOKBACK, LOOKBACK, "trail") if ref else None
        if trail is None:
            skipped["no trail"] += 1
        qv = quad_var(path5, t0)
        width_vol = None if qv is None else min(0.50, max(0.05, 2.0 * qv))
        row = {
            "day": datetime.fromtimestamp(t0, timezone.utc).strftime("%Y-%m-%d"),
            "address": v["address"],
            "fee": float(feat.get("fee_tvl_24h") or 0),
            "net": None if trail is None else trail["net"],
            "open": bool(trail and trail["net"] > 0),
        }
        books = {"below": below_book(float(v["p0"]))}
        for w in WIDTHS:
            books[f"ew{int(w * 100)}"] = centered(float(v["p0"]), w)
        if width_vol is not None:
            books["ewvol"] = centered(float(v["p0"]), width_vol)
        for name, book in books.items():
            if book is None:
                continue
            for mode in ("hold", "oor", "stop10"):
                if mode != "hold" and name not in ("below", "ew10", "ew15"):
                    continue
                sim = walk(path5, book, float(feat["tvl"]), float(feat["base_fee"]), t0, 3600, mode)
                row[f"{name}_{mode}"] = None if sim is None else sim["pnl"]
        out.append(row)
    return out, {"reads": len(out), "open": sum(1 for r in out if r["open"]), "with_net": sum(1 for r in out if r["net"] is not None), "skipped": dict(skipped)}


def day_book(rows: list[dict], field: str, mode: str) -> dict:
    """mode: all, gate (net>0), fee (fee >= cutoff stored on row as _fee_hi)."""
    by = defaultdict(lambda: defaultdict(list))
    deployed = 0
    for r in rows:
        if r.get(field) is None:
            continue
        if mode == "gate":
            yes = r["open"]
        elif mode == "fee":
            yes = bool(r.get("_fee_hi"))
        else:
            yes = True
        ret = r[field] if yes else 0.0
        if yes:
            deployed += 1
        by[r["day"]][r["address"]].append((ret, yes, r[field]))
    days = sorted(by)
    daily, take, sit = [], [], []
    for d in days:
        pr, pt, ps = [], [], []
        for rs in by[d].values():
            pr.append(float(np.mean([x[0] for x in rs])))
            pt.append(float(np.mean([decision_cost(x[1], x[0]) for x in rs])))
            ps.append(float(np.mean([decision_cost(False, x[2]) for x in rs])))
        daily.append(float(np.mean(pr)))
        take.append(float(np.mean(pt)))
        sit.append(float(np.mean(ps)))
    daily_a = np.array(daily) if daily else np.array([])
    c = card(daily_a) if len(daily_a) else {"days": 0, "deployed_days": 0, "positive_day_share": 0.0, "max_drawdown": 0.0, "worst_decile": 0.0, "mean_per_deployed_day": 0.0, "positive_deployed_share": 0.0, "compounded": 0.0}
    take_a = np.array(take) if take else np.array([])
    sit_a = np.array(sit) if sit else np.array([])
    ok, why = (False, "no days")
    if len(daily_a):
        ok, why = passes(c, daily_a, take_a, sit_a)
    worst = float(min(daily)) if daily else None
    if c["deployed_days"] < 3:
        ok, why = False, f"deployed on {c['deployed_days']} days, {deployed} reads"
    elif worst is not None and worst < -0.05:
        ok, why = False, "worst day past 5%"
    dep = daily_a[np.abs(daily_a) > 1e-15] if len(daily_a) else daily_a
    return {
        "days_n": c["days"],
        "daily": [round(float(x), 6) for x in daily] if daily else [],
        "card": c,
        "mean_ci90": list(mean_ci(dep if len(dep) else daily_a)) if len(daily_a) else [None, None],
        "worst_day": worst,
        "deployed_reads": deployed,
        "passes": ok,
        "why": why,
    }


def _self_test() -> None:
    book = centered(1.0, 0.15)
    assert book is not None
    assert abs(value_at(book[3], 1.0) - 1.0) < 1e-9
    # a 6h trail of flat closes: LVR is ~0 and net equals fees (here 0)
    path = [{"t": 300 * i, "h": 1.0, "l": 1.0, "c": 1.0, "v": 0.0} for i in range(120)]
    trail = walk(path, book, 10_000, 1.0, 300 * 20, LOOKBACK, "trail")
    assert trail is not None
    assert abs(trail["lvr"]) < 1e-9
    assert abs(trail["net"]) < 1e-9
    held = walk(path, book, 10_000, 1.0, 300 * 20, 3600, "hold")
    assert held is not None and abs(held["pnl"]) < 1e-9
    print("self-test ok")


def render(meta: dict, blocks: list[tuple[str, list[dict]]], fee_cut: float) -> str:
    lines = [
        "# Net LVR, wide ranges, 10% exit",
        "",
        "The gate is trailing 6h fees minus realized LVR on an equal-weight ±15% range, deployed only when that net is above 0. Widths are 10%, 15%, 25%, and twice the prior 6h quadratic variation clipped to 5–50%. The exit is the first close outside the range, or the first mark under 0.90. The fee-sort median is taken from the earlier days only.",
        "",
        f"Reads: {meta['reads']}. With a trailing net: {meta['with_net']}. Gate open: {meta['open']}. Earlier-day fee/TVL median: {fee_cut:.2f}%. Skipped: {meta['skipped']}.",
        "",
    ]
    for title, rows in blocks:
        lines += [f"## {title}", "", "| Book | Reads | Days | %/day | 90% interval | Positive days | Max drawdown | Worst day | Clears |", "| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |"]
        for s in rows:
            c = s["card"]
            lo, hi = s["mean_ci90"]
            mean = c["mean_per_deployed_day"] if c.get("deployed_days") else 0.0
            lines.append(
                f"| {s['name']} | {s['deployed_reads']} | {c['days']} | {fmt_pct(mean)} | {fmt_pct(lo)} to {fmt_pct(hi)} | {c['positive_day_share']:.0%} | {fmt_pct(c['max_drawdown'])} | {fmt_pct(s['worst_day'])} | {s['passes']} |"
            )
        lines.append("")
    lines.append("Proposed: none. Sit in SOL.")
    lines.append("")
    return "\n".join(lines)


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    quant = os.environ.get("QUANT_DIR", QUANT)
    candle_dir = os.environ.get("CANDLE_DIR", "/tmp/c3b/data/training/candles")
    reads, meta = load(quant, candle_dir)
    days = sorted({r["day"] for r in reads})
    cut = max(1, int(len(days) * 0.6))
    early_days, late_days = set(days[:cut]), set(days[cut:])
    early = [r for r in reads if r["day"] in early_days and r["fee"] > 0]
    fee_cut = float(np.median([r["fee"] for r in early])) if early else 0.0
    for r in reads:
        r["_fee_hi"] = r["fee"] >= fee_cut
    four = [r for r in reads if r["day"] in set(days[3:])]
    later = [r for r in reads if r["day"] in late_days]
    fields = [
        ("below hold", "below_hold", "all"),
        ("below hold, net>0", "below_hold", "gate"),
        ("below hold, fee above earlier median", "below_hold", "fee"),
        ("±10% hold", "ew10_hold", "all"),
        ("±10% hold, net>0", "ew10_hold", "gate"),
        ("±15% hold", "ew15_hold", "all"),
        ("±15% hold, net>0", "ew15_hold", "gate"),
        ("±25% hold", "ew25_hold", "all"),
        ("±25% hold, net>0", "ew25_hold", "gate"),
        ("vol-scaled hold", "ewvol_hold", "all"),
        ("vol-scaled hold, net>0", "ewvol_hold", "gate"),
        ("below, out of range", "below_oor", "all"),
        ("below, down 10%", "below_stop10", "all"),
        ("±10%, out of range", "ew10_oor", "all"),
        ("±10%, down 10%", "ew10_stop10", "all"),
        ("±15%, out of range", "ew15_oor", "all"),
        ("±15%, down 10%", "ew15_stop10", "all"),
    ]

    def pack(subset):
        out = []
        for name, field, mode in fields:
            s = day_book(subset, field, mode)
            s["name"] = name
            out.append(s)
        return out

    blocks = [("Days after three earlier days", pack(four)), ("Later 40% of calendar days", pack(later))]
    names = {s["name"] for s in blocks[0][1] if s["passes"]} & {s["name"] for s in blocks[1][1] if s["passes"]}
    text = render(meta, blocks, fee_cut)
    if names:
        text = text.replace("Proposed: none. Sit in SOL.", "Proposed: " + ", ".join(sorted(names)) + ".")
    os.makedirs("docs", exist_ok=True)
    open("docs/lp-shape-lvr.md", "w").write(text + "\n")
    payload = {
        "fee_median_earlier": fee_cut,
        "meta": meta,
        "proposed": sorted(names),
        "blocks": {title: [{k: v for k, v in s.items()} for s in rows] for title, rows in blocks},
    }
    raw = json.dumps(payload, indent=1, default=lambda x: None).replace("NaN", "null")
    json.loads(raw)
    import re
    if re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,}", text + raw):
        raise SystemExit("refusing to write identifiers")
    open("docs/lp-shape-lvr.json", "w").write(raw)
    print(text)


if __name__ == "__main__":
    main()
