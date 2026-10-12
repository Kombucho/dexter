#!/usr/bin/env python3
"""h6 paths on the calls ledger. Locked before the run.

Twenty calls is the moment a ledger can be looked at, not the moment a
rule is retired. These are 18 scored paths on one day, under that line.
Grades are not a rule. A price_mismatch is not scored.

Coin actions. buy deploys the 6h end. avoid, skip, and watch sit at 0.
sol_below is an LP call. The token's 6h end is not that LP's pnl, and the
SOL-quoted candle cache has no bar in the six hours after these calls, so
sol_below is a count, not a book.

The baseline is the earliest in-universe read of each coin that has an h6
in this outcomes file: age at least 1h, mcap at least $200k. A call is not
adopted unless its book clears the standing bar on at least three deployed
days. h24 and h72 are not in yet, and they are not filled in.
"""

from __future__ import annotations

import json
import os
import re
import sys
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
from landed_fields import capture  # noqa: E402
from walkforward_oos import card, mean_ci, passes  # noqa: E402

CALLS = os.environ.get("CALLS_JSON", "/tmp/33c1/calls.json")
OUTCOMES = os.environ.get("CALL_OUTCOMES", "/tmp/33c1/outcomes.json")
QUANT = os.environ.get("QUANT_DIR", "/tmp/data-snap/data/quant")
FORWARD = os.environ.get("LP_FORWARD", "/tmp/33c1/data/quant/pool-tvl-forward")
HARVEST = os.environ.get("LP_HARVEST_AFTER", "/tmp/b221/positions_sol_only_after.jsonl.gz")
SIT = {"avoid", "skip", "watch", "asked"}
DEPLOY = {"buy", "token_above"}


def pct(x) -> str:
    if x is None or not isinstance(x, (int, float)) or not np.isfinite(x):
        return "n/a"
    return f"{x * 100:+.2f}%"


def summarize(ends: list[float], mins: list[float]) -> dict:
    a = np.array(ends, dtype=float) if ends else np.array([])
    m = np.array(mins, dtype=float) if mins else np.array([])
    return {
        "n": int(len(a)),
        "mean": float(a.mean()) if len(a) else None,
        "median": float(np.median(a)) if len(a) else None,
        "positive": int(np.sum(a > 0)) if len(a) else 0,
        "down_35": int(np.sum(m <= -0.35)) if len(m) else 0,
        "down_70": int(np.sum(m <= -0.70)) if len(m) else 0,
    }


def baseline(quant: str, outcomes: dict) -> dict:
    first: dict[str, dict] = {}
    for name in sorted(os.listdir(quant)):
        if not (len(name) > 15 and name[4] == "-" and "T" in name and name.endswith(".json")):
            continue
        try:
            rows = json.load(open(os.path.join(quant, name)))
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
            if not isinstance(age, (int, float)) and isinstance(d.get("age_days"), (int, float)):
                age = float(d["age_days"]) * 24.0
            mcap = d.get("mcap_usd")
            t0 = d.get("read_at")
            if not mint or not isinstance(age, (int, float)) or age < 1 or not mcap or mcap < 200_000 or not isinstance(t0, (int, float)):
                continue
            cur = first.get(mint)
            if cur is not None and t0 >= cur["t0"]:
                continue
            o = outcomes.get(f"{name}:{mint}")
            h6 = o.get("h6") if isinstance(o, dict) else None
            if not isinstance(h6, dict) or not isinstance(h6.get("end"), (int, float)):
                first[mint] = {"t0": int(t0), "age": float(age), "end": None, "min": None}
                continue
            if isinstance(o.get("t0"), (int, float)) and abs(int(o["t0"]) - int(t0)) > 3600:
                continue
            first[mint] = {"t0": int(t0), "age": float(age), "end": float(h6["end"]), "min": float(h6.get("min") or 0)}
    scored = [v for v in first.values() if v["end"] is not None]
    ends = [v["end"] for v in scored]
    mins = [v["min"] for v in scored]
    return {"coins": len(scored), "reads_seen": len(first), **summarize(ends, mins)}


def book(rows: list[dict]) -> dict:
    """Equal weight within the day, then the day. Non-deploying coin actions are 0."""
    by = defaultdict(list)
    deployed = 0
    for r in rows:
        yes = r["action"] in DEPLOY
        ret = r["end"] if yes else 0.0
        if yes:
            deployed += 1
        by[r["day"]].append(ret)
    days = sorted(by)
    daily = [float(np.mean(by[d])) for d in days]
    c = card(np.array(daily)) if daily else {"days": 0, "deployed_days": 0, "mean_per_deployed_day": 0.0, "max_drawdown": 0.0, "worst_decile": 0.0, "positive_day_share": 0.0, "compounded": 0.0, "positive_deployed_share": 0.0}
    ok, why = (False, "no days")
    if daily:
        take = np.array([0.0 if v >= 0 else 3 * (-v) for v in daily])
        sit = np.array([v if v > 0 else 0.0 for v in daily])
        ok, why = passes(c, np.array(daily), take, sit)
    if c["deployed_days"] < 3:
        ok, why = False, f"deployed on {c['deployed_days']} days, {deployed} calls"
    return {"days": days, "daily": [round(float(x), 6) for x in daily], "card": c, "passes": bool(ok), "why": why, "deployed_calls": deployed}


def _self_test() -> None:
    rows = [
        {"action": "avoid", "end": 0.2, "day": "d"},
        {"action": "buy", "end": -0.1, "day": "d"},
    ]
    b = book(rows)
    assert abs(b["daily"][0] - (-0.05)) < 1e-12
    assert b["passes"] is False
    assert "1 days" in b["why"]
    print("self-test ok")


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    _self_test()
    calls = json.load(open(CALLS))
    outcomes = json.load(open(OUTCOMES))
    scored = []
    mismatch = 0
    for c in calls:
        o = outcomes.get(f"call:{c.get('id')}") or {}
        if not isinstance(o, dict) or o.get("status") == "price_mismatch" or not isinstance(o.get("h6"), dict):
            mismatch += int(isinstance(o, dict) and o.get("status") == "price_mismatch")
            continue
        h = o["h6"]
        if not isinstance(h.get("end"), (int, float)):
            continue
        scored.append({
            "action": c.get("action"),
            "day": datetime.fromtimestamp(int(c["at"]), timezone.utc).strftime("%Y-%m-%d"),
            "end": float(h["end"]),
            "min": float(h.get("min") or 0),
        })
    by_action = {}
    for action in ("avoid", "buy", "watch", "skip", "sol_below"):
        rows = [r for r in scored if r["action"] == action]
        by_action[action] = summarize([r["end"] for r in rows], [r["min"] for r in rows])
    coin = [r for r in scored if r["action"] in SIT or r["action"] in DEPLOY]
    followed = book(coin)
    base = baseline(QUANT, outcomes)
    cap = capture(FORWARD, HARVEST)
    days = sorted({r["day"] for r in scored})
    median_txt = "n/a" if cap.get("median") is None else f"{cap['median']:.2f}×"
    lines = [
        "# Call paths at 6h",
        "",
        "Nothing is proposed. Sit in SOL. h24 and h72 are not in this file.",
        "",
        f"Calls: {len(calls)}. Scored at 6h: {len(scored)}. Price mismatch, not scored: {mismatch}. Days: {', '.join(days) or 'none'}.",
        "Grades are not a rule. Eighteen paths on one day are under the line where the ledger is even looked at for retirement.",
        "",
        "## By action",
        "",
        "The end is the token's 6h close. sol_below is the same token path, not an LP pnl. The SOL-quoted cache has no bar in the six hours after those calls.",
        "",
        "| Action | n | Mean 6h end | Median | Ended up | Low ≤ −35% | Low ≤ −70% |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for action, s in by_action.items():
        lines.append(f"| {action} | {s['n']} | {pct(s['mean'])} | {pct(s['median'])} | {s['positive']} | {s['down_35']} | {s['down_70']} |")
    lines += [
        "",
        "## Following the coin calls",
        "",
        "buy deploys the 6h end. avoid, skip, and watch sit at 0. sol_below is not in this book.",
        f"Deployed calls: {followed['deployed_calls']}. Days: {followed['card']['days']}. {followed['why']}.",
        "",
        "## Baseline",
        "",
        f"Earliest in-universe read with a 6h path: {base['coins']} coins. Mean 6h end {pct(base['mean'])}, median {pct(base['median'])}, ended up {base['positive']} of {base['n']}, low ≤ −35% {base['down_35']}, low ≤ −70% {base['down_70']}.",
        "",
        "## Capture multiple",
        "",
        f"Forward hours: {', '.join(cap.get('clock_hours') or [])}. Fully covered positions: {cap.get('n')}. Median {median_txt}. {cap.get('why') or 'Still not a book.'}",
        "",
        "Proposed: none. Sit in SOL.",
        "",
    ]
    text = "\n".join(lines)
    payload = {
        "calls": len(calls),
        "scored": len(scored),
        "mismatch": mismatch,
        "days": days,
        "by_action": by_action,
        "followed": followed,
        "baseline": base,
        "capture_n": cap.get("n"),
        "capture_why": cap.get("why"),
        "proposed": [],
    }
    raw = json.dumps(payload, indent=1, default=lambda x: None).replace("NaN", "null")
    json.loads(raw)
    if re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,}", text + raw):
        raise SystemExit("refusing to write identifiers")
    os.makedirs("docs", exist_ok=True)
    open("docs/call-h6.md", "w").write(text)
    open("docs/call-h6.json", "w").write(raw)
    print(text)


if __name__ == "__main__":
    main()
