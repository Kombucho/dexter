#!/usr/bin/env python3
"""Ex-ante LVR gate. Locked before the run. Nothing here is fit on the result.

Milionis, Moallemi, Roughgarden, Zhang (2022): a passive LP beats holding only
when fees per unit of liquidity exceed about sigma^2/8 per unit time.

  Lookback: the 6 hours before the read, 5-minute log closes, at least 24 returns.
  A gap over 10 minutes is not one return.
  Hourly variance = variance of those 5-minute log returns, times 12.
  LVR per hour = hourly variance / 8.
  Hourly fee = (fee/TVL over the trailing 24h, in percent) / 100 / 24.
  Gate, margin 2: deploy only when the hourly fee is above 2 * LVR.
  Otherwise the arm sits in SOL.

Arms are the selector's: 1h Bid-Ask, 1h Spot, and 6h Bid-Ask only on a calm
read (age at least 48h and prior 6h return inside ±20%). The path is the pinned
1-minute file, because that is the candle set under test. The forward TVL log
starts 2026-10-11 21:00 UTC and does not cover these reads, so it is not the
fee rate.

A book is proposed only when the days after three earlier days, and the later
40% of calendar days, both clear the standing bar: mean above 0, 90% interval
above 0, drawdown inside 10%, worst day inside 5%, at least half the deployed
days positive, at least 3 deployed days, and a cost below sitting. Fewer than
3 deployed days is reported as a count, not a verdict.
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
from walkforward_oos import QUANT, card, decision_cost, fmt_pct, mean_ci, passes, simulate  # noqa: E402

MARGIN = 2.0
MIN_RETURNS = 24


def hourly_lvr(bars: list[dict], t0: int) -> float | None:
    win = [b for b in bars if t0 - 6 * 3600 <= int(b["t"]) < t0 and b.get("c")]
    buck: dict[int, float] = {}
    for b in win:
        t = int(b["t"]) - int(b["t"]) % 300
        buck[t] = float(b["c"])
    ts = sorted(buck)
    rets = []
    for a, c in zip(ts, ts[1:]):
        if c - a > 600 or buck[a] <= 0 or buck[c] <= 0:
            continue
        rets.append(math.log(buck[c] / buck[a]))
    if len(rets) < MIN_RETURNS:
        return None
    m = sum(rets) / len(rets)
    var = sum((x - m) ** 2 for x in rets) / (len(rets) - 1)
    return (var * 12) / 8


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
    cache: dict[str, list[dict]] = {}
    out = []
    skipped = defaultdict(int)
    for v in outcomes.values():
        if v.get("status") != "ok":
            continue
        feat = v.get("features") or {}
        fee = feat.get("fee_tvl_24h")
        if not v.get("address") or not v.get("p0") or not feat.get("tvl") or not feat.get("base_fee") or not isinstance(fee, (int, float)):
            skipped["no features"] += 1
            continue
        mint = addr_mint.get(v["address"])
        if not mint:
            skipped["no mint"] += 1
            continue
        if mint not in cache:
            path = os.path.join(candle_dir, f"{mint}.json")
            cache[mint] = json.load(open(path)) if os.path.exists(path) else []
        bars = [b for b in cache[mint] if isinstance(b, dict) and "t" in b]
        if not bars:
            skipped["no 1m file"] += 1
            continue
        lvr = hourly_lvr(bars, int(v["read_at"]))
        if lvr is None:
            skipped["short lookback"] += 1
            continue
        path5 = aggregate_5m(bars, int(v["read_at"]), float(v["p0"]))
        if not path5:
            skipped["no bar at the read"] += 1
            continue
        fee_h = (float(fee) / 100.0) / 24.0
        age, ret = feat.get("age_h"), feat.get("ret_6h")
        calm = isinstance(age, (int, float)) and age >= 48 and isinstance(ret, (int, float)) and abs(ret) <= 0.20
        bid = simulate(path5, float(v["p0"]), float(feat["tvl"]), float(feat["base_fee"]), 3600, int(v["read_at"]), "hold", "bid_ask")
        spot = simulate(path5, float(v["p0"]), float(feat["tvl"]), float(feat["base_fee"]), 3600, int(v["read_at"]), "hold", "spot")
        longer = simulate(path5, float(v["p0"]), float(feat["tvl"]), float(feat["base_fee"]), 6 * 3600, int(v["read_at"]), "hold", "bid_ask")
        out.append({
            "day": datetime.fromtimestamp(int(v["read_at"]), timezone.utc).strftime("%Y-%m-%d"),
            "address": v["address"],
            "calm": calm,
            "open": fee_h > MARGIN * lvr,
            "ratio": (fee_h / lvr) if lvr > 0 else None,
            "lp_bid_ask_1h": None if not bid else bid["pnl"],
            "lp_spot_1h": None if not spot else spot["pnl"],
            "lp_longer": None if not longer else longer["pnl"],
        })
    return out, {"reads": len(out), "skipped": dict(skipped), "open": sum(1 for r in out if r["open"])}


def day_book(rows: list[dict], field: str, gated: bool) -> dict:
    by = defaultdict(lambda: defaultdict(list))
    deployed_reads = 0
    for r in rows:
        if field == "longer_if_calm":
            if r.get("lp_longer") is None:
                continue
            yes = bool(r["calm"] and ((not gated) or r["open"]))
            ret = r["lp_longer"] if yes else 0.0
            sit_ret = r["lp_longer"] if r["calm"] else 0.0
        else:
            if r.get(field) is None:
                continue
            yes = bool((not gated) or r["open"])
            ret = r[field] if yes else 0.0
            sit_ret = r[field]
        if yes:
            deployed_reads += 1
        by[r["day"]][r["address"]].append((ret, yes, sit_ret))
    days = sorted(by)
    daily, take_c, sit_c = [], [], []
    for d in days:
        pr, pt, ps = [], [], []
        for rs in by[d].values():
            pr.append(float(np.mean([x[0] for x in rs])))
            pt.append(float(np.mean([decision_cost(x[1], x[0]) for x in rs])))
            # sitting's cost is the missed gain on the path the arm would have had
            ps.append(float(np.mean([decision_cost(False, x[2] if x[2] is not None else 0.0) for x in rs])))
        daily.append(float(np.mean(pr)))
        take_c.append(float(np.mean(pt)))
        sit_c.append(float(np.mean(ps)))
    daily_a = np.array(daily) if daily else np.array([])
    take_a, sit_a = np.array(take_c), np.array(sit_c)
    c = card(daily_a) if len(daily_a) else card(np.array([0.0]))
    if not daily:
        c = {**c, "days": 0, "deployed_days": 0, "mean_per_deployed_day": 0.0, "max_drawdown": 0.0, "worst_decile": 0.0, "positive_day_share": 0.0}
    deployed = daily_a[np.abs(daily_a) > 1e-15] if len(daily_a) else daily_a
    ok, why = passes(c, daily_a, take_a, sit_a)
    worst_day = float(min(daily)) if daily else None
    if c["deployed_days"] < 3:
        ok, why = False, f"deployed on {c['deployed_days']} days, {deployed_reads} reads"
    elif worst_day is not None and worst_day < -0.05:
        ok, why = False, "worst day past 5%"
    return {
        "days": days,
        "daily": [round(float(x), 6) for x in daily_a] if daily else [],
        "card": c,
        "mean_ci90": list(mean_ci(deployed if len(deployed) else daily_a)),
        "worst_day": worst_day,
        "deployed_reads": deployed_reads,
        "passes": ok,
        "why": why,
        "cost_take": float(take_a.mean()) if len(take_a) else None,
        "cost_sit": float(sit_a.mean()) if len(sit_a) else None,
    }


def _self_test() -> None:
    # 72 flat-ish 5m steps would be long; feed 25 one-minute closes rising 1% each 5 minutes via exact timestamps
    bars = []
    px = 1.0
    for i in range(40):
        t = 10_000 + i * 300
        px *= 1.02 if i % 2 == 0 else 1 / 1.02
        bars.append({"t": t, "c": px, "h": px, "l": px, "v": 1})
    lvr = hourly_lvr(bars, 10_000 + 40 * 300)
    assert lvr is not None and lvr > 0
    flat = [{"t": 10_000 + i * 300, "c": 1.0, "h": 1, "l": 1, "v": 1} for i in range(40)]
    assert hourly_lvr(flat, 10_000 + 40 * 300) == 0
    short = flat[:10]
    assert hourly_lvr(short, 10_000 + 40 * 300) is None
    print("self-test ok")


def render(meta: dict, blocks: list[tuple[str, list[dict]]]) -> str:
    lines = [
        "# LVR fee gate",
        "",
        "Deploy an LP arm only when the trailing 24h fee/TVL, as an hourly fraction, is above twice the prior 6h realized variance/8. Otherwise sit in SOL. The margin and the 6h lookback were locked first. The forward TVL log does not cover these reads.",
        "",
        f"Reads with a lookback and a path: {meta['reads']}. Gate open: {meta['open']}. Skipped: {meta['skipped']}.",
        "",
    ]
    for title, rows in blocks:
        lines.append(f"## {title}")
        lines.append("")
        lines.append("| Book | Reads deployed | Days | %/day | 90% interval | Positive days | Max drawdown | Worst day | Clears |")
        lines.append("| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |")
        for s in rows:
            c = s["card"]
            lo, hi = s["mean_ci90"]
            mean = c["mean_per_deployed_day"] if c["deployed_days"] else 0.0
            lines.append(
                f"| {s['name']} | {s['deployed_reads']} | {c['days']} | {fmt_pct(mean)} | {fmt_pct(lo)} to {fmt_pct(hi)} | {c['positive_day_share']:.0%} | {fmt_pct(c['max_drawdown'])} | {fmt_pct(s['worst_day'])} | {s['passes']} |"
            )
        lines.append("")
        for s in rows:
            lines.append(f"- {s['name']}: {s['why']}.")
        lines.append("")
    lines.append("Proposed: none. Sit in SOL." if not any(s["passes"] for _, rows in blocks for s in rows if s["name"].startswith("gated")) else "See clears column.")
    lines.append("")
    return "\n".join(lines)


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    quant = os.environ.get("QUANT_DIR", QUANT)
    candle_dir = os.environ.get("CANDLE_DIR", "/tmp/c3b/data/training/candles")
    reads, meta = load(quant, candle_dir)
    both = [r for r in reads if r["lp_bid_ask_1h"] is not None and r["lp_spot_1h"] is not None and r["lp_longer"] is not None]
    days = sorted({r["day"] for r in both})
    four = [r for r in both if r["day"] in set(days[3:])]
    cut = max(1, int(len(days) * 0.6))
    later = [r for r in both if r["day"] in set(days[cut:])]
    specs = (
        ("1h Bid-Ask", "lp_bid_ask_1h"),
        ("1h Spot", "lp_spot_1h"),
        ("6h Bid-Ask, calm only", "longer_if_calm"),
    )

    def pack(subset: list[dict]) -> list[dict]:
        out = []
        for name, field in specs:
            g = day_book(subset, field, True)
            g["name"] = f"gated {name}"
            u = day_book(subset, field, False)
            u["name"] = f"always {name}"
            out.extend([g, u])
        return out

    blocks = [("Days after three earlier days", pack(four)), ("Later 40% of calendar days", pack(later))]
    # a gated arm is proposed only if both windows clear
    names = {s["name"] for s in blocks[0][1] if s["passes"] and s["name"].startswith("gated")}
    names &= {s["name"] for s in blocks[1][1] if s["passes"] and s["name"].startswith("gated")}
    text = render(meta, blocks)
    if names:
        text = text.replace("Proposed: none. Sit in SOL.", "Proposed: " + ", ".join(sorted(names)) + ".")
    os.makedirs("docs", exist_ok=True)
    open("docs/lvr-gate.md", "w").write(text + "\n")
    payload = {"margin": MARGIN, "meta": meta, "proposed": sorted(names), "adopted": bool(names)}
    # drop addresses
    raw = json.dumps(payload, indent=1, default=lambda x: None).replace("NaN", "null")
    json.loads(raw)
    import re
    blob = text + raw
    if re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,}", blob):
        raise SystemExit("refusing to write identifiers")
    open("docs/lvr-gate.json", "w").write(raw)
    # store the day tables too, without addresses
    tables = {title: [{k: v for k, v in s.items() if k != "days"} | {"days": s["days"]} for s in rows] for title, rows in blocks}
    json.dump({"margin": MARGIN, "meta": meta, "proposed": sorted(names), "blocks": tables}, open("docs/lvr-gate.json", "w"), indent=1, default=lambda x: None)
    raw = open("docs/lvr-gate.json").read().replace("NaN", "null")
    json.loads(raw)
    open("docs/lvr-gate.json", "w").write(raw)
    print(text)


if __name__ == "__main__":
    main()
