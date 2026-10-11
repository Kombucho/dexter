#!/usr/bin/env python3
"""Practitioner LP filters, range/shape/exit variants, and the holder claims.

Reads a COPY of data/quant (default /tmp/quant-copy). Refuses any other path
unless ALLOW_ORIGINAL=1. Candle cache is /tmp/lp-candles, not the repo.
Public Meteora data API only. No keys, no orders, no Helius, no wallet printing.

Thresholds below were written before the run. Do not retune them to the printout.

Filters (scored on stored SOL-below, which is -50% Bid-Ask, hold to horizon):
  fee/TVL 24h < 20 and < 35 (percent, as stored on the dossier)
  mcap >= $5M
  mcap >= $5M and fee/TVL 24h < 20
  stables: (drawdown_4d >= 0.40 or mcap/ATH <= 0.50) and range_6h <= 0.35
           and coin age >= 24h and 1h buys and sells both > 0 with
           min/max >= 0.30
  Scored on pools whose first read is in the later 40% (pool split).
  A rule's book is SOL-below when it fires and nothing otherwise.
  The conditional line is the mean on the fires only.

Shapes, on freshly fetched 5m candles, same p0 / TVL / base fee as the stored sim:
  Bid-Ask (weight grows away from p0, matching lpsim.ts bins()) and Spot (uniform).
  Widths 50%, 75%, 90% below p0. 40 bins. Hold to 6h and 24h.

Exits, only on the current setup (-50% Bid-Ask), versus hold-to-horizon:
  Stop: first 5m candle whose low marks the position below 0.75. Fees include
  that candle. Fill at 0.75, or at the close if the close is already worse.
  Volume dying: after the first 12 candles, exit at the close of the first
  candle whose trailing 12-candle volume is under 25% of the first 12.
  Bundler-selling and net-buy exits are not in the candles. They are not tested.

bin_step is not an input to the sim (40 geometric bins are not the pool's step).
bin_step == 100 is a slice of the stored result, not a new strategy.
"""
from __future__ import annotations

import json
import math
import os
import random
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

API = "https://dlmm.datapi.meteora.ag"
FILE_RE = re.compile(r"^\d{4}-\d\d-\d\dT\d{4}\.json$")
BINS = 40
CACHE = Path("/tmp/lp-candles")
DROP = 0.30
MAX_MCAP_TO_LIQ = 120


def num(v) -> float:
    if v is None or v == "":
        return 0.0
    try:
        x = float(v)
    except (TypeError, ValueError):
        return 0.0
    return x if math.isfinite(x) else 0.0


def section(title: str):
    print(f"\n======== {title}", flush=True)


def pool_w(rows):
    per = Counter(r["address"] for r in rows)
    return [1 / per[r["address"]] for r in rows]


def wmean(rows, fn):
    if not rows:
        return None
    ws = pool_w(rows)
    W = sum(ws)
    return sum(w * fn(r) for r, w in zip(rows, ws)) / W if W else None


def pool_ci(rows, fn, n=800, seed=7):
    pools = sorted({r["address"] for r in rows})
    if len(pools) < 2:
        return None, None
    by = defaultdict(list)
    for r in rows:
        by[r["address"]].append(r)
    rng = random.Random(seed)
    ms = []
    for _ in range(n):
        pick = [pools[rng.randrange(len(pools))] for _ in pools]
        sample = [r for p in pick for r in by[p]]
        ms.append(wmean(sample, fn))
    ms.sort()
    return ms[int(0.05 * len(ms))], ms[int(0.95 * len(ms))]


def pct(x):
    if x is None:
        return "n/a"
    return f"{x * 100:+.1f}%"


def ci_s(lo, hi):
    if lo is None:
        return ""
    return f" [{pct(lo)}, {pct(hi)}]"


def pools_of(rows):
    return len({r["address"] for r in rows})


def make_bins(p0: float, below: float, shape: str):
    lo = p0 * (1 - below)
    hi = p0
    raw = []
    for i in range(BINS):
        b = lo * (hi / lo) ** ((i + 0.5) / BINS)
        w = (BINS - i) if shape == "bid_ask" else 1.0
        raw.append((b, w))
    tw = sum(w for _, w in raw)
    return lo, hi, [(b, w / tw) for b, w in raw]


def value_at(bins, p: float) -> float:
    return sum((w / b) * p if p < b else w for b, w in bins)


def simulate(path, p0, tvl, fee_pct, below, shape, stop=None, vol_die=False):
    """Return pnl, position change, fees, and whether an exit fired."""
    fee = fee_pct / 100.0
    lo, hi, bins = make_bins(p0, below, shape)
    fees = 0.0
    first_v = sum(k["v"] for k in path[:12])
    exited = False
    pos = None
    for i, k in enumerate(path):
        if k["h"] >= lo and k["l"] <= hi:
            span = max(k["h"] - k["l"], 1e-18)
            inside = max(0.0, min(k["h"], hi) - max(k["l"], lo))
            frac = 1.0 if k["h"] == k["l"] else inside / span
            fees += (fee * k["v"] * frac) / max(tvl, 1.0)
        if stop is not None and value_at(bins, k["l"]) < stop:
            mark = value_at(bins, k["c"])
            pos = mark if mark < stop else stop
            exited = True
            break
        if vol_die and i >= 12 and first_v > 0:
            trail = sum(path[j]["v"] for j in range(i - 11, i + 1))
            if trail < 0.25 * first_v:
                pos = value_at(bins, k["c"])
                exited = True
                break
    if pos is None:
        pos = value_at(bins, path[-1]["c"])
    return pos + fees - 1, pos - 1, fees, exited


def load_lp(data: Path):
    outcomes = json.loads((data / "lp-outcomes.json").read_text())
    dossiers = {}
    for f in sorted(p.name for p in data.iterdir() if FILE_RE.match(p.name)):
        arr = json.loads((data / f).read_text())
        if not isinstance(arr, list):
            continue
        for r in arr:
            if not isinstance(r, dict) or r.get("kind") != "lp":
                continue
            d = r.get("dossier") or {}
            if d.get("address"):
                dossiers[f"{f}:{d['address']}"] = d
    rows = []
    for key, v in outcomes.items():
        if v.get("status") != "ok" or not v.get("h6") or not v.get("h24"):
            continue
        d = dossiers.get(key)
        feat = v.get("features") or {}
        age = feat.get("age_h")
        if age is None and d and d.get("age_days") is not None:
            age = num(d.get("age_days")) * 24
        m1 = ((d or {}).get("money_all_trades") or {}).get("1h") or {}
        buys, sells = m1.get("buys"), m1.get("sells")
        flow = None
        if buys is not None and sells is not None:
            b, s = num(buys), num(sells)
            flow = b > 0 and s > 0 and (min(b, s) / max(b, s) >= 0.30)
        rows.append({
            "key": key,
            "address": v["address"],
            "read_at": num(v.get("read_at")),
            "p0": num(v.get("p0")),
            "tvl": num(feat.get("tvl")),
            "fee_pct": num(feat.get("base_fee")),
            "features": feat,
            "age_h": None if age is None else num(age),
            "mcap": num(d.get("mcap_usd")) if d else None,
            "bin_step": d.get("bin_step") if d else None,
            "flow": flow,
            "h6": v["h6"],
            "h24": v["h24"],
        })
    return rows


def fee24(r):
    v = (r["features"] or {}).get("fee_tvl_24h")
    return None if v is None else num(v)


def rng6(r):
    v = (r["features"] or {}).get("range_6h")
    return None if v is None else num(v)


def dd4(r):
    v = (r["features"] or {}).get("drawdown_4d")
    return None if v is None else num(v)


def mva(r):
    v = (r["features"] or {}).get("mcap_vs_ath")
    return None if v is None else num(v)


def stables(r) -> bool:
    deep = (dd4(r) is not None and dd4(r) >= 0.40) or (mva(r) is not None and mva(r) <= 0.50)
    tight = rng6(r) is not None and rng6(r) <= 0.35
    old = r["age_h"] is not None and r["age_h"] >= 24
    return bool(deep and tight and old and r["flow"] is True)


def stored_pnl(r, h, strat="sol_below"):
    if strat == "hold":
        return num(r[f"h{h}"]["hold"])
    return num(r[f"h{h}"][strat]["pnl"])


def report_book(name, rows, fire):
    """Book = SOL-below when fire(r), else 0. Also the conditional mean on fires."""
    if not rows:
        print(f"  {name}: no rows")
        return
    fired = [r for r in rows if fire(r)]

    def book(r, h):
        return stored_pnl(r, h) if fire(r) else 0.0

    npools = pools_of(fired)
    lo, hi = pool_ci(fired, lambda r: stored_pnl(r, 6)) if npools >= 8 else (None, None)
    c6 = wmean(fired, lambda r: stored_pnl(r, 6))
    c24 = wmean(fired, lambda r: stored_pnl(r, 24))
    b6 = wmean(rows, lambda r: book(r, 6))
    b24 = wmean(rows, lambda r: book(r, 24))
    print(f"  {name}")
    print(f"    fires {len(fired)}/{len(rows)} reads, {npools} pools")
    print(f"    if you take only those: 6h {pct(c6)}{ci_s(lo, hi)}  24h {pct(c24)}")
    print(f"    book (skip = 0) on these {len(rows)} reads: 6h {pct(b6)}  24h {pct(b24)}")


def clause_counts(rows):
    deep = [r for r in rows if (dd4(r) is not None and dd4(r) >= 0.40) or (mva(r) is not None and mva(r) <= 0.50)]
    tight = [r for r in deep if rng6(r) is not None and rng6(r) <= 0.35]
    old = [r for r in tight if r["age_h"] is not None and r["age_h"] >= 24]
    flow = [r for r in old if r["flow"] is True]
    print(f"  stables clauses, cumulative: deep {len(deep)} reads/{pools_of(deep)} pools"
          f" -> tight range {len(tight)}/{pools_of(tight)}"
          f" -> age>=24 {len(old)}/{pools_of(old)}"
          f" -> two-way {len(flow)}/{pools_of(flow)}")
    missing_flow = sum(1 for r in rows if r["flow"] is None)
    print(f"  reads with no 1h buy/sell counts: {missing_flow}")


def pool_split(rows):
    first = {}
    for r in rows:
        if r["address"] not in first or r["read_at"] < first[r["address"]]:
            first[r["address"]] = r["read_at"]
    ordered = sorted(first, key=lambda a: first[a])
    cut = int(len(ordered) * 0.6)
    train, test = set(ordered[:cut]), set(ordered[cut:])
    return [r for r in rows if r["address"] in train], [r for r in rows if r["address"] in test]


def http_json(url: str, timeout=25):
    req = urllib.request.Request(url, headers={"User-Agent": "dexter-analysis", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.status, json.loads(resp.read().decode())


class Pace:
    def __init__(self, interval=0.07):
        self.interval = interval
        self.lock = threading.Lock()
        self.next = 0.0

    def wait(self):
        with self.lock:
            now = time.time()
            delay = self.next - now if now < self.next else 0.0
            self.next = (now if delay == 0 else self.next) + self.interval
        if delay:
            time.sleep(delay)


def fetch_chunk(addr: str, start: int, end: int, pace: Pace):
    path = CACHE / addr / f"{start}_{end}.json"
    if path.exists():
        return json.loads(path.read_text()), False
    url = f"{API}/pools/{addr}/ohlcv?timeframe=5m&start_time={start}&end_time={end}"
    last_err = "none"
    for attempt in range(5):
        pace.wait()
        try:
            status, body = http_json(url)
        except urllib.error.HTTPError as e:
            last_err = f"http {e.code}"
            if e.code in (429, 500, 502, 503, 504):
                time.sleep(1.5 * (attempt + 1))
                continue
            if e.code == 404:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("[]")
            return [], False
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
            last_err = type(e).__name__
            time.sleep(1.5 * (attempt + 1))
            continue
        data = body.get("data") if isinstance(body, dict) else None
        if not isinstance(data, list):
            last_err = f"status {status} no data"
            time.sleep(1.0)
            continue
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data))
        return data, True
    print(f"  chunk failed {addr[:6]}… {start} {last_err}", flush=True)
    return [], False


def chunk_bounds(start: int, end: int):
    """Match ohlcv() in meteora.ts: 5m ranges over 6h are fetched in 6h chunks."""
    if end - start <= 6 * 3600:
        return [(start, end)]
    out = []
    a = start
    while a < end:
        out.append((a, min(end, a + 6 * 3600 - 1)))
        a += 6 * 3600
    return out


def load_candles(rows):
    need = defaultdict(lambda: [10**18, 0])
    for r in rows:
        span = need[r["address"]]
        span[0] = min(span[0], int(r["read_at"] - 6 * 3600))
        span[1] = max(span[1], int(r["read_at"] + 24 * 3600))
    jobs = []
    for addr, (a, b) in need.items():
        for s, e in chunk_bounds(a, b):
            jobs.append((addr, s, e))
    print(f"candle chunks {len(jobs)} across {len(need)} pools", flush=True)
    pace = Pace(0.07)
    fetched = 0
    t0 = time.time()
    by = defaultdict(list)
    with ThreadPoolExecutor(max_workers=6) as ex:
        futs = {ex.submit(fetch_chunk, a, s, e, pace): a for a, s, e in jobs}
        done = 0
        for fut in as_completed(futs):
            addr = futs[fut]
            data, live = fut.result()
            if live:
                fetched += 1
            for c in data:
                if not isinstance(c, dict) or c.get("timestamp") is None:
                    continue
                by[addr].append({
                    "t": num(c.get("timestamp")),
                    "h": num(c.get("high")),
                    "l": num(c.get("low")),
                    "c": num(c.get("close")),
                    "v": num(c.get("volume")),
                })
            done += 1
            if done % 200 == 0:
                print(f"  chunks {done}/{len(jobs)} live fetches {fetched} {time.time() - t0:.0f}s", flush=True)
    elapsed = time.time() - t0
    candles = {}
    for addr, cs in by.items():
        seen = {}
        for c in cs:
            seen[c["t"]] = c
        candles[addr] = [seen[t] for t in sorted(seen)]
    print(f"candle fetch done in {elapsed:.0f}s, live HTTP {fetched}, cache hits {len(jobs) - fetched}", flush=True)
    return candles, fetched, elapsed, len(jobs)


def path_for(candles, r, hours):
    t0 = r["read_at"]
    cs = candles.get(r["address"]) or []
    return [k for k in cs if t0 <= k["t"] < t0 + hours * 3600]


def attach_sims(rows, candles):
    specs = []
    for below in (0.50, 0.75, 0.90):
        for shape in ("bid_ask", "spot"):
            specs.append((f"{shape}_{int(below * 100)}", below, shape, None, False))
    specs.append(("stop75", 0.50, "bid_ask", 0.75, False))
    specs.append(("voldie", 0.50, "bid_ask", None, True))
    matched = 0
    usable = 0
    abs_err = []
    for r in rows:
        r["sim"] = {}
        r["nbar"] = {}
        if not r["p0"]:
            continue
        ok = True
        for h in (6, 24):
            path = path_for(candles, r, h)
            r["nbar"][h] = len(path)
            if len(path) < 6:
                ok = False
                continue
            for name, below, shape, stop, vol in specs:
                if h == 6 and name not in r["sim"]:
                    r["sim"][name] = {}
                pnl, pos, fees, exited = simulate(path, r["p0"], r["tvl"], r["fee_pct"], below, shape, stop, vol)
                r["sim"].setdefault(name, {})[h] = {"pnl": pnl, "position": pos, "fees": fees, "exited": exited}
        if ok and 6 in r["sim"].get("bid_ask_50", {}) and 24 in r["sim"].get("bid_ask_50", {}):
            usable += 1
            err = abs(r["sim"]["bid_ask_50"][6]["pnl"] - stored_pnl(r, 6))
            abs_err.append(err)
            if err <= 0.0015:
                matched += 1
    return usable, matched, abs_err


def report_sim(name, rows, h):
    part = [r for r in rows if r.get("sim", {}).get(name, {}).get(h)]
    if not part:
        print(f"  {name} {h}h: no rows")
        return
    fn = lambda r, h=h, name=name: r["sim"][name][h]["pnl"]
    lo, hi = pool_ci(part, fn) if pools_of(part) >= 8 else (None, None)
    pos = wmean(part, lambda r, h=h, name=name: r["sim"][name][h]["position"])
    fees = wmean(part, lambda r, h=h, name=name: r["sim"][name][h]["fees"])
    win = wmean(part, lambda r, h=h, name=name: 1.0 if r["sim"][name][h]["pnl"] > 0 else 0.0)
    exited = wmean(part, lambda r, h=h, name=name: 1.0 if r["sim"][name][h]["exited"] else 0.0)
    mult = f"  breakeven {-pos / fees:.2f}x" if fees else ""
    extra = f"  exit-rate {exited:.0%}" if name in ("stop75", "voldie") else ""
    print(f"  {name:12} {h:2}h  n {len(part):3} pools {pools_of(part):3}  {pct(wmean(part, fn))}{ci_s(lo, hi)}"
          f"  win {win:.0%}  pos {pct(pos)}  fees {pct(fees)}{mult}{extra}")


def verify_api():
    """One wallet from top_lps.json, three endpoints. Prints status and fields, not the address."""
    section("Meteora endpoints (one public top-LP wallet, fields only)")
    wallets = json.loads(Path("src/dexter/lp/top_lps.json").read_text())["wallets"]
    user = wallets[0]
    t = time.time()
    try:
        status, body = http_json(f"{API}/portfolio?user={user}&days_back=30&page=1&page_size=1")
    except Exception as e:
        print(f"  portfolio failed: {type(e).__name__}")
        return
    pools = body.get("pools") or []
    print(f"  GET /portfolio page_size=1 -> {status} in {time.time() - t:.2f}s, pools {len(pools)}")
    if not pools:
        return
    pool = pools[0].get("poolAddress")
    t = time.time()
    status, claims = http_json(f"{API}/wallets/{user}/pools/{pool}/total_claims")
    print(f"  GET /wallets/{{wallet}}/pools/{{pool}}/total_claims -> {status} in {time.time() - t:.2f}s"
          f"  keys {sorted(claims)[:12]}")
    print(f"    fee_claim_count {claims.get('fee_claim_count')} reward_claim_count {claims.get('reward_claim_count')}"
          f"  (lifetime claimed fees for the wallet-pool, not a position window)")
    t = time.time()
    status, pnl = http_json(f"{API}/positions/{pool}/pnl?user={user}&status=closed&page=1&page_size=1")
    pos = (pnl.get("positions") or [None])[0] or {}
    print(f"  GET /positions/{{pool}}/pnl status=closed page_size=1 -> {status} in {time.time() - t:.2f}s"
          f"  hasNext {pnl.get('hasNext')} position keys {sorted(pos)[:8]}")
    addr = pos.get("positionAddress")
    if addr:
        t = time.time()
        status, hist = http_json(f"{API}/positions/{addr}/historical")
        events = hist.get("events") or []
        print(f"  GET /positions/{{addr}}/historical -> {status} in {time.time() - t:.2f}s  events {len(events)}")
    t = time.time()
    status, total = http_json(f"{API}/portfolio/total?user={user}")
    print(f"  GET /portfolio/total -> {status} in {time.time() - t:.2f}s  keys {sorted(total)[:8]}")


def fake_market(mcap, liq, buys, sells):
    if buys >= 500 and sells < buys * 0.05:
        return "farmed"
    if liq > 0 and mcap > MAX_MCAP_TO_LIQ * liq:
        return "mcap/liq"
    return None


def holder_tests(data: Path):
    """top10 < 0.25, insider-still-held fields, and the closest deployer field we store."""
    section("holder and deployer claims (first read per coin, in universe)")
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import improvement_checks as ic

    scores = json.loads((data / "scores.json").read_text())
    outcomes = json.loads((data / "outcomes.json").read_text())
    extra = {}
    for f in sorted(p.name for p in data.iterdir() if FILE_RE.match(p.name)):
        arr = json.loads((data / f).read_text())
        if not isinstance(arr, list):
            continue
        for r in arr:
            if not isinstance(r, dict) or r.get("kind") not in ("spot", "screen"):
                continue
            d = r["dossier"] if r.get("kind") == "spot" else r
            mint = d.get("mint")
            if not mint:
                continue
            key = f"{f}:{mint}"
            slot = extra.setdefault(key, {})
            gm = d.get("gmgn") or {}
            lf = d.get("launch_forensics") or {}
            for src, dst in (
                (gm.get("top10"), "top10"),
                (gm.get("insider"), "insider"),
                (gm.get("dev_team"), "dev_team"),
                (gm.get("dev_sold_out"), "dev_sold"),
                (lf.get("insiders_hold_pct"), "insiders_hold"),
                (lf.get("dev_launches_7d"), "dev_launches"),
                (lf.get("flagged_hold_pct"), "flagged_hold"),
            ):
                if src is not None and dst not in slot:
                    slot[dst] = src
            if "dev_type" not in slot and lf.get("dev") is not None:
                dev = lf.get("dev")
                slot["dev_type"] = type(dev).__name__
                slot["dev_keys"] = sorted(dev)[:12] if isinstance(dev, dict) else None
    dev_types = Counter(v.get("dev_type") for v in extra.values() if v.get("dev_type"))
    dev_keys = next((v.get("dev_keys") for v in extra.values() if v.get("dev_keys")), None)
    print(f"  launch_forensics dev field types {dict(dev_types)} keys {dev_keys}")

    rows = []
    for r in ic.load_rows(data):
        if not ic.in_universe(r):
            continue
        sc = scores.get(r["key"])
        if not sc or sc.get("status") != "ok":
            continue
        r = dict(r)
        r["y"] = 1.0 if num(sc.get("min_ret")) <= -DROP else 0.0
        o = outcomes.get(r["key"]) or {}
        hh = o.get("h24")
        if hh:
            r["end"] = num(hh.get("end"))
            r["dn70"] = 1.0 if num(hh.get("min")) <= -0.70 else 0.0
        ex = extra.get(r["key"]) or {}
        r.update(ex)
        rows.append(r)

    def first(rs):
        best = {}
        for r in rs:
            if r["mint"] not in best or r["read_at"] < best[r["mint"]]["read_at"]:
                best[r["mint"]] = r
        return list(best.values())

    one = first(rows)
    with24 = [r for r in one if "dn70" in r]

    def band(rs, lo, hi):
        return [r for r in rs if r["age_h"] is not None and lo <= r["age_h"] < hi]

    def show(label, part, pred):
        yes = [r for r in part if pred(r) is True]
        no = [r for r in part if pred(r) is False]
        def line(tag, group):
            if not group:
                print(f"    {label} {tag}: n 0")
                return
            ends = sorted(r["end"] for r in group)
            med = ends[len(ends) // 2]
            dn = sum(r["dn70"] for r in group) / len(group)
            drop = sum(r["y"] for r in group) / len(group)
            print(f"    {label} {tag}: n {len(group):3}  24h dn70 {dn:.0%}  median end {med:+.0%}  1h drop {drop:.0%}")
        line("YES", yes)
        line("no ", no)

    def has(field, cut, above=False):
        def pred(r, field=field, cut=cut, above=above):
            v = r.get(field)
            if v is None:
                return None
            x = num(v)
            return x >= cut if above else x < cut
        return pred

    print(f"  first reads {len(one)}, with a 24h path {len(with24)}")
    top_vals = [num(r["top10"]) for r in with24 if r.get("top10") is not None]
    if top_vals:
        top_vals.sort()
        print(f"  top10 present {len(top_vals)}/{len(with24)}  "
              f"p25 {top_vals[len(top_vals)//4]:.2f} median {top_vals[len(top_vals)//2]:.2f} "
              f"share <0.25 {sum(v < 0.25 for v in top_vals)/len(top_vals):.0%}")
    hold_vals = [num(r["insiders_hold"]) for r in with24 if r.get("insiders_hold") is not None]
    print(f"  insiders_hold_pct present on first-read 24h coins: {len(hold_vals)}")
    if hold_vals:
        print(f"    median {sorted(hold_vals)[len(hold_vals)//2]:.3f}  share >0 {sum(v > 0 for v in hold_vals)/len(hold_vals):.0%}")

    bands = [("age 1-2h (the 'at 1h' claim)", 1, 2), ("age 1-6h", 1, 6),
             ("age 6-24h", 6, 24), ("age 24-72h", 24, 72), ("age >=72h", 72, 10**9)]
    print("  top10 < 0.25 (YES) vs >= 0.25")
    for name, lo, hi in bands:
        show(name, [r for r in band(with24, lo, hi) if r.get("top10") is not None], has("top10", 0.25))
    def gt0(field):
        def pred(r, field=field):
            v = r.get(field)
            if v is None:
                return None
            return num(v) > 0
        return pred

    print("  gmgn insider > 0 (YES) vs == 0, age <24 and >=48")
    show("age <24 insider>0", [r for r in with24 if r["age_h"] < 24 and r.get("insider") is not None], gt0("insider"))
    show("age >=48 insider>0", [r for r in with24 if r["age_h"] >= 48 and r.get("insider") is not None], gt0("insider"))
    print("  gmgn dev_team > 0 (dev supply still held)")
    show("age <24", [r for r in with24 if r["age_h"] < 24 and r.get("dev_team") is not None], gt0("dev_team"))
    show("age >=48", [r for r in with24 if r["age_h"] >= 48 and r.get("dev_team") is not None], gt0("dev_team"))
    print("  launch_forensics insiders_hold_pct > 0, and >= 0.10 (11 Oct field; not a prior week)")
    show("all ages >0", [r for r in with24 if r.get("insiders_hold") is not None], gt0("insiders_hold"))
    show("all ages >=0.10", [r for r in with24 if r.get("insiders_hold") is not None], has("insiders_hold", 0.10, above=True))
    young_h = [r for r in with24 if r["age_h"] < 24 and r.get("insiders_hold") is not None]
    show("age <24 >0", young_h, gt0("insiders_hold"))
    print("  dev_launches_7d >= 1 (has launched in 7d; NOT 'a prior token survived')")
    show("age <24", [r for r in with24 if r["age_h"] < 24 and r.get("dev_launches") is not None], has("dev_launches", 1, above=True))
    show("age >=48", [r for r in with24 if r["age_h"] >= 48 and r.get("dev_launches") is not None], has("dev_launches", 1, above=True))
    # how many coins at age ~1h have top10 at all
    print(f"  coins with age in [1,2) and top10, any outcome: {sum(1 for r in one if 1 <= r['age_h'] < 2 and r.get('top10') is not None)}")


def main():
    data = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/quant-copy")
    assert data.is_dir(), data
    assert "quant-copy" in str(data) or os.environ.get("ALLOW_ORIGINAL") == "1", data

    rows = load_lp(data)
    section("stored SOL-below, the baseline these filters sit on")
    print(f"reads {len(rows)} pools {pools_of(rows)}")
    for h in (6, 24):
        m = wmean(rows, lambda r, h=h: stored_pnl(r, h))
        lo, hi = pool_ci(rows, lambda r, h=h: stored_pnl(r, h))
        pos = wmean(rows, lambda r, h=h: num(r[f"h{h}"]["sol_below"]["position"]))
        fees = wmean(rows, lambda r, h=h: num(r[f"h{h}"]["sol_below"]["fees"]))
        print(f"  {h}h {pct(m)}{ci_s(lo, hi)}  pos {pct(pos)}  fees {pct(fees)}  breakeven {-pos / fees:.2f}x")

    fees = sorted(fee24(r) for r in rows if fee24(r) is not None)
    print(f"  fee/TVL 24h on reads: n {len(fees)} p25 {fees[len(fees)//4]:.1f} median {fees[len(fees)//2]:.1f} p75 {fees[3*len(fees)//4]:.1f}  share>=20 {sum(f>=20 for f in fees)/len(fees):.0%} share>=35 {sum(f>=35 for f in fees)/len(fees):.0%}")
    mcaps = [r["mcap"] for r in rows if r["mcap"]]
    print(f"  mcap joined {len(mcaps)}/{len(rows)}  share >=$5M {sum(m>=5e6 for m in mcaps)/max(len(mcaps),1):.0%}")
    steps = Counter(r["bin_step"] for r in rows)
    print(f"  bin_step counts (reads): {dict(steps)}")

    train, test = pool_split(rows)
    print(f"pool split: train {len(train)} reads / {pools_of(train)} pools, later {len(test)} reads / {pools_of(test)} pools")
    base6 = wmean(test, lambda r: stored_pnl(r, 6))
    base24 = wmean(test, lambda r: stored_pnl(r, 24))
    lo, hi = pool_ci(test, lambda r: stored_pnl(r, 6))
    print(f"  always SOL-below on later pools: 6h {pct(base6)}{ci_s(lo, hi)}  24h {pct(base24)}")
    print(f"  always nothing: 0")

    section("filters on LATER pools (stored -50% Bid-Ask)")
    rules = [
        ("fee/TVL 24h < 20", lambda r: fee24(r) is not None and fee24(r) < 20),
        ("fee/TVL 24h < 35", lambda r: fee24(r) is not None and fee24(r) < 35),
        ("mcap >= $5M", lambda r: r["mcap"] is not None and r["mcap"] >= 5_000_000),
        ("mcap >= $5M and fee/TVL 24h < 20", lambda r: r["mcap"] is not None and r["mcap"] >= 5_000_000 and fee24(r) is not None and fee24(r) < 20),
        ("stables (deep + tight + age>=24 + two-way)", stables),
        ("bin_step == 100 (slice, not a rule)", lambda r: r["bin_step"] is not None and num(r["bin_step"]) == 100),
        ("bin_step == 100 and fee/TVL 24h >= 35", lambda r: r["bin_step"] is not None and num(r["bin_step"]) == 100 and fee24(r) is not None and fee24(r) >= 35),
        ("fee/TVL 24h >= 35 (hot slice, not a strategy)", lambda r: fee24(r) is not None and fee24(r) >= 35),
    ]
    for name, fn in rules:
        report_book(name, test, fn)
    clause_counts(test)
    print("  same clauses on ALL pools:")
    clause_counts(rows)
    print("-- same filters on ALL pools (descriptive; the later-pool lines above are the test)")
    for name, fn in rules:
        part = [r for r in rows if fn(r)]
        if not part:
            print(f"  {name}: no fires")
            continue
        c6 = wmean(part, lambda r: stored_pnl(r, 6))
        c24 = wmean(part, lambda r: stored_pnl(r, 24))
        lo, hi = pool_ci(part, lambda r: stored_pnl(r, 6)) if pools_of(part) >= 8 else (None, None)
        ages = sorted(r["age_h"] for r in part if r["age_h"] is not None)
        age_m = ages[len(ages) // 2] if ages else None
        print(f"  {name}: pools {pools_of(part)} reads {len(part)}  6h {pct(c6)}{ci_s(lo, hi)}  24h {pct(c24)}  age median {age_m:.0f}h" if age_m is not None
              else f"  {name}: pools {pools_of(part)} reads {len(part)}  6h {pct(c6)}{ci_s(lo, hi)}  24h {pct(c24)}")

    section("bin_step slice on ALL pools (stored), descriptive")
    def step_is(r, n):
        return r["bin_step"] is not None and num(r["bin_step"]) == n

    for name, fn in (("bin_step 100", lambda r: step_is(r, 100)),
                     ("bin_step not 100", lambda r: r["bin_step"] is not None and not step_is(r, 100)),
                     ("bin_step 100 and fee24>=35", lambda r: step_is(r, 100) and fee24(r) is not None and fee24(r) >= 35)):
        part = [r for r in rows if fn(r)]
        if pools_of(part) < 3:
            print(f"  {name}: pools {pools_of(part)}")
            continue
        lo, hi = pool_ci(part, lambda r: stored_pnl(r, 6))
        print(f"  {name}: pools {pools_of(part)} reads {len(part)}  6h {pct(wmean(part, lambda r: stored_pnl(r, 6)))}{ci_s(lo, hi)}  24h {pct(wmean(part, lambda r: stored_pnl(r, 24)))}")

    holder_tests(data)
    verify_api()

    section("range, shape, exits from fresh 5m candles")
    candles, live, elapsed, chunks = load_candles(rows)
    usable, matched, abs_err = attach_sims(rows, candles)
    abs_err.sort()
    med_err = abs_err[len(abs_err) // 2] if abs_err else None
    print(f"resim usable (6h and 24h, >=6 bars) {usable}/{len(rows)}")
    print(f"  -50% Bid-Ask 6h within 0.15pp of stored: {matched}/{len(abs_err)}  median |err| {med_err}")
    if abs_err:
        print(f"  |err| p90 {abs_err[int(0.9 * len(abs_err))]:.4f} max {abs_err[-1]:.4f}")
    # pool-weighted mean of the resim vs stored, on the overlapping reads
    both = [r for r in rows if r.get("sim", {}).get("bid_ask_50", {}).get(6)]
    if both:
        mine = wmean(both, lambda r: r["sim"]["bid_ask_50"][6]["pnl"])
        theirs = wmean(both, lambda r: stored_pnl(r, 6))
        mine24 = wmean(both, lambda r: r["sim"]["bid_ask_50"][24]["pnl"])
        theirs24 = wmean(both, lambda r: stored_pnl(r, 24))
        print(f"  pool-weighted -50 Bid-Ask 6h resim {pct(mine)} vs stored {pct(theirs)}")
        print(f"  pool-weighted -50 Bid-Ask 24h resim {pct(mine24)} vs stored {pct(theirs24)}")
    if matched < max(10, int(0.8 * len(abs_err))):
        worst = sorted(both, key=lambda r: -abs(r["sim"]["bid_ask_50"][6]["pnl"] - stored_pnl(r, 6)))[:5]
        print("  worst 6h misses (pool prefix, bars, resim, stored):")
        for r in worst:
            print(f"    {r['address'][:6]} bars6 {r['nbar'].get(6)} resim {r['sim']['bid_ask_50'][6]['pnl']:+.4f} stored {stored_pnl(r, 6):+.4f} tvl {r['tvl']:.0f} fee {r['fee_pct']}")

    print("-- all pools")
    for name in ("bid_ask_50", "spot_50", "bid_ask_75", "spot_75", "bid_ask_90", "spot_90", "stop75", "voldie"):
        for h in (6, 24):
            report_sim(name, rows, h)
    later = [r for r in test if r.get("sim", {}).get("bid_ask_50", {}).get(6)]
    print(f"-- later pools only ({len(later)} reads, {pools_of(later)} pools with a resim)")
    for name in ("bid_ask_50", "spot_50", "bid_ask_75", "spot_75", "bid_ask_90", "spot_90", "stop75", "voldie"):
        for h in (6, 24):
            report_sim(name, later, h)
    print(f"candle cost this run: {chunks} chunks, {live} live HTTP, {elapsed:.0f}s, no API key")
    print("bundler-selling and net-buy exits: not tested. 5m candles have pool volume, not who sold.")
    print("done")


if __name__ == "__main__":
    main()
