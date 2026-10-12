#!/usr/bin/env python3
"""Age avoid on the 1m candles. Thresholds are the age-card buckets, not a search.

Locked before the run.

  sit:            return 0
  hold:           24h end
  avoid under 6h: sit when age < 6h, otherwise hold
  avoid under 12h
  only 72h and older: sit unless age >= 72h

Ruin is a 24h low at or under −70%. A wrong reject is a coin the rule sits out
whose 24h end is positive. The capital book is adopted only when the earlier 60%
of coins and the later 40% both have a positive mean, a 90% day-bootstrap
interval above 0, drawdown inside 10%, worst decile inside 5%, half the days
positive, and a cost below sitting. Otherwise the default stays sit in SOL.
"""

from __future__ import annotations

import json
import os
import sys
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
from coin_exit import LAM, apply_exit, decision_cost  # noqa: E402
from walkforward_oos import card, mean_ci, passes  # noqa: E402

RULES = (
    ("sit", None),
    ("hold", 0.0),
    ("avoid under 6h", 6.0),
    ("avoid under 12h", 12.0),
    ("only 72h and older", 72.0),
)


def load(quant: str, candle_dir: str) -> list[dict]:
    spots: dict[str, dict] = {}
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
            if not mint:
                continue
            age = d.get("age_hours")
            if not isinstance(age, (int, float)) and isinstance(d.get("age_days"), (int, float)):
                age = float(d["age_days"]) * 24.0
            mcap = d.get("mcap_usd")
            if not isinstance(age, (int, float)) or age < 1 or not mcap or mcap < 200_000:
                continue
            t0 = d.get("read_at")
            if not isinstance(t0, (int, float)):
                continue
            cur = spots.get(mint)
            if cur is None or t0 < cur["t0"]:
                spots[mint] = {"t0": int(t0), "p0": d.get("price_usd"), "age": float(age)}
    out = []
    for mint, meta in spots.items():
        path = os.path.join(candle_dir, f"{mint}.json")
        if not os.path.exists(path):
            continue
        cs = [c for c in json.load(open(path)) if isinstance(c, dict) and "t" in c]
        cs.sort(key=lambda c: c["t"])
        before = [c for c in cs if c["t"] <= meta["t0"]]
        if not before or meta["t0"] - before[-1]["t"] > 600:
            continue
        entry = float(before[-1]["c"])
        if not entry or (isinstance(meta["p0"], (int, float)) and meta["p0"] and (entry / meta["p0"] > 3 or entry / meta["p0"] < 1 / 3)):
            continue
        window = [c for c in cs if meta["t0"] < c["t"] <= meta["t0"] + 24 * 3600]
        if not window or window[-1]["t"] < meta["t0"] + 23 * 3600:
            continue
        end = apply_exit(window, entry, "hold")
        low = min(float(c["l"]) for c in window) / entry - 1.0
        out.append({
            "t0": meta["t0"],
            "age": meta["age"],
            "day": datetime.fromtimestamp(meta["t0"], timezone.utc).strftime("%Y-%m-%d"),
            "end": end,
            "low": low,
        })
    out.sort(key=lambda r: r["t0"])
    return out


def taken(row: dict, min_age: float | None) -> float | None:
    if min_age is None:
        return 0.0
    if row["age"] < min_age:
        return 0.0
    return row["end"]


def book(rows: list[dict], min_age: float | None) -> dict:
    by = defaultdict(list)
    for r in rows:
        by[r["day"]].append(taken(r, min_age))
    days = sorted(by)
    daily = np.array([float(np.mean(by[d])) for d in days]) if days else np.array([])
    take, sit = [], []
    for d in days:
        rs = by[d]
        # decision cost against the hold the rule could have taken: yes when the rule holds
        yeses = []
        for r in rows:
            if r["day"] != d:
                continue
            yes = min_age is not None and r["age"] >= min_age
            ret = r["end"]
            yeses.append((yes, ret))
        take.append(float(np.mean([decision_cost(y, ret) for y, ret in yeses])))
        sit.append(float(np.mean([decision_cost(False, ret) for _, ret in yeses])))
    c = card(daily) if len(daily) else card(np.array([0.0]))
    take_a, sit_a = np.array(take), np.array(sit)
    if min_age is None:
        ok, why = False, "the default"
    else:
        ok, why = passes(c, daily, take_a, sit_a)
    rejected = [r for r in rows if min_age is not None and r["age"] < min_age]
    kept = [r for r in rows if min_age is None or r["age"] >= min_age]
    if min_age is None:
        rejected, kept = [], list(rows)
    ruin = [r for r in rejected if r["low"] <= -0.70]
    wrong = [r for r in rejected if r["end"] > 0]
    loss_removed = sum(r["end"] for r in rejected if r["end"] < 0)
    gain_missed = sum(r["end"] for r in rejected if r["end"] > 0)
    return {
        "card": c,
        "mean_ci90": list(mean_ci(daily)) if len(daily) else [None, None],
        "worst_day": float(min(daily)) if len(daily) else None,
        "passes": ok,
        "why": why,
        "rejected": len(rejected),
        "kept": len(kept),
        "ruin_caught": len(ruin),
        "wrong_reject": len(wrong),
        "loss_removed": loss_removed,
        "gain_missed": gain_missed,
        "worst_end_kept": min((r["end"] for r in kept), default=None),
        "worst_end_all": min((r["end"] for r in rows), default=None),
        "cost_take": float(take_a.mean()) if len(take_a) else None,
        "cost_sit": float(sit_a.mean()) if len(sit_a) else None,
    }


def fmt(x) -> str:
    if x is None:
        return "n/a"
    return f"{x * 100:+.2f}%"


def section(rows: list[dict], title: str) -> tuple[str, dict]:
    lines = [f"## {title}", "", f"Coins: {len(rows)}."]
    out = {}
    if not rows:
        return "\n".join(lines), out
    n_ruin = sum(1 for r in rows if r["low"] <= -0.70)
    lines.append(f"Coins whose 24h low hit −70%: {n_ruin}.")
    lines.append("")
    lines.append("| Rule | Kept | Rejected | Ruins caught | Wrong rejects (end > 0) | Sum of rejected losses | Gain missed | %/day | 90% interval | Positive days | Max DD | Worst day | Worst end kept | Clears |")
    lines.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- |")
    for name, min_age in RULES:
        b = book(rows, min_age)
        out[name] = b
        c = b["card"]
        lo, hi = b["mean_ci90"]
        lines.append(
            f"| {name} | {b['kept']} | {b['rejected']} | {b['ruin_caught']} | {b['wrong_reject']} | {b['loss_removed']*100:+.1f} pp | {b['gain_missed']*100:+.1f} pp | {fmt(c['mean_per_deployed_day'] if c['deployed_days'] else 0)} | {fmt(lo)} to {fmt(hi)} | {c['positive_day_share']:.0%} of {c['days']} | {fmt(c['max_drawdown'])} | {fmt(b['worst_day'])} | {fmt(b['worst_end_kept'])} | {b['passes']} |"
        )
    lines.append("")
    lines.append("Sum of rejected losses is the sum of the 24h ends of rejected coins that finished negative, in percentage points of one coin each. It is not a portfolio return. Worst end kept is the worst 24h end among coins the rule still holds.")
    return "\n".join(lines), out


def _self_test() -> None:
    rows = [
        {"t0": 1, "age": 2, "day": "d1", "end": -0.9, "low": -0.95},
        {"t0": 2, "age": 80, "day": "d1", "end": 0.1, "low": -0.1},
        {"t0": 3, "age": 3, "day": "d2", "end": 0.2, "low": -0.8},
        {"t0": 4, "age": 90, "day": "d2", "end": -0.05, "low": -0.2},
    ]
    b = book(rows, 6.0)
    assert b["rejected"] == 2
    assert b["ruin_caught"] == 2
    assert b["wrong_reject"] == 1
    assert abs(b["loss_removed"] - (-0.9)) < 1e-9
    assert abs(b["gain_missed"] - 0.2) < 1e-9
    assert book(rows, None)["passes"] is False
    print("self-test ok")


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    quant = os.environ.get("QUANT_DIR", "/tmp/data-snap/data/quant")
    candle_dir = os.environ.get("CANDLE_DIR", "/tmp/c3b/data/training/candles")
    rows = load(quant, candle_dir)
    cut = int(len(rows) * 0.6)
    early, late = rows[:cut], rows[cut:]
    parts = [section(rows, "All coins"), section(early, "Earlier 60% of coins"), section(late, "Later 40% of coins")]
    adopted = []
    for name, _ in RULES:
        if name == "sit":
            continue
        if parts[1][1].get(name, {}).get("passes") and parts[2][1].get(name, {}).get("passes"):
            adopted.append(name)
    text = "# Age avoid on 1m candles\n\n"
    text += "Thresholds are the age-card buckets. They were not chosen from this sample.\n\n"
    text += "\n\n".join(p[0] for p in parts)
    text += "\n\nA rule is adopted only when both halves clear the bar, including the cost versus sitting. "
    text += ("Adopted: " + ", ".join(adopted) + ".\n") if adopted else "Adopted: none. Sit in SOL.\n"
    os.makedirs("docs", exist_ok=True)
    open("docs/avoid-age.md", "w").write(text + "\n")
    payload = {"lambda": LAM, "n": len(rows), "adopted": adopted, "reports": [p[1] for p in parts]}
    raw = json.dumps(payload, indent=1, default=lambda x: None).replace("NaN", "null")
    json.loads(raw)
    import re
    if re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,}", text + raw):
        raise SystemExit("refusing to write identifiers")
    open("docs/avoid-age.json", "w").write(raw)
    print(text)


if __name__ == "__main__":
    main()
