#!/usr/bin/env python3
"""Pre-registered coin exits on Gecko 1m candles.

Locked before the run. No threshold is chosen from the result.

  sit:        return 0
  hold:       close at 24h
  stop30:     first minute whose low is 30% under the entry, fill at that close, else the 24h close
  tp50:       first minute whose high is 50% over the entry, fill at that close, no reopen, else the 24h close

Entry is the last 1m close at or before the first in-universe read, and it has to sit within
a factor of 3 of the read's own price. The path has to cover 23h after the read.

The later 40% of coins, by first-read time, is the only window that can be adopted.
Adoption needs a positive mean, a 90% day-resample interval above 0, max drawdown inside
10%, worst decile inside 5%, and at least half the deployed days positive, on both halves.
A false yes costs 3x the loss. Sitting out costs the missed gain.
"""

from __future__ import annotations

import json
import os
import sys
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

LAM = 3.0
SEED = 7


def mean_ci(xs: np.ndarray) -> tuple[float, float]:
    xs = np.asarray(xs, dtype=float)
    if len(xs) <= 1:
        v = float(xs[0]) if len(xs) else float("nan")
        return v, v
    rng = np.random.default_rng(SEED)
    idx = rng.integers(0, len(xs), size=(1000, len(xs)))
    means = np.sort(xs[idx].mean(axis=1))
    return float(means[50]), float(means[949])


def card(daily: np.ndarray) -> dict:
    equity, peak, max_dd = 1.0, 1.0, 0.0
    for r in daily:
        equity *= 1.0 + float(r)
        peak = max(peak, equity)
        max_dd = min(max_dd, equity / peak - 1.0)
    deployed = daily[np.abs(daily) > 1e-15]
    if len(deployed):
        ordered = np.sort(deployed)
        worst = float(ordered[int((len(ordered) - 1) * 0.1)])
        mean = float(deployed.mean())
        pos = float(np.mean(deployed > 0))
    else:
        worst, mean, pos = 0.0, None, 0.0
    return {
        "days": int(len(daily)),
        "deployed_days": int(len(deployed)),
        "positive_day_share": float(np.mean(daily > 0)) if len(daily) else 0.0,
        "max_drawdown": max_dd,
        "worst_decile": worst,
        "mean_per_deployed_day": mean,
        "positive_deployed_share": pos,
        "compounded": equity - 1.0,
    }


def adopt(c: dict, daily: np.ndarray) -> bool:
    if c["deployed_days"] < 3 or not (c["mean_per_deployed_day"] > 0):
        return False
    if c["compounded"] <= 0 or c["max_drawdown"] < -0.10 or c["worst_decile"] < -0.05:
        return False
    if c["positive_deployed_share"] < 0.5:
        return False
    lo, _ = mean_ci(daily[np.abs(daily) > 1e-15])
    return lo > 0


def apply_exit(window: list[dict], entry: float, mode: str) -> float:
    end = window[-1]["c"] / entry - 1.0
    if mode == "hold":
        return end
    if mode == "stop30":
        for c in window:
            if c["l"] <= entry * 0.70:
                return c["c"] / entry - 1.0
        return end
    if mode == "tp50":
        for c in window:
            if c["h"] >= entry * 1.50:
                return c["c"] / entry - 1.0
        return end
    raise ValueError(mode)


def load_rows(quant: str, candle_dir: str) -> list[dict]:
    outcomes = json.load(open(os.path.join(quant, "outcomes.json")))
    # earliest in-universe read per mint, from the sweep files, joined to a 24h outcome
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
            mcap = d.get("mcap_usd")
            if not isinstance(age, (int, float)) or age < 1 or not mcap or mcap < 200_000:
                continue
            t0 = d.get("read_at")
            if not isinstance(t0, (int, float)):
                continue
            cur = spots.get(mint)
            if cur is None or t0 < cur["t0"]:
                spots[mint] = {"t0": int(t0), "p0": d.get("price_usd"), "symbol": d.get("symbol") or "?"}
    out = []
    for mint, meta in spots.items():
        path = os.path.join(candle_dir, f"{mint}.json")
        if not os.path.exists(path):
            continue
        # outcome key is file:mint; accept any ok h24 for this mint as a price check only
        p_ref = None
        for k, v in outcomes.items():
            if k.endswith(":" + mint) and isinstance(v, dict) and v.get("status") == "ok" and abs((v.get("t0") or 0) - meta["t0"]) < 3600:
                p_ref = meta["p0"]
                break
        cs = json.load(open(path))
        cs = [c for c in cs if isinstance(c, dict) and "t" in c]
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
        day = datetime.fromtimestamp(meta["t0"], timezone.utc).strftime("%Y-%m-%d")
        out.append({
            "symbol": meta["symbol"],
            "t0": meta["t0"],
            "day": day,
            "hold": apply_exit(window, entry, "hold"),
            "stop30": apply_exit(window, entry, "stop30"),
            "tp50": apply_exit(window, entry, "tp50"),
            "ref": p_ref,
        })
    out.sort(key=lambda r: r["t0"])
    return out


def day_book(rows: list[dict], mode: str) -> tuple[list[str], np.ndarray]:
    by = defaultdict(list)
    for r in rows:
        by[r["day"]].append(0.0 if mode == "sit" else r[mode])
    days = sorted(by)
    return days, np.array([float(np.mean(by[d])) for d in days])


def decision_cost(yes: bool, ret: float) -> float:
    if yes and ret < 0:
        return LAM * (-ret)
    if (not yes) and ret > 0:
        return ret
    return 0.0


def report(rows: list[dict], title: str) -> dict:
    lines = [f"## {title}", "", f"Coins: {len(rows)}."]
    out = {"title": title, "n": len(rows), "forms": {}}
    if not rows:
        return out
    for mode in ("sit", "hold", "stop30", "tp50"):
        days, daily = day_book(rows, mode)
        c = card(daily)
        lo, hi = mean_ci(daily)
        taken = adopt(c, daily)
        by = defaultdict(list)
        for r in rows:
            by[r["day"]].append(r)
        take_cost, sit_cost = [], []
        for d in sorted(by):
            rs = by[d]
            if mode == "sit":
                take_cost.append(0.0)
                sit_cost.append(0.0)
            else:
                take_cost.append(float(np.mean([decision_cost(True, r[mode]) for r in rs])))
                sit_cost.append(float(np.mean([decision_cost(False, r[mode]) for r in rs])))
        clo, chi = mean_ci(np.array(take_cost)) if mode != "sit" else (0.0, 0.0)
        slo, shi = mean_ci(np.array(sit_cost)) if mode != "sit" else (0.0, 0.0)
        out["forms"][mode] = {
            "card": c, "mean_ci90": [lo, hi], "adopted": taken, "days": days,
            "cost_take": float(np.mean(take_cost)), "cost_take_ci90": [clo, chi],
            "cost_sit_same_path": float(np.mean(sit_cost)), "cost_sit_ci90": [slo, shi],
        }
        extra = ""
        if mode != "sit":
            extra = f", cost of taking it {float(np.mean(take_cost)):.4f} (90% {clo:.4f} to {chi:.4f}) against sitting on the same path {float(np.mean(sit_cost)):.4f} (90% {slo:.4f} to {shi:.4f})"
        lines.append(
            f"- {mode}: mean/day {c['mean_per_deployed_day'] if c['deployed_days'] else 0:+.2%} (90% {lo:+.2%} to {hi:+.2%}), positive days {c['positive_day_share']:.0%} of {c['days']}, max DD {c['max_drawdown']:+.2%}, worst decile {c['worst_decile']:+.2%}, this slice clears the bar: {taken}{extra}"
        )
    return {"text": "\n".join(lines), **out}


def _self_test() -> None:
    window = [{"t": 1, "h": 1.0, "l": 0.6, "c": 0.65}, {"t": 2, "h": 1.6, "l": 0.65, "c": 1.4}]
    assert abs(apply_exit(window, 1.0, "stop30") - (-0.35)) < 1e-9
    window2 = [{"t": 1, "h": 1.6, "l": 1.0, "c": 1.55}, {"t": 2, "h": 1.1, "l": 0.4, "c": 0.5}]
    assert abs(apply_exit(window2, 1.0, "tp50") - 0.55) < 1e-9
    assert abs(apply_exit(window2, 1.0, "hold") - (-0.5)) < 1e-9
    print("self-test ok")


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    quant = os.environ.get("QUANT_DIR", "/tmp/data-snap/quant")
    candle_dir = os.environ.get("CANDLE_DIR", "/tmp/candles")
    rows = load_rows(quant, candle_dir)
    cut = int(len(rows) * 0.6)
    early, late = rows[:cut], rows[cut:]
    parts = [report(rows, "All coins with a full 24h of 1m candles"), report(early, "Earlier 60% of coins"), report(late, "Later 40% of coins")]
    text = "\n\n".join(p["text"] for p in parts)
    both = {}
    for mode in ("hold", "stop30", "tp50"):
        both[mode] = bool(parts[1]["forms"][mode]["adopted"] and parts[2]["forms"][mode]["adopted"])
    n_files = len([n for n in os.listdir(candle_dir) if n.endswith(".json")]) if os.path.isdir(candle_dir) else 0
    text += "\n\nA form is adopted only when the earlier 60% and the later 40% both clear the bar. "
    text += " ".join(f"{m}: {'adopted' if both[m] else 'not adopted'}" for m in both) + ".\n"
    text += f"Candle files in this directory: {n_files}. Coins with a full 24h path: {len(rows)}. Most-read mints are pulled first, so this is not the universe.\n"
    os.makedirs("docs", exist_ok=True)
    open("docs/coin-exit.md", "w").write("# Coin exits on Gecko 1m\n\n" + text + "\n")
    slim = []
    for p in parts:
        slim.append({k: v for k, v in p.items() if k != "text"})
    json.dump({"lambda": LAM, "reports": slim}, open("docs/coin-exit.json", "w"), indent=1, allow_nan=False)
    print(text)


if __name__ == "__main__":
    main()
