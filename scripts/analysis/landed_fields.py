#!/usr/bin/env python3
"""sol_usd capture, and the four rug fields, from data-snapshot 955514b.

Locked before the run. Mints, pools, and owners are not written.

Capture. A position counts only when it is SOL-sided, the deposit is at
least 0.05 SOL, and every clock hour it was open has a forward-log row
with tvl_usd > 0 and sol_usd > 0. Share of the pool that hour is
dep_sol * sol_usd / tvl_usd. Expected fees are that share times the
pool's fees_usd, summed over those hours. Position fees in USD are
fees_sol times sol_usd on the open hour. The multiple is position fees
divided by expected fees. An hour with share above 1, or expected fees
at or below 0, is dropped. This is a measurement. It is not a book.
Fewer than 30 positions is too few to judge.

Rug fields. Ruin is a 24h end at or below −80%. A false reject is a
coin the rule sits out whose 24h end is positive. The age rule is under
12h. A missing field does not reject. Each add-on is age or that one
field, not a stack.

  clusters >= 1          funding_clusters_2plus, a count
  mint not renounced     stored value 0, "0", or false. 1, "1", and true do not reject
  freeze not renounced   the same, on renounced_freeze_account
  lp locked < 25%        locked_ratio is a fraction here; the 25% cut is the supply cut already used

Two sources, both locked:
  stored     the earliest read, as stored. Null stays null.
  same sweep if that value is null, the spot dossier from the same sweep
             (minutes_after is at most 16). Still not a stack.

Adopt an add-on only when, on the later 40% of coins, it catches at
least two more ruins than age under 12h and does not add a false
reject, and the earlier 60% does not add a false reject either.
Capital stays in SOL either way. The screen does not deploy.
"""

from __future__ import annotations

import gzip
import json
import os
import re
import sys
from collections import defaultdict
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(__file__))
from coin_exit import apply_exit  # noqa: E402

FEATURES = os.environ.get("RUG_FEATURES", "/tmp/9555/earliest-rug-features.json")
QUANT = os.environ.get("QUANT_DIR", "/tmp/data-snap/data/quant")
CANDLES = os.environ.get("MINT_CANDLES", "/tmp/c3b/data/training/candles")
FORWARD = os.environ.get("LP_FORWARD", "/tmp/9555/data/quant/pool-tvl-forward")
HARVEST = os.environ.get("LP_HARVEST_AFTER", "/tmp/b221/positions_sol_only_after.jsonl.gz")
AGE = 12.0
LOCK = 0.25
MIN_DEP = 0.05
MIN_CAPTURE = 30


def truthy(v):
    """True if renounced, False if explicitly not, None if missing or unrecognized."""
    if v is None:
        return None
    if v is True or v == 1 or v == "1":
        return True
    if v is False or v == 0 or v == "0":
        return False
    return None


def field(row: dict, key: str, source: str):
    v = row.get(key)
    if v is not None or source == "stored":
        return v
    spot = row.get("same_sweep_spot")
    if isinstance(spot, dict):
        return spot.get(key)
    return None


def rejects(row: dict, rule: str, source: str) -> bool:
    young = row["age"] < AGE
    if rule == "age < 12h":
        return young
    if rule == "age < 12h or clusters >= 1":
        v = field(row, "funding_clusters_2plus", source)
        return young or (isinstance(v, (int, float)) and v >= 1)
    if rule == "age < 12h or mint not renounced":
        v = truthy(field(row, "renounced_mint", source))
        return young or v is False
    if rule == "age < 12h or freeze not renounced":
        v = truthy(field(row, "renounced_freeze_account", source))
        return young or v is False
    if rule == "age < 12h or lp locked < 25%":
        v = field(row, "locked_ratio", source)
        return young or (isinstance(v, (int, float)) and v < LOCK)
    raise KeyError(rule)


RULES = (
    "age < 12h",
    "age < 12h or clusters >= 1",
    "age < 12h or mint not renounced",
    "age < 12h or freeze not renounced",
    "age < 12h or lp locked < 25%",
)


def load_ages(quant: str) -> dict[tuple[str, int], float]:
    out = {}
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
            t0 = d.get("read_at")
            if mint and isinstance(age, (int, float)) and isinstance(t0, (int, float)):
                out[(mint, int(t0))] = float(age)
    return out


def load_coins(features: str, quant: str, candle_dir: str) -> tuple[list[dict], dict]:
    raw = json.load(open(features))
    ages = load_ages(quant)
    skipped = {"no candle": 0, "no age": 0, "no path": 0}
    out = []
    for row in raw:
        mint = row.get("mint")
        t0 = row.get("read_at")
        if not mint or not isinstance(t0, (int, float)):
            skipped["no path"] += 1
            continue
        t0 = int(t0)
        path = os.path.join(candle_dir, f"{mint}.json")
        if not os.path.exists(path):
            skipped["no candle"] += 1
            continue
        age = ages.get((mint, t0))
        if age is None:
            skipped["no age"] += 1
            continue
        cs = [c for c in json.load(open(path)) if isinstance(c, dict) and "t" in c]
        cs.sort(key=lambda c: c["t"])
        before = [c for c in cs if c["t"] <= t0]
        if not before or t0 - before[-1]["t"] > 600:
            skipped["no path"] += 1
            continue
        entry = float(before[-1]["c"])
        if not entry:
            skipped["no path"] += 1
            continue
        window = [c for c in cs if t0 < c["t"] <= t0 + 24 * 3600]
        if not window or window[-1]["t"] < t0 + 23 * 3600:
            skipped["no path"] += 1
            continue
        end = apply_exit(window, entry, "hold")
        out.append({**row, "t0": t0, "age": age, "end": end})
    out.sort(key=lambda r: r["t0"])
    return out, {"file": len(raw), "scored": len(out), "skipped": skipped}


def score(rows: list[dict], rule: str, source: str) -> dict:
    ruins = [r for r in rows if r["end"] <= -0.80]
    pos = [r for r in rows if r["end"] > 0]
    caught = sum(1 for r in ruins if rejects(r, rule, source))
    wrong = sum(1 for r in pos if rejects(r, rule, source))
    return {
        "n": len(rows),
        "ruins": len(ruins),
        "positive": len(pos),
        "caught": caught,
        "false_rejects": wrong,
    }


def beats(add: dict, age: dict) -> bool:
    return add["caught"] >= age["caught"] + 2 and add["false_rejects"] <= age["false_rejects"]


def coverage(rows: list[dict], source: str) -> dict:
    keys = {
        "clusters": "funding_clusters_2plus",
        "renounced_mint": "renounced_mint",
        "renounced_freeze": "renounced_freeze_account",
        "lp_lock": "locked_ratio",
    }
    return {name: sum(1 for r in rows if field(r, key, source) is not None) for name, key in keys.items()}


def capture(forward: str, harvest: str) -> dict:
    if not os.path.isdir(forward) or not os.path.exists(harvest):
        return {"why": "forward log or harvest not on disk", "n": 0}
    hours: dict[str, dict[int, dict]] = {}
    stamps = set()
    for name in os.listdir(forward):
        if not name.endswith(".json") or name.startswith("_"):
            continue
        rows = json.load(open(os.path.join(forward, name)))
        if not isinstance(rows, list):
            continue
        got = {}
        for r in rows:
            if isinstance(r, dict) and isinstance(r.get("t"), (int, float)):
                got[int(r["t"])] = r
                stamps.add(int(r["t"]))
        hours[name[:-5]] = got
    multiples = []
    full = 0
    partial = 0
    dropped_share = 0
    with gzip.open(harvest, "rt") as fh:
        for line in fh:
            r = json.loads(line)
            opened, closed, pool = r.get("opened"), r.get("closed"), r.get("pool")
            dep, fees = r.get("dep_sol"), r.get("fees_sol")
            if r.get("dep_token_share") not in (0, 0.0):
                continue
            if not isinstance(opened, (int, float)) or not isinstance(closed, (int, float)):
                continue
            if not isinstance(dep, (int, float)) or dep < MIN_DEP or not isinstance(fees, (int, float)):
                continue
            if pool not in hours or closed <= opened:
                continue
            opened, closed = int(opened), int(closed)
            need = list(range((opened // 3600) * 3600, ((closed - 1) // 3600) * 3600 + 1, 3600))
            have = hours[pool]
            touched = False
            covered = True
            for t in need:
                row = have.get(t)
                if row is None:
                    covered = False
                    continue
                touched = True
                tvl, sol = row.get("tvl_usd"), row.get("sol_usd")
                if not isinstance(tvl, (int, float)) or tvl <= 0 or not isinstance(sol, (int, float)) or sol <= 0:
                    covered = False
            if not touched or not need:
                continue
            if not covered:
                partial += 1
                continue
            full += 1
            open_row = have[(opened // 3600) * 3600]
            expected = 0.0
            bad = False
            for t in need:
                row = have[t]
                share = dep * float(row["sol_usd"]) / float(row["tvl_usd"])
                if share > 1:
                    bad = True
                    break
                expected += share * float(row.get("fees_usd") or 0)
            if bad:
                dropped_share += 1
                continue
            if expected <= 0:
                continue
            multiples.append(fees * float(open_row["sol_usd"]) / expected)
    multiples.sort()

    def q(p: float):
        if not multiples:
            return None
        return multiples[min(len(multiples) - 1, int(p * (len(multiples) - 1)))]

    clock = [datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%d %H:%M UTC") for t in sorted(stamps)]
    return {
        "clock_hours": clock,
        "pools": len(hours),
        "fully_covered": full,
        "partial": partial,
        "dropped_share_above_1": dropped_share,
        "n": len(multiples),
        "median": q(0.5),
        "p10": q(0.1),
        "p90": q(0.9),
        "judged": len(multiples) >= MIN_CAPTURE,
        "why": None if len(multiples) >= MIN_CAPTURE else f"{len(multiples)} positions, under {MIN_CAPTURE}, so the multiple is not judged",
    }


def fmt_x(x) -> str:
    return "n/a" if x is None else f"{x:.2f}×"


def render(meta: dict, blocks: list[tuple[str, str, dict]], adopted: list[str], cap: dict, cover: dict) -> str:
    lines = [
        "# sol_usd and the rug fields",
        "",
        "Nothing here changes the capital default. Sit in SOL.",
        "",
        f"Feature file: {meta['file']} mints. Scored, with a local 1m path and an age at that read: {meta['scored']}. Skipped: {meta['skipped']}.",
        "",
        "## Capture multiple",
        "",
        "Position fees in USD, divided by the share of the pool's hourly fees the SOL deposit would have earned. "
        "A position counts only when every hour it was open is in the forward log.",
        "",
        f"Clock hours in the log: {', '.join(cap.get('clock_hours') or [])}. Pools: {cap.get('pools')}. "
        f"Fully covered: {cap.get('fully_covered')}. Partial overlap: {cap.get('partial')}. "
        f"Dropped because the deposit exceeded that hour's TVL: {cap.get('dropped_share_above_1')}.",
        f"Multiples: {cap.get('n')}. Median {fmt_x(cap.get('median'))}, 10th {fmt_x(cap.get('p10'))}, 90th {fmt_x(cap.get('p90'))}.",
        (cap.get("why") or "The sample is large enough to report, and it is still not a book."),
        "",
        "## Rug fields",
        "",
        "Ruin is a 24h end at or below −80%. Missing fields do not reject. "
        "Same-sweep values fill a null only in that source, and only from a spot read at most 16 minutes later.",
        "",
    ]
    for source, label in (("stored", "as stored on the earliest read"), ("sweep", "nulls filled from the same sweep")):
        lines.append(f"### {label}")
        lines.append("")
        c = cover[source]
        lines.append(
            f"Coverage: clusters {c['clusters']}, mint {c['renounced_mint']}, freeze {c['renounced_freeze']}, lock {c['lp_lock']}, of {meta['scored']}."
        )
        lines.append("")
        for title, _source, table in blocks:
            if _source != source:
                continue
            lines.append(f"#### {title}")
            lines.append("")
            lines.append("| Rule | Ruins caught | False rejects |")
            lines.append("| --- | ---: | ---: |")
            for name in RULES:
                s = table[name]
                lines.append(f"| {name} | {s['caught']} of {s['ruins']} | {s['false_rejects']} of {s['positive']} |")
            lines.append("")
    lines.append("Adopted screen: " + (", ".join(adopted) if adopted else "none") + ". Capital stays in SOL.")
    lines.append("")
    return "\n".join(lines)


def _self_test() -> None:
    assert truthy(1) is True and truthy("1") is True and truthy(True) is True
    assert truthy(0) is False and truthy("0") is False and truthy(False) is False
    assert truthy(None) is None and truthy("yes") is None
    row = {
        "age": 20, "end": -0.9,
        "funding_clusters_2plus": None, "renounced_mint": None, "renounced_freeze_account": None, "locked_ratio": None,
        "same_sweep_spot": {"funding_clusters_2plus": 2, "renounced_mint": 0, "renounced_freeze_account": "1", "locked_ratio": 0.1},
    }
    assert rejects(row, "age < 12h or clusters >= 1", "stored") is False
    assert rejects(row, "age < 12h or clusters >= 1", "sweep") is True
    assert rejects(row, "age < 12h or mint not renounced", "sweep") is True
    assert rejects(row, "age < 12h or freeze not renounced", "sweep") is False
    assert rejects(row, "age < 12h or lp locked < 25%", "sweep") is True
    # one hour: 1 SOL, SOL at $100, TVL $10,000, pool fees $10, position fees 0.01 SOL
    share = 1 * 100 / 10_000
    expected = share * 10
    multiple = 0.01 * 100 / expected
    assert abs(multiple - 10) < 1e-9
    age = {"caught": 5, "false_rejects": 3}
    assert beats({"caught": 7, "false_rejects": 3}, age) is True
    assert beats({"caught": 7, "false_rejects": 4}, age) is False
    assert beats({"caught": 6, "false_rejects": 3}, age) is False
    print("self-test ok")


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    _self_test()
    rows, meta = load_coins(FEATURES, QUANT, CANDLES)
    cut = int(len(rows) * 0.6)
    slices = (("All scored coins", rows), ("Earlier 60%", rows[:cut]), ("Later 40%", rows[cut:]))
    blocks = []
    adopted = []
    cover = {}
    for source in ("stored", "sweep"):
        cover[source] = coverage(rows, source)
        tables = {}
        for title, part in slices:
            table = {name: score(part, name, source) for name in RULES}
            tables[title] = table
            blocks.append((title, source, table))
        age_e = tables["Earlier 60%"]["age < 12h"]
        age_l = tables["Later 40%"]["age < 12h"]
        for name in RULES:
            if not name.startswith("age < 12h or"):
                continue
            if beats(tables["Later 40%"][name], age_l) and tables["Earlier 60%"][name]["false_rejects"] <= age_e["false_rejects"]:
                adopted.append(f"{name} ({source})")
    cap = capture(FORWARD, HARVEST)
    text = render(meta, blocks, adopted, cap, cover)
    payload = {"meta": meta, "coverage": cover, "capture": cap, "adopted": adopted, "blocks": [
        {"window": t, "source": s, "rules": table} for t, s, table in blocks
    ]}
    raw = json.dumps(payload, indent=1, default=lambda x: None).replace("NaN", "null")
    json.loads(raw)
    if re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,}", text + raw):
        raise SystemExit("refusing to write identifiers")
    os.makedirs("docs", exist_ok=True)
    open("docs/landed-fields.md", "w").write(text)
    open("docs/landed-fields.json", "w").write(raw)
    print(text)


if __name__ == "__main__":
    main()
