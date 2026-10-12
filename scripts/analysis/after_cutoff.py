#!/usr/bin/env python3
"""Positions closed after 2026-09-28, and the consistent-wallet gate.

Locked before the run. Owners, pools, and mints are not written.

The cutoff is the previous harvest's last close, 2026-09-28 15:13:07 UTC.
The new file is positions opened or closed after that. Both files are read.
A position id that appears twice is kept once.

1. Consistent-wallet presence, the rule already locked in queue_oos.py.
   A wallet is consistent at a read when positions closed strictly before
   that read number at least 30, fall on at least 5 distinct UTC days, and
   sum to a positive pnl in SOL. Presence means one of those wallets has a
   position in that pool with opened <= read < closed. The book is the 1h
   SOL-below Bid-Ask hold when present, and 0 otherwise. The live
   open-portfolio endpoint is not used.

2. Closes whose open is on or after the cutoff. Same filters as
   real_positions_oos.py: SOL-sided, deposit at least 0.05 SOL, pnl/deposit
   between -1 and 50. Hold buckets are 0.5–1.5h, that cohort with at most
   40 bins, that cohort with at least 80 bins, 6–24h, and past 24h. Days are
   the UTC open date, pool-weighted. These holds are known at the close, not
   at the open, so a numeric clear is not a proposal.

3. Positions opened before the cutoff and closed after it. That is the tail
   the previous file dropped. One table, not a rule.

A book is proposed only when both of these windows clear: the days after the
first three calendar days, and the later 40% of calendar days. Clearing means
the standing bar (positive mean, 90% interval above 0, drawdown inside 10%,
worst decile inside 5%, half the days positive, at least 3 deployed days,
false-yes cost below sitting with that gap's interval above 0) and a worst
day inside 5%. Only the presence gate is knowable at the read.

The capture multiple stays blank. Forward `price` is the pool price, not
SOL per USD, so a SOL deposit cannot be turned into a share of `tvl_usd`.
"""

from __future__ import annotations

import gzip
import json
import math
import os
import re
import sys
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
from real_positions_oos import bucket  # noqa: E402
from walkforward_oos import (  # noqa: E402
    card,
    decision_cost,
    fmt_pct,
    load_candles,
    load_lp_reads,
    mean_ci,
    passes,
    simulate,
)

OLD = os.environ.get("LP_HARVEST", "/tmp/data-snap/data/lp/positions_sol_only.jsonl.gz")
NEW = os.environ.get("LP_HARVEST_AFTER", "/tmp/b221/positions_sol_only_after.jsonl.gz")
FORWARD = os.environ.get("LP_FORWARD", "/tmp/b221/data/quant/pool-tvl-forward")
CUTOFF = 1790608387  # 2026-09-28 15:13:07 UTC
MIN_POS = 30
MIN_DAYS = 5
MIN_DEP = 0.05
ARMS = ("h1", "h1_narrow", "h1_wide", "longer", "past_24h")


def windows(days: list[str]) -> list[tuple[str, list[str]]]:
    if not days:
        return [("days after three earlier days", []), ("later 40% of calendar days", [])]
    return [
        ("days after three earlier days", days[3:]),
        ("later 40% of calendar days", days[int(len(days) * 0.6):]),
    ]


def score_daily(name: str, daily: list[float], take: list[float], sit: list[float], deployed: int) -> dict:
    daily_a = np.array(daily, dtype=float) if daily else np.array([])
    empty = {
        "days": 0, "deployed_days": 0, "positive_day_share": 0.0, "max_drawdown": 0.0,
        "worst_decile": 0.0, "mean_per_deployed_day": 0.0, "positive_deployed_share": 0.0, "compounded": 0.0,
    }
    c = card(daily_a) if len(daily_a) else empty
    take_a = np.array(take, dtype=float) if take else np.array([])
    sit_a = np.array(sit, dtype=float) if sit else np.array([])
    ok, why = (False, "no days")
    if len(daily_a):
        ok, why = passes(c, daily_a, take_a, sit_a)
    worst = float(min(daily)) if daily else None
    if c["deployed_days"] < 3:
        ok, why = False, f"deployed on {c['deployed_days']} days, {deployed} reads"
    elif worst is not None and worst < -0.05:
        ok, why = False, "worst day past 5%"
    dep = daily_a[np.abs(daily_a) > 1e-15] if len(daily_a) else daily_a
    lo, hi = mean_ci(dep if len(dep) else daily_a) if len(daily_a) else (None, None)
    return {
        "name": name, "days_n": c["days"], "daily": [round(float(x), 6) for x in daily],
        "card": c, "mean_ci90": [lo, hi], "worst_day": worst, "deployed_reads": deployed,
        "passes": bool(ok), "why": why,
    }


def gate_book(rows: list[dict], mode: str) -> dict:
    by = defaultdict(lambda: defaultdict(list))
    deployed = 0
    for r in rows:
        yes = True if mode == "all" else bool(r["present"])
        if yes:
            deployed += 1
        by[r["day"]][r["address"]].append((yes, r["pnl"]))
    daily, take, sit = [], [], []
    for d in sorted(by):
        pr, pt, ps = [], [], []
        for rs in by[d].values():
            pr.append(float(np.mean([pnl if yes else 0.0 for yes, pnl in rs])))
            pt.append(float(np.mean([decision_cost(yes, pnl) for yes, pnl in rs])))
            ps.append(float(np.mean([decision_cost(False, pnl) for _, pnl in rs])))
        daily.append(float(np.mean(pr)))
        take.append(float(np.mean(pt)))
        sit.append(float(np.mean(ps)))
    name = "1h Bid-Ask" if mode == "all" else "1h Bid-Ask, consistent wallet in the pool"
    return score_daily(name, daily, take, sit, deployed)


def arm_book(name: str, day_pool: dict, days: list[str]) -> dict:
    daily, take, sit = [], [], []
    deployed_pos = 0
    for d in days:
        pools = day_pool.get(d)
        if not pools:
            continue
        vals = [float(np.mean(v)) for v in pools.values()]
        deployed_pos += sum(len(v) for v in pools.values())
        m = float(np.mean(vals))
        daily.append(m)
        take.append(decision_cost(True, m))
        sit.append(decision_cost(False, m))
    return score_daily(name, daily, take, sit, deployed_pos)


def load_all(paths: list[str], first_read: int) -> dict:
    """One pass. Pool addresses stay in memory until the caller drops them."""
    owners: dict[str, int] = {}
    seen: set[str] = set()
    closes: list[tuple] = []
    intervals: dict[str, list[tuple]] = defaultdict(list)
    returns: list[tuple] = []
    straddles: list[tuple] = []
    rows = 0
    dup = 0
    last_close = 0
    new_rows = 0

    def oid(s: str) -> int:
        i = owners.get(s)
        if i is None:
            i = len(owners)
            owners[s] = i
        return i

    for pi, path in enumerate(paths):
        with gzip.open(path, "rt") as fh:
            for line in fh:
                rows += 1
                if pi == 1:
                    new_rows += 1
                r = json.loads(line)
                pos = r.get("position")
                if not pos or pos in seen:
                    dup += int(bool(pos))
                    continue
                seen.add(pos)
                if r.get("dep_token_share") not in (0, 0.0):
                    continue
                opened, closed, pnl = r.get("opened"), r.get("closed"), r.get("pnl_sol")
                if not isinstance(opened, (int, float)) or not isinstance(closed, (int, float)) or not isinstance(pnl, (int, float)):
                    continue
                opened, closed, pnl = int(opened), int(closed), float(pnl)
                if closed > last_close:
                    last_close = closed
                owner = oid(str(r.get("owner") or ""))
                pool = str(r.get("pool") or "")
                day = datetime.fromtimestamp(closed, timezone.utc).strftime("%Y-%m-%d")
                closes.append((closed, owner, pnl, day))
                if closed > first_read:
                    intervals[pool].append((opened, closed, owner))
                dep, hold = r.get("dep_sol") or 0, r.get("hold_h")
                if not isinstance(dep, (int, float)) or dep < MIN_DEP or not isinstance(hold, (int, float)):
                    continue
                ret = pnl / float(dep)
                if not math.isfinite(ret) or ret < -1 or ret > 50:
                    continue
                names = tuple(bucket(float(hold), int(r.get("bins") or 0)))
                if not names:
                    continue
                open_day = datetime.fromtimestamp(opened, timezone.utc).strftime("%Y-%m-%d")
                row = (pool, open_day, ret, names)
                if opened >= CUTOFF:
                    returns.append(row)
                elif closed >= CUTOFF:
                    straddles.append(row)
    for seq in intervals.values():
        seq.sort()
    closes.sort()
    return {
        "closes": closes,
        "intervals": intervals,
        "returns": returns,
        "straddles": straddles,
        "owners": len(owners),
        "rows": rows,
        "dup": dup,
        "new_rows": new_rows,
        "last_close": last_close,
    }


def mark_presence(reads: list[dict], closes: list[tuple], intervals: dict[str, list[tuple]]) -> dict:
    counts: dict[int, int] = defaultdict(int)
    pnls: dict[int, float] = defaultdict(float)
    days: dict[int, set] = defaultdict(set)
    ptr = 0
    present_reads = 0
    any_open = 0
    for r in reads:
        t = r["read_at"]
        while ptr < len(closes) and closes[ptr][0] < t:
            _closed, owner, pnl, day = closes[ptr]
            counts[owner] += 1
            pnls[owner] += pnl
            days[owner].add(day)
            ptr += 1
        present = False
        opened_here = False
        for opened, closed, owner in intervals.get(r["address"], ()):
            if opened > t:
                break
            if closed <= t:
                continue
            opened_here = True
            if counts[owner] >= MIN_POS and len(days[owner]) >= MIN_DAYS and pnls[owner] > 0:
                present = True
                break
        r["present"] = present
        present_reads += int(present)
        any_open += int(opened_here)
    consistent = sum(1 for o in counts if counts[o] >= MIN_POS and len(days[o]) >= MIN_DAYS and pnls[o] > 0)
    return {
        "present_reads": present_reads,
        "any_open_reads": any_open,
        "consistent_wallets_at_last_read": consistent,
    }


def build_arms(rows: list[tuple]) -> dict:
    acc: dict[str, dict[str, dict[str, list[float]]]] = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
    for pool, day, ret, names in rows:
        for name in names:
            acc[name][day][pool].append(ret)
    return acc


def describe_tail(rows: list[tuple]) -> dict:
    by: dict[str, list[float]] = defaultdict(list)
    for _pool, _day, ret, names in rows:
        by["all"].append(ret)
        for name in names:
            by[name].append(ret)
    out: dict = {"positions": len(rows)}
    for name, xs in by.items():
        a = np.array(xs, dtype=float)
        out[name] = {
            "n": int(len(a)),
            "mean": float(a.mean()) if len(a) else None,
            "median": float(np.median(a)) if len(a) else None,
            "share_below_minus_50": float(np.mean(a <= -0.5)) if len(a) else None,
        }
    return out


def forward_overlap(path: str, positions_path: str) -> dict:
    if not os.path.isdir(path):
        return {"why": "forward log not on disk", "capture_multiple": None}
    hours: dict[str, dict[int, dict]] = {}
    for name in os.listdir(path):
        if not name.endswith(".json") or name.startswith("_"):
            continue
        rows = json.load(open(os.path.join(path, name)))
        if isinstance(rows, list):
            hours[name[:-5]] = {int(r["t"]): r for r in rows if isinstance(r, dict) and isinstance(r.get("t"), (int, float))}
    span = [t for h in hours.values() for t in h]
    full = 0
    partial = 0
    with gzip.open(positions_path, "rt") as fh:
        for line in fh:
            r = json.loads(line)
            opened, closed, pool = r.get("opened"), r.get("closed"), r.get("pool")
            if not isinstance(opened, (int, float)) or not isinstance(closed, (int, float)) or pool not in hours:
                continue
            opened, closed = int(opened), int(closed)
            if closed <= opened:
                continue
            need = range((opened // 3600) * 3600, ((closed - 1) // 3600) * 3600 + 1, 3600)
            have = hours[pool]
            touched = False
            covered = True
            n = 0
            for t in need:
                n += 1
                row = have.get(t)
                if row is None:
                    covered = False
                    continue
                touched = True
                tvl = row.get("tvl_usd")
                if not isinstance(tvl, (int, float)) or tvl <= 0:
                    covered = False
            if not touched:
                continue
            if covered and n:
                full += 1
            else:
                partial += 1
    return {
        "pools": len(hours),
        "hours": sum(len(h) for h in hours.values()),
        "first": datetime.fromtimestamp(min(span), timezone.utc).strftime("%Y-%m-%d %H:%M UTC") if span else None,
        "last": datetime.fromtimestamp(max(span), timezone.utc).strftime("%Y-%m-%d %H:%M UTC") if span else None,
        "positions_fully_inside": full,
        "positions_partially_overlapping": partial,
        "capture_multiple": None,
        "why": "price on the forward log is the pool price, not SOL per USD, so dep_sol cannot be divided into tvl_usd",
    }


def line(s: dict, unit: str) -> str:
    c = s["card"]
    lo, hi = s["mean_ci90"]
    return (
        f"- {s['name']}: {s['deployed_reads']} {unit}, {c['days']} days, {fmt_pct(c['mean_per_deployed_day'])}/day "
        f"(90% {fmt_pct(lo)} to {fmt_pct(hi)}), positive days {c['positive_day_share']:.0%}, "
        f"max DD {fmt_pct(c['max_drawdown'])}, worst day {fmt_pct(s['worst_day'])}. {s['why']}."
    )


def render(meta: dict, gate: dict, gate_blocks: list[tuple[str, list[dict]]], arm_blocks: list[tuple[str, list[dict]]], tail: dict, cap: dict) -> str:
    lines = [
        "# After the 28 Sep cutoff",
        "",
        "Nothing is proposed unless a rule knowable at the read clears both windows. Sit in SOL stays the default.",
        "",
        f"New file rows: {meta['new_rows']}. Wallets across both files: {meta['owners']}. "
        f"Last close: {meta['last_close']}. Opens on or after the cutoff, inside a tested hold: {meta['after_kept']}. "
        f"Open at the cutoff and closed since: {meta['straddle']}. Duplicate position ids dropped: {meta['dup']}.",
        "",
        "## Consistent wallet in the pool",
        "",
        f"Scored 1h paths: {meta['scored_reads']} of {meta['reads']} reads, {meta['days']} days ({meta['first_day']} to {meta['last_day']}). "
        f"A harvested position was still open on {gate['any_open_reads']} of those reads. "
        f"A consistent wallet (30 closes, 5 days, positive SOL, using only closes before the read) was in the pool on {gate['present_reads']}. "
        f"Wallets consistent at the last read: {gate['consistent_wallets_at_last_read']}. "
        f"The gate is open on {gate['present_reads']} of {meta['scored_reads']} scored reads, so it does not separate pools from the always-on book.",
        "",
    ]
    for title, rows in gate_blocks:
        lines += [f"### {title}", ""]
        for s in rows:
            lines.append(line(s, "reads"))
        lines.append("")
    lines += [
        "## Opens on or after the cutoff",
        "",
        "The hold length is known when the position closes. A clear on this table is not a choice at the open.",
        "",
    ]
    for title, rows in arm_blocks:
        lines += [f"### {title}", ""]
        for s in rows:
            lines.append(line(s, "positions"))
        lines.append("")
    lines += ["## Open at the cutoff, closed since", ""]
    lines.append(
        f"Positions: {tail.get('positions', 0)}. This is the tail the 28 Sep file did not have. "
        f"The mean across all of them is {fmt_pct((tail.get('all') or {}).get('mean'))}. "
        "It is not a rule, and the hold is still known only at the close."
    )
    for name in ("h1", "h1_narrow", "h1_wide", "longer", "past_24h", "all"):
        b = tail.get(name)
        if not b:
            continue
        lines.append(
            f"- {name}: {b['n']} positions, mean {fmt_pct(b['mean'])}, median {fmt_pct(b['median'])}, "
            f"share at or below −50% {b['share_below_minus_50']:.0%}."
        )
    lines += [
        "",
        "## Capture multiple",
        "",
        f"Forward log: {cap.get('pools')} pools, {cap.get('hours')} hours, {cap.get('first')} to {cap.get('last')}. "
        f"Positions fully inside a logged pool's hours: {cap.get('positions_fully_inside')}. "
        f"Partial overlap: {cap.get('positions_partially_overlapping')}. "
        f"The multiple stays blank. {cap.get('why')}.",
        "",
        "Proposed: none. Sit in SOL.",
        "",
    ]
    return "\n".join(lines)


def _self_test() -> None:
    closes = [(1000 + i, 1, 0.01, f"d{i % 5}") for i in range(30)]
    intervals = {"pool": [(50, 5000, 1)]}
    reads = [{"read_at": 2000, "address": "pool", "pnl": 0.01, "day": "2026-10-02"}]
    info = mark_presence(reads, closes, intervals)
    assert reads[0]["present"] is True
    assert info["present_reads"] == 1
    # 30 closes on one day do not qualify
    one_day = [(1000 + i, 2, 0.01, "d0") for i in range(30)]
    reads2 = [{"read_at": 2000, "address": "pool", "pnl": 0.01, "day": "2026-10-02"}]
    mark_presence(reads2, one_day, {"pool": [(50, 5000, 2)]})
    assert reads2[0]["present"] is False
    # negative pnl does not qualify
    neg = [(1000 + i, 3, -0.01, f"d{i % 5}") for i in range(30)]
    reads3 = [{"read_at": 2000, "address": "pool", "pnl": 0.01, "day": "2026-10-02"}]
    mark_presence(reads3, neg, {"pool": [(50, 5000, 3)]})
    assert reads3[0]["present"] is False
    assert bucket(1.0, 20) == ["h1", "h1_narrow"]
    assert bucket(30, 10) == ["past_24h"]
    print("self-test ok")


def main() -> None:
    if "--test" in sys.argv:
        _self_test()
        return
    _self_test()
    for path in (OLD, NEW):
        if not os.path.exists(path):
            raise SystemExit(f"missing {path}")
    reads = load_lp_reads()
    candles = load_candles({r["address"] for r in reads})
    scored = []
    for r in reads:
        path = candles.get(r["address"])
        if not path:
            continue
        sim = simulate(path, r["p0"], r["tvl"], r["fee_pct"], 3600, r["read_at"], "hold", "bid_ask")
        if sim is None:
            continue
        scored.append({**r, "pnl": sim["pnl"]})
    scored.sort(key=lambda r: r["read_at"])
    if reads and not scored:
        raise SystemExit(f"no 1h path on {len(reads)} reads; SOL-quoted candles are required")
    first_read = min((r["read_at"] for r in scored), default=CUTOFF)
    loaded = load_all([OLD, NEW], first_read)
    gate = mark_presence(scored, loaded["closes"], loaded["intervals"])
    del loaded["closes"]
    del loaded["intervals"]
    read_days = sorted({r["day"] for r in scored})
    gate_blocks = []
    for title, days in windows(read_days):
        sub = [r for r in scored if r["day"] in set(days)]
        gate_blocks.append((title, [gate_book(sub, "all"), gate_book(sub, "present")]))
    arms = build_arms(loaded["returns"])
    # pool address keys are still inside arms; the written rows keep only numbers
    open_days = sorted({d for arm in arms.values() for d in arm})
    arm_blocks = []
    for title, days in windows(open_days):
        arm_blocks.append((title, [arm_book(name, arms[name], days) for name in ARMS if name in arms]))
    tail = describe_tail(loaded["straddles"])
    cap = forward_overlap(FORWARD, NEW)
    meta = {
        "new_rows": loaded["new_rows"],
        "owners": loaded["owners"],
        "rows": loaded["rows"],
        "dup": loaded["dup"],
        "last_close": datetime.fromtimestamp(loaded["last_close"], timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        "after_kept": len(loaded["returns"]),
        "straddle": len(loaded["straddles"]),
        "reads": len(reads),
        "scored_reads": len(scored),
        "days": len(read_days),
        "first_day": read_days[0] if read_days else None,
        "last_day": read_days[-1] if read_days else None,
    }
    # a presence clear on both windows would be the only proposal
    by_name: dict[str, list[bool]] = defaultdict(list)
    for _title, rows in gate_blocks:
        for s in rows:
            if s["name"].startswith("1h Bid-Ask, consistent"):
                by_name[s["name"]].append(bool(s["passes"]))
    proposed = [name for name, flags in by_name.items() if flags and all(flags)]
    text = render(meta, gate, gate_blocks, arm_blocks, tail, cap)
    if proposed:
        text = text.replace("Proposed: none. Sit in SOL.", "Proposed: " + ", ".join(proposed) + ".")
    os.makedirs("docs", exist_ok=True)
    payload = {
        "meta": meta,
        "gate": gate,
        "gate_blocks": [{**s, "window": title} for title, rows in gate_blocks for s in rows],
        "arm_blocks": [{**s, "window": title} for title, rows in arm_blocks for s in rows],
        "tail": {k: v for k, v in tail.items()},
        "capture": cap,
        "proposed": proposed,
    }
    raw = json.dumps(payload, indent=1, default=lambda x: None).replace("NaN", "null")
    json.loads(raw)
    blob = text + raw
    if re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,}", blob):
        raise SystemExit("refusing to write identifiers")
    open("docs/after-cutoff.md", "w").write(text)
    open("docs/after-cutoff.json", "w").write(raw)
    print(text)


if __name__ == "__main__":
    main()
