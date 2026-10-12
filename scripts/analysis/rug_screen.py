#!/usr/bin/env python3
"""Rug screen on the 1m paths. Locked before the run. No coefficient is fit.

Ruin: the 24h end is at or below −80%. A false reject is a coin the rule
sits out whose 24h end is positive. Coins in between are neither.

The age rule is age under 12h, the cut lookout already uses. Add-ons reject
as well when the stored feature is on the bad side of 25% supply, or when
1h net flow is negative. A missing feature does not reject. Each add-on is
age or that one feature, not a stack.

Shared-funder clusters, mint authority, freeze authority, and LP lock are
scored only as coverage. They are not on enough of these reads to be a rule.

Adopt an add-on only when, on the later 40% of coins, it catches at least
two more ruins than age under 12h and does not add a false reject, and the
earlier 60% does not add a false reject either. Otherwise the capital
default stays sit in SOL, and the screen does not change.
"""

from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(__file__))
from coin_exit import apply_exit  # noqa: E402

AGE = 12.0
SUPPLY = 0.25


def dig(d: dict, path: str):
    cur = d
    for part in path.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None
        cur = cur[part]
    if isinstance(cur, bool):
        return cur
    if isinstance(cur, (int, float)):
        return cur
    return None


def first(d: dict, paths: list[str]):
    for p in paths:
        v = dig(d, p)
        if v is not None:
            return v
    return None


def load(quant: str, candle_dir: str) -> tuple[list[dict], dict]:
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
            age = d.get("age_hours")
            if not isinstance(age, (int, float)) and isinstance(d.get("age_days"), (int, float)):
                age = float(d["age_days"]) * 24.0
            mcap = d.get("mcap_usd")
            t0 = d.get("read_at")
            if not mint or not isinstance(age, (int, float)) or age < 1 or not mcap or mcap < 200_000 or not isinstance(t0, (int, float)):
                continue
            cur = spots.get(mint)
            if cur is not None and t0 >= cur["t0"]:
                continue
            m1 = ((d.get("money_all_trades") or {}).get("1h") or {})
            tx = d.get("txns_1h") if isinstance(d.get("txns_1h"), dict) else {}
            buys = m1.get("buys") if isinstance(m1.get("buys"), (int, float)) else tx.get("buys")
            sells = m1.get("sells") if isinstance(m1.get("sells"), (int, float)) else tx.get("sells")
            flow = None
            if isinstance(buys, (int, float)) and isinstance(sells, (int, float)) and (buys + sells) > 0:
                flow = (float(buys) - float(sells)) / (float(buys) + float(sells))
            spots[mint] = {
                "t0": int(t0),
                "p0": d.get("price_usd"),
                "age": float(age),
                "top10": first(d, ["gmgn.top10", "holders_structure.gmgn_top10_rate"]),
                "bundler": first(d, ["gmgn.bundler", "holders_structure.gmgn_bundler_pct"]),
                "dev": first(d, ["gmgn.dev_team", "holders_structure.gmgn_dev_team_hold_rate"]),
                "flow": flow,
                "clusters": first(d, ["exit_impact.funding_clusters_2plus"]),
                "mint_ok": first(d, ["gmgn_rug_flags.renounced_mint", "gmgn_security.renounced_mint"]),
                "freeze_ok": first(d, ["gmgn_rug_flags.renounced_freeze_account", "gmgn_security.renounced_freeze_account"]),
                "locked": first(d, ["main_pool.locked_ratio"]),
            }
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
        out.append({**{k: v for k, v in meta.items() if k != "p0"}, "end": end, "day": datetime.fromtimestamp(meta["t0"], timezone.utc).strftime("%Y-%m-%d")})
    out.sort(key=lambda r: r["t0"])
    thin = {
        "shared_funder_clusters": sum(1 for r in out if r["clusters"] is not None),
        "renounced_mint": sum(1 for r in out if r["mint_ok"] is not None),
        "renounced_freeze": sum(1 for r in out if r["freeze_ok"] is not None),
        "lp_lock": sum(1 for r in out if r["locked"] is not None),
    }
    return out, thin


def rejects(row: dict, rule: str) -> bool:
    young = row["age"] < AGE
    if rule == "age < 12h":
        return young
    if rule == "age < 6h":
        return row["age"] < 6
    if rule == "age < 12h or top10 >= 25%":
        return young or (isinstance(row["top10"], (int, float)) and row["top10"] >= SUPPLY)
    if rule == "age < 12h or bundler >= 25%":
        return young or (isinstance(row["bundler"], (int, float)) and row["bundler"] >= SUPPLY)
    if rule == "age < 12h or dev >= 25%":
        return young or (isinstance(row["dev"], (int, float)) and row["dev"] >= SUPPLY)
    if rule == "age < 12h or 1h net flow < 0":
        return young or (isinstance(row["flow"], (int, float)) and row["flow"] < 0)
    raise KeyError(rule)


RULES = (
    "age < 6h",
    "age < 12h",
    "age < 12h or top10 >= 25%",
    "age < 12h or bundler >= 25%",
    "age < 12h or dev >= 25%",
    "age < 12h or 1h net flow < 0",
)


def score(rows: list[dict], rule: str) -> dict:
    ruins = [r for r in rows if r["end"] <= -0.80]
    pos = [r for r in rows if r["end"] > 0]
    caught = [r for r in ruins if rejects(r, rule)]
    wrong = [r for r in pos if rejects(r, rule)]
    return {
        "n": len(rows),
        "ruins": len(ruins),
        "positive": len(pos),
        "caught": len(caught),
        "recall": (len(caught) / len(ruins)) if ruins else None,
        "false_rejects": len(wrong),
        "false_reject_rate": (len(wrong) / len(pos)) if pos else None,
    }


def beats(add: dict, age: dict) -> bool:
    return add["caught"] >= age["caught"] + 2 and add["false_rejects"] <= age["false_rejects"]


def fmt_rate(x) -> str:
    return "n/a" if x is None else f"{x * 100:.0f}%"


def section(rows: list[dict], title: str) -> tuple[str, dict]:
    lines = [f"## {title}", "", f"Coins: {len(rows)}."]
    out = {name: score(rows, name) for name in RULES}
    age = out["age < 12h"]
    lines.append(f"Ruins (24h end ≤ −80%): {age['ruins']}. Ended positive: {age['positive']}.")
    lines.append("")
    lines.append("| Rule | Ruins caught | Recall | False rejects | False-reject rate |")
    lines.append("| --- | ---: | ---: | ---: | ---: |")
    for name in RULES:
        s = out[name]
        lines.append(f"| {name} | {s['caught']} of {s['ruins']} | {fmt_rate(s['recall'])} | {s['false_rejects']} of {s['positive']} | {fmt_rate(s['false_reject_rate'])} |")
    lines.append("")
    return "\n".join(lines), out


def _self_test() -> None:
    rows = [
        {"age": 4, "top10": 0.1, "bundler": 0.1, "dev": 0, "flow": 0.2, "end": -0.9},
        {"age": 4, "top10": 0.1, "bundler": 0.1, "dev": 0, "flow": 0.2, "end": 0.3},
        {"age": 20, "top10": 0.4, "bundler": 0.1, "dev": 0, "flow": 0.2, "end": -0.85},
        {"age": 20, "top10": 0.4, "bundler": 0.1, "dev": 0, "flow": -0.1, "end": 0.2},
        {"age": 30, "top10": 0.1, "bundler": 0.5, "dev": 0, "flow": 0.1, "end": -0.95},
        {"age": 40, "top10": 0.1, "bundler": 0.1, "dev": 0.3, "flow": 0.1, "end": 0.1},
    ]
    age = score(rows, "age < 12h")
    assert age["ruins"] == 3 and age["caught"] == 1 and age["false_rejects"] == 1
    top = score(rows, "age < 12h or top10 >= 25%")
    assert top["caught"] == 2 and top["false_rejects"] == 2
    assert beats(top, age) is False
    flow = score(rows, "age < 12h or 1h net flow < 0")
    assert flow["false_rejects"] == 2
    print("self-test ok")


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    quant = os.environ.get("QUANT_DIR", "/tmp/data-snap/data/quant")
    candle_dir = os.environ.get("CANDLE_DIR", "/tmp/c3b/data/training/candles")
    rows, thin = load(quant, candle_dir)
    cut = int(len(rows) * 0.6)
    early, late = rows[:cut], rows[cut:]
    parts = [section(rows, "All coins with a 24h path"), section(early, "Earlier 60%"), section(late, "Later 40%")]
    adopted = []
    age_e, age_l = parts[1][1]["age < 12h"], parts[2][1]["age < 12h"]
    for name in RULES:
        if name.startswith("age < 12h or") and beats(parts[2][1][name], age_l) and parts[1][1][name]["false_rejects"] <= age_e["false_rejects"]:
            adopted.append(name)
    text = "# Rug screen\n\n"
    text += "Ruin is a 24h end at or below −80%. The age rule is under 12h. A supply add-on uses 25%, and it fires only when that field is stored. Missing authority, lock, and shared-funder fields are counted and not used as a rule.\n\n"
    text += "\n\n".join(p[0] for p in parts)
    text += "\n\n## Fields too thin to be a rule\n\n"
    text += "These are present on the coins above, and absent on the rest. A rule that treated absence as safe would be a coverage rule.\n\n"
    for k, n in thin.items():
        text += f"- {k}: {n} of {len(rows)}\n"
    text += "\n"
    text += ("Adopted screen: " + ", ".join(adopted) + ". Capital stays in SOL.\n") if adopted else "Adopted screen: none. Capital stays in SOL.\n"
    os.makedirs("docs", exist_ok=True)
    open("docs/rug-screen.md", "w").write(text + "\n")
    payload = {"thin": thin, "n": len(rows), "adopted": adopted, "slices": [p[1] for p in parts]}
    raw = json.dumps(payload, indent=1).replace("NaN", "null")
    json.loads(raw)
    import re
    if re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,}", text + raw):
        raise SystemExit("refusing to write identifiers")
    open("docs/rug-screen.json", "w").write(raw)
    print(text)


if __name__ == "__main__":
    main()
