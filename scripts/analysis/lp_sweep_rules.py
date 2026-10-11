#!/usr/bin/env python3
"""Regime gate, the loopholetape pool rule, a dump-then-tight stables trigger,
mcap buckets, take-profit / stop exits, and PnL by hold length.

Reads a COPY of data/quant (default /tmp/quant-copy). Candle cache is
/tmp/lp-candles, shared with lp_variants.py. No keys, no orders, no wallet
printing. Thresholds below were written before the run.

Loopholetape's published rule, applied to a read (not fitted here):
  pool age in [24h, 240h], 24h fee/TVL >= 10%, 6h return >= -10%.

Stables v2, separate from the older drawdown+range<=35% rule:
  drawdown_4d >= 0.50 or mcap/ATH <= 0.50, AND 2h range <= 0.15,
  AND 6h range <= 0.25, AND 1h buys and sells both positive with
  min/max >= 0.30.

Regime gate, walk-forward, completed outcomes only:
  trailing pool-weighted SOL-below over the prior 48h, and only reads whose
  6h window has already finished. Open when that mean is > 0 and at least
  5 pools are in the trail. A second gate uses the 1h sim over the prior 24h
  with the same 5-pool minimum.

Exits are Bid-Ask SOL-below, widths 50% and 90%. Take-profit: the first 5m
candle whose high trades above the top of the range (p0). Fill at that
candle's close. Stop: same 0.75 rule as lp_variants.py, and it wins if the
same candle also trades above the range. Reopen starts a new range at the
take-profit close and compounds the wealth. Hold lengths: 0.5h, 1h, 2h, 6h, 24h.
"""
from __future__ import annotations

import os
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lp_variants as V


def day_of(ts: float) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%d")


def enrich(data: Path, rows: list[dict]):
    dossiers = {}
    for f in sorted(p.name for p in data.iterdir() if V.FILE_RE.match(p.name)):
        arr = __import__("json").loads((data / f).read_text())
        if not isinstance(arr, list):
            continue
        for r in arr:
            if isinstance(r, dict) and r.get("kind") == "lp" and (r.get("dossier") or {}).get("address"):
                dossiers[f"{f}:{r['dossier']['address']}"] = r["dossier"]
    for r in rows:
        d = dossiers.get(r["key"]) or {}
        r["day"] = day_of(r["read_at"])
        r["pool_age_h"] = V.num(d.get("pool_age_h")) if d.get("pool_age_h") is not None else None
        vol = (d.get("volume_usd") or {}).get("1h") if isinstance(d.get("volume_usd"), dict) else None
        r["vol_1h"] = None if vol is None else V.num(vol)
        r["turn_1h"] = (r["vol_1h"] / r["tvl"]) if r["vol_1h"] is not None and r["tvl"] else None
        ret = (r["features"] or {}).get("ret_6h")
        r["ret_6h"] = None if ret is None else V.num(ret)


def segment(path, p0, tvl, fee_pct, below, stop, take_profit):
    fee = fee_pct / 100.0
    lo, hi, bins = V.make_bins(p0, below, "bid_ask")
    fees = 0.0
    for i, k in enumerate(path):
        if k["h"] >= lo and k["l"] <= hi:
            span = max(k["h"] - k["l"], 1e-18)
            inside = max(0.0, min(k["h"], hi) - max(k["l"], lo))
            frac = 1.0 if k["h"] == k["l"] else inside / span
            fees += (fee * k["v"] * frac) / max(tvl, 1.0)
        if stop is not None and V.value_at(bins, k["l"]) < stop:
            mark = V.value_at(bins, k["c"])
            pos = mark if mark < stop else stop
            return pos + fees - 1, i + 1, "stop", k["c"]
        if take_profit and k["h"] > hi:
            return V.value_at(bins, k["c"]) + fees - 1, i + 1, "tp", k["c"]
    pos = V.value_at(bins, path[-1]["c"])
    return pos + fees - 1, len(path), "hold", path[-1]["c"]


def run_exit(path, p0, tvl, fee_pct, below, stop, take_profit, reopen):
    wealth = 1.0
    i = 0
    anchor = p0
    segs = 0
    first = "hold"
    while i < len(path) and segs < 48:
        pnl, n, reason, px = segment(path[i:], anchor, tvl, fee_pct, below, stop, take_profit)
        if n <= 0:
            break
        wealth *= 1 + pnl
        if segs == 0:
            first = reason
        segs += 1
        i += n
        if reason != "tp" or not reopen:
            break
        anchor = px if px and px > 0 else anchor
    return wealth - 1, segs, first


def attach(rows, candles):
    horizons = (0.5, 1, 2, 6, 24)
    modes = (
        ("hold", None, False, False),
        ("tp", None, True, False),
        ("tpre", None, True, True),
        ("stop", 0.75, False, False),
        ("stop_tp", 0.75, True, False),
    )
    for r in rows:
        r["x"] = {}
        if not r["p0"]:
            continue
        for h in horizons:
            path = V.path_for(candles, r, h)
            if len(path) < 6:
                continue
            for below in (0.50, 0.90):
                for name, stop, tp, reopen in modes:
                    # stop and take-profit are not meaningful as a 0.5h study of
                    # "hold length"; still compute them so the day table can ask.
                    pnl, segs, reason = run_exit(path, r["p0"], r["tvl"], r["fee_pct"], below, stop, tp, reopen)
                    r["x"].setdefault(h, {}).setdefault(below, {})[name] = {"pnl": pnl, "segs": segs, "why": reason}
        pre = [k for k in (candles.get(r["address"]) or []) if k["t"] + 300 <= r["read_at"]]
        last2 = pre[-24:]
        if len(last2) >= 18 and min(k["l"] for k in last2) > 0:
            r["range_2h"] = max(k["h"] for k in last2) / min(k["l"] for k in last2) - 1
        else:
            r["range_2h"] = None


def line(label, rows, fn, ci=False):
    part = [r for r in rows if fn(r) is not None]
    if not part:
        print(f"  {label}: no rows")
        return
    m = V.wmean(part, fn)
    extra = ""
    if ci and V.pools_of(part) >= 8:
        lo, hi = V.pool_ci(part, fn)
        extra = V.ci_s(lo, hi)
    print(f"  {label}: reads {len(part):3} pools {V.pools_of(part):3}  {V.pct(m)}{extra}")


def by_day(title, rows, fn):
    print(f"  -- {title}")
    days = sorted({r["day"] for r in rows})
    for d in days:
        part = [r for r in rows if r["day"] == d and fn(r) is not None]
        if not part:
            print(f"    {d}  n 0")
            continue
        print(f"    {d}  reads {len(part):3} pools {V.pools_of(part):3}  {V.pct(V.wmean(part, fn))}")


def pnl_of(r, h, below, mode):
    cell = r.get("x", {}).get(h, {}).get(below, {}).get(mode)
    return None if cell is None else cell["pnl"]


def loophole(r) -> bool:
    age = r.get("pool_age_h")
    fee = V.fee24(r)
    ret = r.get("ret_6h")
    return age is not None and 24 <= age <= 240 and fee is not None and fee >= 10 and ret is not None and ret >= -0.10


def stables_v2(r) -> bool:
    dumped = (V.dd4(r) is not None and V.dd4(r) >= 0.50) or (V.mva(r) is not None and V.mva(r) <= 0.50)
    tight2 = r.get("range_2h") is not None and r["range_2h"] <= 0.15
    tight6 = V.rng6(r) is not None and V.rng6(r) <= 0.25
    return bool(dumped and tight2 and tight6 and r.get("flow") is True)


def mcap_name(r):
    m = r.get("mcap")
    if not m:
        return None
    if m < 1_000_000:
        return "<$1M"
    if m < 5_000_000:
        return "$1-5M"
    return ">=$5M"


def apply_gates(rows):
    ordered = sorted(rows, key=lambda r: r["read_at"])
    for i, r in enumerate(ordered):
        prior = [
            p for p in ordered[:i]
            if p["read_at"] + 6 * 3600 <= r["read_at"] and r["read_at"] - p["read_at"] <= 48 * 3600
        ]
        if V.pools_of(prior) >= 5:
            r["trail6"] = V.wmean(prior, lambda p: V.stored_pnl(p, 6))
            r["gate6"] = r["trail6"] > 0
        else:
            r["trail6"] = None
            r["gate6"] = None
        prior1 = []
        for p in ordered[:i]:
            if p["read_at"] + 3600 > r["read_at"] or r["read_at"] - p["read_at"] > 24 * 3600:
                continue
            if pnl_of(p, 1, 0.50, "hold") is None:
                continue
            prior1.append(p)
        if V.pools_of(prior1) >= 5:
            r["trail1"] = V.wmean(prior1, lambda p: pnl_of(p, 1, 0.50, "hold"))
            r["gate1"] = r["trail1"] > 0
        else:
            r["trail1"] = None
            r["gate1"] = None


def book(rows, fire, fn):
    """Mean of fn when fire is true, else 0. fire None rows are dropped."""
    known = [r for r in rows if fire(r) is not None and fn(r) is not None]
    if not known:
        return None, 0, 0
    def val(r):
        return fn(r) if fire(r) else 0.0
    return V.wmean(known, val), len(known), V.pools_of(known)


def main():
    data = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/quant-copy")
    assert data.is_dir() and ("quant-copy" in str(data) or os.environ.get("ALLOW_ORIGINAL") == "1")
    rows = V.load_lp(data)
    enrich(data, rows)
    V.section("by day, stored -50% Bid-Ask SOL-below (the regime inside this snapshot)")
    by_day("stored 6h", rows, lambda r: V.stored_pnl(r, 6))
    by_day("stored 24h", rows, lambda r: V.stored_pnl(r, 24))
    print(f"  all reads {len(rows)} pools {V.pools_of(rows)} days {len({r['day'] for r in rows})}")

    V.section("candles, then hold length and exits")
    candles, live, elapsed, chunks = V.load_candles(rows)
    attach(rows, candles)
    both = [r for r in rows if pnl_of(r, 6, 0.50, "hold") is not None]
    err = sorted(abs(pnl - V.stored_pnl(r, 6)) for r in both if (pnl := pnl_of(r, 6, 0.50, "hold")) is not None)
    print(f"  chunks {chunks} live {live} {elapsed:.0f}s  6h hold vs stored median |err| {err[len(err)//2] if err else None} n {len(err)}")

    V.section("PnL by hold length, Bid-Ask, no exit")
    for below, tag in ((0.50, "-50%"), (0.90, "-90%")):
        print(f"  width {tag}")
        for h in (0.5, 1, 2, 6, 24):
            line(f"    {h:g}h", rows, lambda r, h=h, below=below: pnl_of(r, h, below, "hold"), ci=True)
    by_day("hold -50% at 1h", rows, lambda r: pnl_of(r, 1, 0.50, "hold"))
    by_day("hold -50% at 6h", rows, lambda r: pnl_of(r, 6, 0.50, "hold"))
    by_day("hold -90% at 1h", rows, lambda r: pnl_of(r, 1, 0.90, "hold"))
    by_day("hold -90% at 6h", rows, lambda r: pnl_of(r, 6, 0.90, "hold"))

    V.section("take-profit above the range, and the 75% stop")
    for below, tag in ((0.50, "-50%"), (0.90, "-90%")):
        print(f"  width {tag}")
        for h in (1, 6, 24):
            for mode in ("hold", "tp", "tpre", "stop", "stop_tp"):
                part = [r for r in rows if pnl_of(r, h, below, mode) is not None]
                if not part:
                    continue
                fn = lambda r, h=h, below=below, mode=mode: pnl_of(r, h, below, mode)
                segs = V.wmean(part, lambda r, h=h, below=below, mode=mode: r["x"][h][below][mode]["segs"])
                why = lambda reason, h=h, below=below, mode=mode: V.wmean(
                    part, lambda r, reason=reason: 1.0 if r["x"][h][below][mode]["why"] == reason else 0.0
                )
                lo, hi = V.pool_ci(part, fn) if V.pools_of(part) >= 8 else (None, None)
                print(f"    {h:g}h {mode:8} {V.pct(V.wmean(part, fn))}{V.ci_s(lo, hi)}"
                      f"  segs {segs:.2f}  first-stop {why('stop'):.0%} first-tp {why('tp'):.0%} held {why('hold'):.0%}")
    by_day("tp no reopen, -50%, 6h", rows, lambda r: pnl_of(r, 6, 0.50, "tp"))
    by_day("tp reopen, -50%, 6h", rows, lambda r: pnl_of(r, 6, 0.50, "tpre"))
    by_day("tp reopen, -90%, 6h", rows, lambda r: pnl_of(r, 6, 0.90, "tpre"))
    by_day("stop 75%, -50%, 6h", rows, lambda r: pnl_of(r, 6, 0.50, "stop"))
    by_day("stop or tp, -50%, 6h", rows, lambda r: pnl_of(r, 6, 0.50, "stop_tp"))

    V.section("regime gate (trail must be finished before the read)")
    apply_gates(rows)
    known = [r for r in rows if r.get("gate6") is not None]
    print(f"  6h trail, prior 48h, >=5 pools: defined on {len(known)}/{len(rows)} reads, {V.pools_of(known)} pools")
    if known:
        opened = [r for r in known if r["gate6"]]
        closed = [r for r in known if not r["gate6"]]
        print(f"    open {len(opened)} reads / {V.pools_of(opened)} pools   closed {len(closed)} / {V.pools_of(closed)}")
        line("    when open, stored 6h", opened, lambda r: V.stored_pnl(r, 6), ci=True)
        line("    when closed, stored 6h", closed, lambda r: V.stored_pnl(r, 6), ci=True)
        b, n, p = book(known, lambda r: r["gate6"], lambda r: V.stored_pnl(r, 6))
        print(f"    book (closed = 0) stored 6h {V.pct(b)} on {n} reads / {p} pools")
        line("    when open, stored 24h", opened, lambda r: V.stored_pnl(r, 24), ci=True)
        line("    always SOL on the defined reads, 6h", known, lambda r: V.stored_pnl(r, 6), ci=True)
    print("  by day, the trail at each read (mean of reads that day) and that day's own 6h")
    for d in sorted({r["day"] for r in rows}):
        part = [r for r in rows if r["day"] == d]
        trailed = [r for r in part if r.get("trail6") is not None]
        own = V.wmean(part, lambda r: V.stored_pnl(r, 6))
        if not trailed:
            print(f"    {d}  no trail yet  own 6h {V.pct(own)}  reads {len(part)} pools {V.pools_of(part)}")
            continue
        share = sum(1 for r in trailed if r["gate6"]) / len(trailed)
        print(f"    {d}  trail {V.pct(V.wmean(trailed, lambda r: r['trail6']))}  open {share:.0%}"
              f"  own 6h {V.pct(own)}  reads {len(part)} pools {V.pools_of(part)}")
    known1 = [r for r in rows if r.get("gate1") is not None]
    print(f"  1h-sim trail, prior 24h, >=5 pools: defined on {len(known1)}/{len(rows)}")
    if known1:
        opened = [r for r in known1 if r["gate1"]]
        closed = [r for r in known1 if not r["gate1"]]
        line("    when open, 1h hold -50%", opened, lambda r: pnl_of(r, 1, 0.50, "hold"), ci=True)
        line("    when closed, 1h hold -50%", closed, lambda r: pnl_of(r, 1, 0.50, "hold"), ci=True)
        b, n, p = book(known1, lambda r: r["gate1"], lambda r: pnl_of(r, 1, 0.50, "hold"))
        print(f"    book (closed = 0) 1h {V.pct(b)} on {n} reads / {p} pools")
        line("    always 1h hold on the defined reads", known1, lambda r: pnl_of(r, 1, 0.50, "hold"), ci=True)

    V.section("loopholetape rule on our reads (pool 1-10d, fee/TVL 24h >= 10%, 6h return >= -10%)")
    fired = [r for r in rows if loophole(r)]
    contrast = [r for r in rows if r.get("pool_age_h") is not None and r["pool_age_h"] < 24]
    print(f"  fires {len(fired)}/{len(rows)} reads, {V.pools_of(fired)} pools  |  pool age < 1d: {len(contrast)} reads, {V.pools_of(contrast)} pools")
    for h, fn in ((6, lambda r: V.stored_pnl(r, 6)), (24, lambda r: V.stored_pnl(r, 24)), (1, lambda r: pnl_of(r, 1, 0.50, "hold"))):
        line(f"  rule at {h}h", fired, fn, ci=True)
        line(f"  pool<1d at {h}h", contrast, fn, ci=True)
        line(f"  all at {h}h", rows, fn, ci=False)
    by_day("rule, stored 6h", fired, lambda r: V.stored_pnl(r, 6))
    by_day("rule, 1h hold -50%", fired, lambda r: pnl_of(r, 1, 0.50, "hold"))
    train, test = V.pool_split(rows)
    line("  rule on LATER pools, stored 6h", [r for r in test if loophole(r)], lambda r: V.stored_pnl(r, 6), ci=True)
    line("  rule on LATER pools, stored 24h", [r for r in test if loophole(r)], lambda r: V.stored_pnl(r, 24), ci=True)
    line("  rule on LATER pools, 1h hold", [r for r in test if loophole(r)], lambda r: pnl_of(r, 1, 0.50, "hold"), ci=True)

    V.section("their descriptive buckets, on our sim (not a rule)")
    fee_cuts = (
        ("fee24 < 1", lambda r: V.fee24(r) is not None and V.fee24(r) < 1),
        ("fee24 1-3", lambda r: V.fee24(r) is not None and 1 <= V.fee24(r) < 3),
        ("fee24 3-10", lambda r: V.fee24(r) is not None and 3 <= V.fee24(r) < 10),
        ("fee24 10-30", lambda r: V.fee24(r) is not None and 10 <= V.fee24(r) < 30),
        ("fee24 30-100", lambda r: V.fee24(r) is not None and 30 <= V.fee24(r) < 100),
        ("fee24 > 100", lambda r: V.fee24(r) is not None and V.fee24(r) >= 100),
    )
    ret_cuts = (
        ("6h down > 50%", lambda r: r.get("ret_6h") is not None and r["ret_6h"] <= -0.50),
        ("6h down 10-50%", lambda r: r.get("ret_6h") is not None and -0.50 < r["ret_6h"] <= -0.10),
        ("6h within 10%", lambda r: r.get("ret_6h") is not None and -0.10 < r["ret_6h"] < 0.10),
        ("6h up 10-100%", lambda r: r.get("ret_6h") is not None and 0.10 <= r["ret_6h"] < 1),
        ("6h up > 100%", lambda r: r.get("ret_6h") is not None and r["ret_6h"] >= 1),
    )
    turn_cuts = (
        ("turn1h < 0.05", lambda r: r.get("turn_1h") is not None and r["turn_1h"] < 0.05),
        ("turn1h 0.05-0.2", lambda r: r.get("turn_1h") is not None and 0.05 <= r["turn_1h"] < 0.2),
        ("turn1h 0.2-1", lambda r: r.get("turn_1h") is not None and 0.2 <= r["turn_1h"] < 1),
        ("turn1h 1-3", lambda r: r.get("turn_1h") is not None and 1 <= r["turn_1h"] < 3),
        ("turn1h > 3", lambda r: r.get("turn_1h") is not None and r["turn_1h"] >= 3),
    )
    age_cuts = (
        ("pool < 6h", lambda r: r.get("pool_age_h") is not None and r["pool_age_h"] < 6),
        ("pool 6h-1d", lambda r: r.get("pool_age_h") is not None and 6 <= r["pool_age_h"] < 24),
        ("pool 1-3d", lambda r: r.get("pool_age_h") is not None and 24 <= r["pool_age_h"] < 72),
        ("pool 3-10d", lambda r: r.get("pool_age_h") is not None and 72 <= r["pool_age_h"] < 240),
        ("pool 10-30d", lambda r: r.get("pool_age_h") is not None and 240 <= r["pool_age_h"] < 720),
        ("pool > 30d", lambda r: r.get("pool_age_h") is not None and r["pool_age_h"] >= 720),
    )
    for title, cuts in (("fee/TVL 24h", fee_cuts), ("prior 6h return", ret_cuts), ("1h volume/TVL", turn_cuts), ("pool age", age_cuts)):
        print(f"  {title}  (1h hold -50% | stored 6h | stored 24h)")
        for name, fn in cuts:
            part = [r for r in rows if fn(r)]
            a = V.wmean(part, lambda r: pnl_of(r, 1, 0.50, "hold")) if part else None
            b = V.wmean(part, lambda r: V.stored_pnl(r, 6)) if part else None
            c = V.wmean(part, lambda r: V.stored_pnl(r, 24)) if part else None
            print(f"    {name:16} pools {V.pools_of(part):3} reads {len(part):3}  {V.pct(a):>8} {V.pct(b):>8} {V.pct(c):>8}")

    V.section("mcap buckets, including $1M+")
    for name in ("<$1M", "$1-5M", ">=$5M"):
        part = [r for r in rows if mcap_name(r) == name]
        line(f"{name} stored 6h", part, lambda r: V.stored_pnl(r, 6), ci=True)
        line(f"{name} stored 24h", part, lambda r: V.stored_pnl(r, 24), ci=True)
        line(f"{name} 1h hold -50%", part, lambda r: pnl_of(r, 1, 0.50, "hold"), ci=True)
        line(f"{name} 1h hold -90%", part, lambda r: pnl_of(r, 1, 0.90, "hold"), ci=True)
        by_day(f"{name} stored 6h", part, lambda r: V.stored_pnl(r, 6))
    # practitioner combo, pre-specified: pool >= 1d, mcap in [$1M, $5M), wide bid-ask
    combo = [r for r in rows if (r.get("pool_age_h") or 0) >= 24 and mcap_name(r) == "$1-5M"]
    print(f"  pool >= 1d and mcap $1-5M: {len(combo)} reads, {V.pools_of(combo)} pools")
    for below, tag in ((0.50, "-50%"), (0.90, "-90%")):
        for h in (1, 6):
            line(f"    {tag} hold {h}h", combo, lambda r, h=h, below=below: pnl_of(r, h, below, "hold"), ci=True)
            line(f"    {tag} tp-reopen {h}h", combo, lambda r, h=h, below=below: pnl_of(r, h, below, "tpre"), ci=True)

    V.section("stables v2: down >= 50% then 2h range <= 15% and 6h range <= 25%, two-way")
    dumped = [r for r in rows if (V.dd4(r) is not None and V.dd4(r) >= 0.50) or (V.mva(r) is not None and V.mva(r) <= 0.50)]
    tight = [r for r in dumped if r.get("range_2h") is not None and r["range_2h"] <= 0.15 and V.rng6(r) is not None and V.rng6(r) <= 0.25]
    flow = [r for r in tight if r.get("flow") is True]
    print(f"  clauses: dumped {len(dumped)}/{V.pools_of(dumped)}  +tight {len(tight)}/{V.pools_of(tight)}  +two-way {len(flow)}/{V.pools_of(flow)}")
    line("  fires, stored 6h", flow, lambda r: V.stored_pnl(r, 6), ci=True)
    line("  fires, stored 24h", flow, lambda r: V.stored_pnl(r, 24), ci=True)
    line("  fires, 1h hold -50%", flow, lambda r: pnl_of(r, 1, 0.50, "hold"), ci=True)
    by_day("stables v2 stored 6h", flow, lambda r: V.stored_pnl(r, 6))
    # also the single loopholetape cell "prior 6h down > 50%", which is not this trigger
    deep6 = [r for r in rows if r.get("ret_6h") is not None and r["ret_6h"] <= -0.50]
    line("  separate cell, prior 6h down > 50%, stored 6h", deep6, lambda r: V.stored_pnl(r, 6), ci=True)
    line("  separate cell, prior 6h down > 50%, 1h hold", deep6, lambda r: pnl_of(r, 1, 0.50, "hold"), ci=True)
    print("done")


if __name__ == "__main__":
    main()
