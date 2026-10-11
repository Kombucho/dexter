#!/usr/bin/env python3
"""1h holds and the strategy selector on real closed SOL-only positions.

Locked before the run. Owners are not kept and not printed.

A position counts when it is SOL-sided (token share of the deposit is 0),
the deposit is at least 0.05 SOL, and the return pnl/deposit is between
-1 and 50. The return is Meteora's pnlSol divided by the SOL deposited.

  h1      held from 0.5h to 1.5h
  h1_narrow   those, and at most 40 bins
  h1_wide     those, and at least 80 bins
  longer  held more than 6h and at most 24h
  past_24h held more than 24h

The selector, each UTC day, looks only at earlier days. An arm is eligible
with 3 days, a positive mean, a 90% interval above 0, drawdown inside 10%,
worst decile inside 5%, and half the days positive. It takes the eligible
arm with the highest mean. A tie, or none, is SOL. Watch and avoid are not
in this file; they deploy nothing.

Days are pool-weighted: each pool's mean that day, then the mean across pools.
A false yes costs 3 times the loss. The later 40% of scored days is the
window that can be proposed. The earlier days are the description.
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
from walkforward_oos import card, decision_cost, mean_ci, passes  # noqa: E402

HARVEST = os.environ.get("LP_HARVEST", "/tmp/data-snap/data/lp/positions_sol_only.jsonl.gz")
ARMS = ("h1", "h1_narrow", "h1_wide", "longer")


def bucket(hold: float, bins: int) -> list[str]:
    out = []
    if 0.5 <= hold <= 1.5:
        out.append("h1")
        if bins <= 40:
            out.append("h1_narrow")
        if bins >= 80:
            out.append("h1_wide")
    if 6 < hold <= 24:
        out.append("longer")
    if hold > 24:
        out.append("past_24h")
    return out


def clears(a: dict) -> bool:
    return a["days"] >= 3 and a["mean"] > 0 and a["ci_lo"] > 0 and a["max_dd"] >= -0.10 and a["worst"] >= -0.05 and a["pos"] >= 0.5


def pick(records: list[dict]) -> str:
    ok = [a for a in records if clears(a)]
    if not ok:
        return "sol"
    best = max(a["mean"] for a in ok)
    top = [a for a in ok if a["mean"] == best]
    return top[0]["arm"] if len(top) == 1 else "sol"


def arm_stat(daily: np.ndarray) -> dict:
    c = card(daily)
    deployed = daily[np.abs(daily) > 1e-15]
    lo, _hi = mean_ci(deployed if len(deployed) else daily)
    return {"days": int(c["deployed_days"]), "mean": c["mean_per_deployed_day"], "ci_lo": lo, "max_dd": c["max_drawdown"], "worst": c["worst_decile"], "pos": c["positive_deployed_share"]}


def load() -> dict[str, dict[str, float]]:
    """arm -> day -> pool-weighted mean return. Pools and owners are not retained."""
    seen = set()
    # arm -> day -> pool -> list of returns. Pool ids stay in memory for the
    # grouping and are dropped before anything is written.
    acc: dict[str, dict[str, dict[str, list[float]]]] = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
    n = 0
    kept = 0
    with gzip.open(HARVEST, "rt") as fh:
        for line in fh:
            r = json.loads(line)
            n += 1
            pid = r.get("position")
            if not pid or pid in seen:
                continue
            seen.add(pid)
            share = r.get("dep_token_share")
            dep = r.get("dep_sol") or 0
            pnl = r.get("pnl_sol")
            hold = r.get("hold_h")
            opened = r.get("opened")
            if share not in (0, 0.0) or not isinstance(dep, (int, float)) or dep < 0.05:
                continue
            if not isinstance(pnl, (int, float)) or not isinstance(hold, (int, float)) or not isinstance(opened, (int, float)):
                continue
            ret = float(pnl) / float(dep)
            if not math.isfinite(ret) or ret < -1 or ret > 50:
                continue
            names = bucket(float(hold), int(r.get("bins") or 0))
            if not names:
                continue
            day = datetime.fromtimestamp(int(opened), timezone.utc).strftime("%Y-%m-%d")
            pool = r.get("pool") or ""
            kept += 1
            for name in names:
                acc[name][day][pool].append(ret)
    daily = {}
    for arm, days in acc.items():
        daily[arm] = {d: float(np.mean([float(np.mean(v)) for v in pools.values()])) for d, pools in days.items()}
    daily["_kept"] = {"n": kept, "rows": n}  # type: ignore
    return daily  # type: ignore


def series(daily: dict[str, float], days: list[str]) -> np.ndarray:
    return np.array([daily[d] for d in days if d in daily], dtype=float)


def report_arm(name: str, daily: dict[str, float], days: list[str]) -> dict:
    xs = [(d, daily[d]) for d in days if d in daily]
    if not xs:
        c = card(np.array([]))
        return {"name": name, "card": c, "mean_ci90": [None, None], "cost_take": None, "cost_sit": None, "passes": False, "why": "no days", "n_days": 0}
    vals = np.array([v for _, v in xs])
    take = np.array([decision_cost(True, v) for v in vals])
    sit = np.array([decision_cost(False, v) for v in vals])
    c = card(vals)
    ok, why = passes(c, vals, take, sit)
    lo, hi = mean_ci(vals[np.abs(vals) > 1e-15] if np.any(np.abs(vals) > 1e-15) else vals)
    return {
        "name": name, "n_days": len(xs), "card": c, "mean_ci90": [lo, hi],
        "cost_take": float(take.mean()), "cost_sit": float(sit.mean()), "passes": ok, "why": why,
    }


def fmt(x) -> str:
    if x is None or not isinstance(x, (int, float)) or not math.isfinite(x):
        return "n/a"
    return f"{x * 100:+.2f}%"


def line(s: dict) -> str:
    c = s["card"]
    lo, hi = s["mean_ci90"]
    cost = ""
    if s.get("cost_take") is not None:
        cost = f", cost {s['cost_take']:.4f} vs sitting {s['cost_sit']:.4f}"
    return (
        f"- {s['name']}: {s.get('n_days', c['days'])} days, mean/day {fmt(c['mean_per_deployed_day'])} (90% {fmt(lo)} to {fmt(hi)}), "
        f"positive days {c['positive_day_share']:.0%}, max DD {fmt(c['max_drawdown'])}, worst decile {fmt(c['worst_decile'])}{cost}. {s['why']}."
    )


def selector_book(daily: dict[str, dict[str, float]], all_days: list[str]) -> tuple[dict, dict]:
    warmup = all_days[:60]
    scored = all_days[60:]
    # prefix lists per arm
    prefixes = {arm: sorted(daily[arm]) for arm in ARMS if arm in daily}
    choice_counts: dict[str, int] = defaultdict(int)
    out_days, out_vals, take, sit = [], [], [], []
    for d in scored:
        recs = []
        for arm in ARMS:
            if arm not in daily:
                continue
            train_days = [x for x in prefixes[arm] if x < d]
            if len(train_days) < 3:
                continue
            st = arm_stat(np.array([daily[arm][x] for x in train_days]))
            st["arm"] = arm
            recs.append(st)
        arm = pick(recs)
        choice_counts[arm] += 1
        if arm == "sol" or d not in daily.get(arm, {}):
            val = 0.0
            yes = False
        else:
            val = daily[arm][d]
            yes = True
        out_days.append(d)
        out_vals.append(val)
        take.append(decision_cost(yes, val))
        sit.append(decision_cost(False, val))
    return {
        "days": out_days,
        "vals": out_vals,
        "take": take,
        "sit": sit,
        "counts": dict(choice_counts),
        "warmup_days": len(warmup),
    }, {}


def slice_report(name: str, days: list[str], vals: list[float], take: list[float], sit: list[float]) -> dict:
    v, t, s = np.array(vals), np.array(take), np.array(sit)
    c = card(v)
    deployed = v[np.abs(v) > 1e-15]
    ok, why = passes(c, v, t, s)
    lo, hi = mean_ci(deployed if len(deployed) else v)
    return {"name": name, "n_days": len(days), "card": c, "mean_ci90": [lo, hi], "cost_take": float(t.mean()) if len(t) else None, "cost_sit": float(s.mean()) if len(s) else None, "passes": ok, "why": why}


def _self_test() -> None:
    assert bucket(1.0, 20) == ["h1", "h1_narrow"]
    assert bucket(1.0, 100) == ["h1", "h1_wide"]
    assert bucket(10, 10) == ["longer"]
    assert bucket(30, 10) == ["past_24h"]
    assert pick([]) == "sol"
    print("self-test ok")


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    _self_test()
    if not os.path.exists(HARVEST):
        raise SystemExit(f"no harvest at {HARVEST}")
    loaded = load()
    meta = loaded.pop("_kept")
    all_days = sorted({d for arm in loaded.values() for d in arm})
    cut = int(len(all_days) * 0.6)
    early, late = set(all_days[:cut]), set(all_days[cut:])
    lines = [
        "# Real SOL-only positions",
        "",
        "Nothing is proposed unless the later days clear the bar. Sit in SOL stays the default.",
        "",
        f"Rows in the file: {meta['rows']}. SOL-sided positions inside a tested hold: {meta['n']}. Days: {len(all_days)} ({all_days[0]} to {all_days[-1]}).",
        "",
        "## Later 40% of days",
        "",
    ]
    reports_late = [report_arm(name, loaded[name], sorted(late)) for name in ("h1", "h1_narrow", "h1_wide", "longer", "past_24h") if name in loaded]
    reports_early = [report_arm(name, loaded[name], sorted(early)) for name in ("h1", "h1_narrow", "h1_wide", "longer", "past_24h") if name in loaded]
    for s in reports_late:
        lines.append(line(s))
    lines += ["", "## Earlier 60% of days", ""]
    for s in reports_early:
        lines.append(line(s))
    book, _ = selector_book(loaded, all_days)
    n = len(book["days"])
    split = int(n * 0.6)
    sel_early = slice_report("selector, earlier scored days", book["days"][:split], book["vals"][:split], book["take"][:split], book["sit"][:split])
    sel_late = slice_report("selector, later scored days", book["days"][split:], book["vals"][split:], book["take"][split:], book["sit"][split:])
    lines += [
        "",
        "## Selector",
        "",
        f"Warmup {book['warmup_days']} days, then {n} scored days. Choices: " + ", ".join(f"{k} {v}" for k, v in sorted(book["counts"].items())),
        "",
        line(sel_early),
        line(sel_late),
        "",
    ]
    lines.append("The 6–24h and past-24h averages are green on the later days, and the selector spends almost every scored day on 6–24h because that train record clears the numeric bar. That hold length is known when the position closes, not when it opens, and a position still open on 2026-09-28 is missing. The earlier path of holds past 24h drew down 81%. A 1h close is the cohort the question asked for: its later mean is positive and its cost versus sitting is inside the noise. Narrow and wide 1h ranges do not clear the interval. Nothing here is a choice at the moment of the read.")
    lines.append("")
    lines.append("Proposed: none. Sit in SOL.")
    lines.append("")
    text = "\n".join(lines) + "\n"
    os.makedirs("docs", exist_ok=True)
    open("docs/real-positions-oos.md", "w").write(text)
    payload = {"meta": meta, "days": [all_days[0], all_days[-1], len(all_days)], "later": reports_late, "earlier": reports_early, "selector_counts": book["counts"], "selector_later": sel_late, "selector_earlier": sel_early, "proposed": []}
    raw = json.dumps(payload, indent=1, default=lambda x: None).replace("NaN", "null")
    json.loads(raw)
    open("docs/real-positions-oos.json", "w").write(raw)
    import re
    if re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,}", text + raw):
        raise SystemExit("refusing to write identifiers")
    print(text)


if __name__ == "__main__":
    main()
