#!/usr/bin/env python3
"""Offline checks for Dexter's two questions (LP yes/no, coin yes/no).

Reads a COPY of data/quant (the 11 Oct snapshot). Does not trade, does not read
.env, does not write into data/quant. Optional --fees hits the public Meteora
data API for fee-capture of the already-committed top-LP wallets.
"""
from __future__ import annotations

import json
import math
import os
import random
import re
import sys
import urllib.request
from collections import Counter, defaultdict
from pathlib import Path

DROP = 0.30
RUG = 0.70
MAX_MCAP_TO_LIQ = 120
FILE_RE = re.compile(r"^\d{4}-\d\d-\d\dT\d{4}\.json$")


def num(v) -> float:
    if v is None or v == "":
        return 0.0
    try:
        x = float(v)
    except (TypeError, ValueError):
        return 0.0
    return x if math.isfinite(x) else 0.0


def fake_market(mcap, liq, buys, sells) -> str | None:
    if buys >= 500 and sells < buys * 0.05:
        return "farmed"
    if liq > 0 and mcap > MAX_MCAP_TO_LIQ * liq:
        return "mcap/liq"
    return None


def load_rows(data: Path) -> list[dict]:
    rows: dict[str, dict] = {}
    for f in sorted(p.name for p in data.iterdir() if FILE_RE.match(p.name)):
        file_t = None
        try:
            # 2026-10-11T1808 -> that minute UTC
            file_t = __import__("datetime").datetime.strptime(f[:15], "%Y-%m-%dT%H%M").replace(
                tzinfo=__import__("datetime").timezone.utc
            ).timestamp()
        except ValueError:
            file_t = 0
        arr = json.loads((data / f).read_text())
        if not isinstance(arr, list):
            continue
        for r in arr:
            kind = r.get("kind")
            if kind not in ("spot", "screen"):
                continue
            d = r["dossier"] if kind == "spot" else r
            mint = d.get("mint")
            if not mint:
                continue
            key = f"{f}:{mint}"
            row = rows.get(key)
            if row is None:
                row = {
                    "key": key, "f": f, "mint": mint, "symbol": d.get("symbol"),
                    "read_at": num(d.get("read_at")) or (file_t - 120),
                    "price": 0.0, "age_h": num(d.get("age_hours")), "mcap": 0.0, "liq": 0.0,
                    "vol1h": None, "buys": None, "sells": None, "dead": False, "deep": False,
                    "p_drop": None, "p_rug": None, "h1": None, "h6": None, "h24": None,
                    "bundler": None, "rug_ratio": None, "holders": None, "top10": None,
                    "smart": None, "insider": None, "drawdown": None, "dev_launches": None,
                    "dev_bundled": None, "vol_h6": None, "day": "",
                }
                rows[key] = row
            row["price"] = row["price"] or num(d.get("price_usd"))
            row["mcap"] = row["mcap"] or num(d.get("mcap_usd"))
            row["liq"] = row["liq"] or num(d.get("liquidity_usd"))
            if kind == "screen":
                vol = d.get("volume_usd") or {}
                tx = d.get("txns_1h") or {}
                pc = d.get("price_change") or {}
                gm = d.get("gmgn") or {}
                lf = d.get("launch_forensics") or {}
                row["vol1h"] = num(vol.get("h1"))
                row["vol_h6"] = num(vol.get("h6"))
                row["buys"] = num(tx.get("buys")) if tx else row["buys"]
                row["sells"] = num(tx.get("sells")) if tx else row["sells"]
                row["age_h"] = num(d.get("age_hours")) or row["age_h"]
                for src, dst in (("h1", "h1"), ("h6", "h6"), ("h24", "h24")):
                    if pc.get(src) is not None:
                        row[dst] = num(pc.get(src))
                if gm.get("bundler") is not None:
                    row["bundler"] = num(gm.get("bundler"))
                if gm.get("rug_ratio") is not None:
                    row["rug_ratio"] = num(gm.get("rug_ratio"))
                if gm.get("holders") is not None:
                    row["holders"] = num(gm.get("holders"))
                if gm.get("top10") is not None:
                    row["top10"] = num(gm.get("top10"))
                if gm.get("smart") is not None:
                    row["smart"] = num(gm.get("smart"))
                if gm.get("insider") is not None:
                    row["insider"] = num(gm.get("insider"))
                if lf:
                    if lf.get("dev_launches_7d") is not None:
                        row["dev_launches"] = num(lf.get("dev_launches_7d"))
                    if lf.get("dev_bundled_7d") is not None:
                        row["dev_bundled"] = num(lf.get("dev_bundled_7d"))
            else:
                row["deep"] = True
                ei = d.get("exit_impact") or {}
                row["dead"] = row["dead"] or bool(d.get("drained_at_read")) or num(ei.get("pool_supply_pct")) > 90
                m1 = (d.get("money_all_trades") or {}).get("1h") or {}
                if row["buys"] is None:
                    row["buys"] = num(m1.get("buys"))
                    row["sells"] = num(m1.get("sells"))
                pc = d.get("price_change") or {}
                for src, dst in (("h1", "h1"), ("h6", "h6"), ("h24", "h24")):
                    if row[dst] is None and pc.get(src) is not None:
                        row[dst] = num(pc.get(src))
                if not row["age_h"]:
                    row["age_h"] = num(d.get("age_hours"))
                ch = ((d.get("chart") or {}).get("h1_4d") or {})
                if ch.get("drawdown_from_window_high") is not None:
                    row["drawdown"] = num(ch.get("drawdown_from_window_high"))
                jev = r.get("jev") or {}
                if isinstance((jev.get("drop_1h") or {}), dict) and (jev.get("drop_1h") or {}).get("noul") is not None:
                    row["p_drop"] = num(jev["drop_1h"]["noul"])
                if isinstance((jev.get("rug_1h") or {}), dict) and (jev.get("rug_1h") or {}).get("noul") is not None:
                    row["p_rug"] = num(jev["rug_1h"]["noul"])
                lf = d.get("launch_forensics") or {}
                if row["dev_launches"] is None and lf.get("dev_launches_7d") is not None:
                    row["dev_launches"] = num(lf.get("dev_launches_7d"))
            row["day"] = __import__("datetime").datetime.utcfromtimestamp(row["read_at"]).strftime("%Y-%m-%d")
    return list(rows.values())


def in_universe(x: dict) -> bool:
    if x["dead"] or x["age_h"] < 1 or x["mcap"] < 200_000:
        return False
    return fake_market(x["mcap"], x["liq"], num(x["buys"]), num(x["sells"])) is None


def model_x(x: dict) -> list[float] | None:
    age, buys, h6 = x["age_h"], x["buys"], x["h6"]
    if not (age and age > 0) or buys is None or h6 is None:
        return None
    return [math.log1p(age), math.log1p(max(0.0, buys)), max(-1.0, min(5.0, h6 / 100.0))]


def w_auc(items: list[tuple[float, bool, float]]) -> float | None:
    pos = [(s, w) for s, y, w in items if y]
    neg = [(s, w) for s, y, w in items if not y]
    if not pos or not neg:
        return None
    hit = allw = 0.0
    for ps, pw in pos:
        for ns, nw in neg:
            w = pw * nw
            allw += w
            hit += w * (1.0 if ps > ns else 0.5 if ps == ns else 0.0)
    return hit / allw if allw else None


def coin_w(rows: list[dict]) -> list[float]:
    per: dict[str, int] = Counter(r["mint"] for r in rows)
    return [1.0 / per[r["mint"]] for r in rows]


def fit_logit(X: list[list[float]], y: list[float], w: list[float], l2: float = 0.5) -> dict:
    n, k = len(X), len(X[0])
    mu = [sum(x[j] for x in X) / n for j in range(k)]
    sd = [math.sqrt(sum((x[j] - mu[j]) ** 2 for x in X) / n) or 1.0 for j in range(k)]
    Z = [[(x[j] - mu[j]) / sd[j] for j in range(k)] for x in X]
    b = [0.0] * (k + 1)
    W = sum(w) or 1.0
    for _ in range(3000):
        g = [0.0] * (k + 1)
        for i, z in enumerate(Z):
            p = 1 / (1 + math.exp(-(b[0] + sum(z[j] * b[j + 1] for j in range(k)))))
            e = (p - y[i]) * w[i]
            g[0] += e
            for j in range(k):
                g[j + 1] += e * z[j]
        b = [b[j] - 0.5 * (g[j] / W + ((l2 * b[j]) / W if j else 0.0)) for j in range(k + 1)]
    return {"b": b, "mu": mu, "sd": sd}


def model_p(m: dict, x: list[float]) -> float:
    z = sum(((x[j] - m["mu"][j]) / m["sd"][j]) * m["b"][j + 1] for j in range(len(x)))
    return 1 / (1 + math.exp(-(m["b"][0] + z)))


def brier(ps, ys, ws) -> float:
    W = sum(ws) or 1.0
    return sum(w * (p - y) ** 2 for p, y, w in zip(ps, ys, ws)) / W


def rate(rows, pred, ws=None) -> float | None:
    if not rows:
        return None
    ws = ws or coin_w(rows)
    W = sum(ws)
    return sum(w for r, w in zip(rows, ws) if pred(r)) / W if W else None


def mean(rows, fn, ws=None) -> float | None:
    if not rows:
        return None
    ws = ws or coin_w(rows)
    W = sum(ws)
    return sum(w * fn(r) for r, w in zip(rows, ws)) / W if W else None


def coins(rows) -> int:
    return len({r["mint"] for r in rows})


def fmt(x, nd=2, pct=False):
    if x is None:
        return "n/a"
    if pct:
        return f"{100 * x:.1f}%"
    return f"{x:.{nd}f}"


def first_per_coin(rows: list[dict]) -> list[dict]:
    best: dict[str, dict] = {}
    for r in rows:
        if r["mint"] not in best or r["read_at"] < best[r["mint"]]["read_at"]:
            best[r["mint"]] = r
    return list(best.values())


def time_split(rows: list[dict], frac=0.6):
    rows = sorted(rows, key=lambda r: r["read_at"])
    cut = int(len(rows) * frac)
    return rows[:cut], rows[cut:]


def coin_split(rows: list[dict], frac=0.6):
    first = {}
    for r in rows:
        if r["mint"] not in first or r["read_at"] < first[r["mint"]]:
            first[r["mint"]] = r["read_at"]
    mints = sorted(first, key=lambda m: first[m])
    cut = int(len(mints) * frac)
    train_m, test_m = set(mints[:cut]), set(mints[cut:])
    return [r for r in rows if r["mint"] in train_m], [r for r in rows if r["mint"] in test_m]


def eval_scores(test, scores, ykey="y"):
    ws = coin_w(test)
    ys = [r[ykey] for r in test]
    auc = w_auc([(s, bool(y), w) for s, y, w in zip(scores, ys, ws)])
    br = brier(scores, ys, ws)
    base = sum(w * y for y, w in zip(ys, ws)) / (sum(ws) or 1)
    base_b = brier([base] * len(test), ys, ws)
    return {"auc": auc, "brier": br, "brier_base": base_b, "base": base,
            "n": len(test), "pos": sum(ys), "coins": coins(test), "pos_coins": coins([r for r in test if r[ykey]])}


def fit_eval(train, test, featurizer, ykey="y"):
    tr = [(r, featurizer(r)) for r in train]
    tr = [(r, x) for r, x in tr if x is not None]
    te = [(r, featurizer(r)) for r in test]
    te = [(r, x) for r, x in te if x is not None]
    if len(tr) < 30 or len(te) < 10 or not any(r[ykey] for r, _ in tr):
        return None
    w = coin_w([r for r, _ in tr])
    m = fit_logit([x for _, x in tr], [r[ykey] for r, _ in tr], w)
    scores = [model_p(m, x) for _, x in te]
    out = eval_scores([r for r, _ in te], scores, ykey)
    out["coef"] = m["b"][1:]
    out["intercept"] = m["b"][0]
    return out


def boot_auc_diff(test, s_a, s_b, ykey="y", n=400, seed=7):
    """Cluster bootstrap of AUC(s_a) - AUC(s_b) on the test coins. Scores stay fixed."""
    by = defaultdict(list)
    for i, r in enumerate(test):
        by[r["mint"]].append(i)
    mints = list(by)
    rng = random.Random(seed)
    diffs = []
    for _ in range(n):
        pick = [mints[rng.randrange(len(mints))] for _ in mints]
        idx = [i for m in pick for i in by[m]]
        # reweight within the bootstrap sample
        rows = [test[i] for i in idx]
        ws = coin_w(rows)
        items_a = [(s_a[i], bool(rows[j][ykey]), ws[j]) for j, i in enumerate(idx)]
        items_b = [(s_b[i], bool(rows[j][ykey]), ws[j]) for j, i in enumerate(idx)]
        aa, bb = w_auc(items_a), w_auc(items_b)
        if aa is None or bb is None:
            continue
        diffs.append(aa - bb)
    if not diffs:
        return None
    diffs.sort()
    return {"mean": sum(diffs) / len(diffs), "lo": diffs[int(0.05 * len(diffs))], "hi": diffs[int(0.95 * len(diffs))],
            "p_le_0": sum(d <= 0 for d in diffs) / len(diffs), "n": len(diffs)}


def hanley_se(auc: float, n_pos: int, n_neg: int) -> float | None:
    if n_pos < 2 or n_neg < 2 or not (0 < auc < 1):
        return None
    q1 = auc / (2 - auc)
    q2 = 2 * auc * auc / (1 + auc)
    var = (auc * (1 - auc) + (n_pos - 1) * (q1 - auc * auc) + (n_neg - 1) * (q2 - auc * auc)) / (n_pos * n_neg)
    return math.sqrt(max(var, 0))


def n_for_auc(target=0.65, prev=0.16, power_z=1.96 + 0.84) -> dict:
    """Coin counts so a true AUC is power_z standard errors above 0.5. Hanley-McNeil, independent coins."""
    # search n_pos
    def se(np_):
        nn = max(2, int(round(np_ * (1 - prev) / prev)))
        return hanley_se(target, np_, nn), nn
    need = None
    for np_ in range(5, 2000):
        s, nn = se(np_)
        if s and (target - 0.5) / s >= power_z:
            need = {"pos_coins": np_, "neg_coins": nn, "se": s, "total": np_ + nn}
            break
    return need or {}


def two_sample_n(p1, p0, z=1.96 + 0.84) -> int:
    return math.ceil(z * z * (p1 * (1 - p1) + p0 * (1 - p0)) / (p1 - p0) ** 2)


def section(title: str):
    print(f"\n======== {title}")


def main():
    data = Path(sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith("--") else "/tmp/quant-copy")
    assert data.is_dir(), data
    assert "quant-copy" in str(data) or os.environ.get("ALLOW_ORIGINAL") == "1"
    scores = json.loads((data / "scores.json").read_text())
    outcomes = json.loads((data / "outcomes.json").read_text())
    rows = load_rows(data)
    uni = [r for r in rows if in_universe(r)]
    joined = []
    for r in uni:
        sc = scores.get(r["key"])
        if not sc or sc.get("status") != "ok":
            continue
        r = dict(r)
        r["min_ret"] = num(sc.get("min_ret"))
        r["max_ret"] = num(sc.get("max_ret"))
        r["ret_60m"] = num(sc.get("ret_60m"))
        r["y"] = 1.0 if r["min_ret"] <= -DROP else 0.0
        r["rug"] = 1.0 if sc.get("rug") else 0.0
        o = outcomes.get(r["key"]) or {}
        for h in (6, 24, 72):
            hh = o.get(f"h{h}")
            if hh:
                r[f"o{h}_min"] = num(hh.get("min"))
                r[f"o{h}_max"] = num(hh.get("max"))
                r[f"o{h}_end"] = num(hh.get("end"))
                r[f"o{h}_up"] = 1.0 if hh.get("up50_first") else 0.0
                r[f"o{h}_dn35"] = 1.0 if hh.get("down35") else 0.0
                r[f"o{h}_dn70"] = 1.0 if num(hh.get("min")) <= -0.70 else 0.0
                r[f"o{h}_dead"] = 1.0 if num(hh.get("end")) <= -0.80 or num(hh.get("min")) <= -0.90 else 0.0
        joined.append(r)

    section("coverage vs the published track record")
    print(f"parsed rows {len(rows)} universe {len(uni)} coins {coins(uni)}")
    print(f"scored in universe {len(joined)} coins {coins(joined)} drops {sum(r['y'] for r in joined):.0f} drop coins {coins([r for r in joined if r['y']])}")
    print(f"published track: 581 reads, 213 coins, 49 dropped coins, drop rate 15.6%")
    print(f"coin-weighted drop {fmt(rate(joined, lambda r: r['y']), pct=True)} rug {fmt(rate(joined, lambda r: r['rug']), pct=True)}")
    have_x = [r for r in joined if model_x(r)]
    print(f"with age+buys+h6: {len(have_x)} reads, {coins(have_x)} coins, {sum(r['y'] for r in have_x):.0f} drops, {coins([r for r in have_x if r['y']])} drop coins")
    # leakage of the 60/40 time split
    tr, te = time_split(have_x)
    tr_m, te_m = {r["mint"] for r in tr}, {r["mint"] for r in te}
    leak_reads = [r for r in te if r["mint"] in tr_m]
    leak_drops = [r for r in leak_reads if r["y"]]
    fresh = [r for r in te if r["mint"] not in tr_m]
    print(f"time split train {len(tr)} ({tr[0]['day']}..{tr[-1]['day']}) test {len(te)} ({te[0]['day']}..{te[-1]['day']})")
    print(f"test reads whose coin was already in train: {len(leak_reads)}/{len(te)} ({coins(leak_reads)} coins), of which drops {len(leak_drops)}")
    print(f"test reads of coins never in train: {len(fresh)} reads, {coins(fresh)} coins, drops {sum(r['y'] for r in fresh):.0f} ({coins([r for r in fresh if r['y']])} coins)")

    def age_x(r):
        return [math.log1p(r["age_h"])] if r["age_h"] > 0 else None

    def age_liq_x(r):
        if not (r["age_h"] > 0 and r["liq"] > 0):
            return None
        return [math.log1p(r["age_h"]), math.log1p(r["liq"])]

    def age_mcapliq_x(r):
        if not (r["age_h"] > 0 and r["liq"] > 0 and r["mcap"] > 0):
            return None
        return [math.log1p(r["age_h"]), math.log(r["mcap"] / r["liq"])]

    def buys_x(r):
        return [math.log1p(max(0.0, r["buys"]))] if r["buys"] is not None else None

    def h6_x(r):
        return [max(-1.0, min(5.0, r["h6"] / 100.0))] if r["h6"] is not None else None

    section("1h drop: age vs the 3-input model vs age+liquidity")
    specs = {
        "age": age_x,
        "buys": buys_x,
        "h6": h6_x,
        "age+buys+h6": model_x,
        "age+liq": age_liq_x,
        "age+mcap/liq": age_mcapliq_x,
    }
    results = {"time": {}, "coin": {}, "time_fresh_coins": {}}
    for name, fn in specs.items():
        a = fit_eval(tr, te, fn)
        ctr, cte = coin_split(have_x)
        b = fit_eval(ctr, cte, fn)
        # refit on train, score only fresh test coins
        c = fit_eval(tr, fresh, fn) if len(fresh) >= 15 else None
        results["time"][name] = a
        results["coin"][name] = b
        results["time_fresh_coins"][name] = c
        def line(tag, o):
            if not o:
                return f"{tag} n/a"
            return (f"{tag} AUC {fmt(o['auc'])} Brier {fmt(o['brier'], 3)} vs base {fmt(o['brier_base'], 3)} "
                    f"n {o['n']} pos {o['pos']:.0f} coins {o['coins']} pos_coins {o['pos_coins']}")
        print(f"\n{name}")
        print("  time60 ", line("", a))
        print("  coin60 ", line("", b))
        print("  fresh  ", line("", c))
        if a:
            print(f"  coef (std, time-split fit) {['%.3f' % c_ for c_ in a['coef']]}")

    # fixed scores for bootstrap: model vs age on the time-split test, and on coin-split test
    def scores_of(train, test, fn):
        ev_tr = [(r, fn(r)) for r in train if fn(r) is not None]
        w = coin_w([r for r, _ in ev_tr])
        m = fit_logit([x for _, x in ev_tr], [r["y"] for r, _ in ev_tr], w)
        out = []
        keep = []
        for r in test:
            x = fn(r)
            if x is None:
                continue
            keep.append(r)
            out.append(model_p(m, x))
        return keep, out

    te_m, s_model = scores_of(tr, te, model_x)
    te_a, s_age = scores_of(tr, te_m, age_x)  # age on the same test rows that have model x (all of them)
    # align: te_m all have model_x; age_x too
    assert [r["key"] for r in te_a] == [r["key"] for r in te_m]
    boot = boot_auc_diff(te_m, s_model, s_age)
    print("bootstrap AUC(model)-AUC(age) on TIME-split test, coins resampled:", boot)
    ctr, cte = coin_split(have_x)
    ce_m, cs_model = scores_of(ctr, cte, model_x)
    ce_a, cs_age = scores_of(ctr, ce_m, age_x)
    boot_c = boot_auc_diff(ce_m, cs_model, cs_age, seed=11)
    print("bootstrap AUC(model)-AUC(age) on COIN-split test:", boot_c)
    # one read per coin
    section("one read per coin (earliest), same fits' question")
    one = first_per_coin(have_x)
    tr1, te1 = time_split(one)
    print(f"earliest-read rows {len(one)} coins {coins(one)} drops {sum(r['y'] for r in one):.0f}")
    for name, fn in (("age", age_x), ("age+buys+h6", model_x), ("age+liq", age_liq_x)):
        # time split of first reads still leaks nothing across coins if each coin once, but a coin's later life isn't here
        o = fit_eval(tr1, te1, fn)
        ctra, ctea = coin_split(one)
        o2 = fit_eval(ctra, ctea, fn)
        print(f"  {name} time {fmt((o or {}).get('auc'))} n {(o or {}).get('n')} pos {(o or {}).get('pos')} | coin-split {fmt((o2 or {}).get('auc'))} n {(o2 or {}).get('n')} pos {(o2 or {}).get('pos')} pos_coins {(o2 or {}).get('pos_coins')}")

    # simple locked rules, thresholds NOT fit: score = 1 if rule fires (higher = more drop)
    section("locked rules (not fit on this sample)")
    def rule_auc(rows, pred):
        # higher score = predicted drop
        return w_auc([(1.0 if pred(r) else 0.0, bool(r["y"]), w) for r, w in zip(rows, coin_w(rows))])
    rules = {
        "age<6h": lambda r: r["age_h"] < 6,
        "age<12h": lambda r: r["age_h"] < 12,
        "age<24h": lambda r: r["age_h"] < 24,
        "age<27h": lambda r: r["age_h"] < 27,
        "age<48h": lambda r: r["age_h"] < 48,
        "liq<40k": lambda r: 0 < r["liq"] < 40_000,
        "age<24h or liq<40k": lambda r: r["age_h"] < 24 or (0 < r["liq"] < 40_000),
    }
    for split_name, subset in (("all scored", have_x), ("time-split test", te), ("coin-split test", cte)):
        print(f"  -- {split_name} n {len(subset)} drop {fmt(rate(subset, lambda r: r['y']), pct=True)} coins {coins(subset)}")
        for name, fn in rules.items():
            fired = [r for r in subset if fn(r)]
            held = [r for r in subset if not fn(r)]
            print(f"    {name:22} fire {fmt(rate(subset, fn), pct=True):>6} of reads | drop if fire {fmt(rate(fired, lambda r: r['y']), pct=True):>6} ({coins([r for r in fired if r['y']])} coins / {coins(fired)}) | drop if not {fmt(rate(held, lambda r: r['y']), pct=True):>6} | AUC {fmt(rule_auc(subset, fn))}")

    # age terciles
    section("age terciles, coin-weighted, all scored reads with the 3 inputs")
    ordered = sorted(have_x, key=lambda r: r["age_h"])
    t = len(ordered) // 3
    bands = [("youngest", ordered[:t]), ("middle", ordered[t:2 * t]), ("oldest", ordered[2 * t:])]
    print(f"cuts age < {ordered[t]['age_h']:.1f}h | < {ordered[2*t]['age_h']:.1f}h")
    for name, part in bands:
        print(f"  {name:10} n {len(part):4} coins {coins(part):3} age {part[0]['age_h']:.1f}-{part[-1]['age_h']:.1f}h "
              f"drop1h {fmt(rate(part, lambda r: r['y']), pct=True):>6} rug {fmt(rate(part, lambda r: r['rug']), pct=True):>6}")

    section("regime by day")
    by_day = defaultdict(list)
    for r in joined:
        by_day[r["day"]].append(r)
    for d in sorted(by_day):
        part = by_day[d]
        mx = [r for r in part if model_x(r)]
        print(f"  {d} reads {len(part):4} coins {coins(part):3} drop {fmt(rate(part, lambda r: r['y']), pct=True):>6} "
              f"drops {sum(r['y'] for r in part):.0f} coins {coins([r for r in part if r['y']])} "
              f"median age {sorted(r['age_h'] for r in part)[len(part)//2]:.1f}h "
              f"with X {len(mx)}")
    early = [r for r in have_x if r["day"] <= "2026-10-06"]
    late = [r for r in have_x if r["day"] >= "2026-10-09"]
    print("train on days through 6 Oct, test 9-11 Oct (the regime break)")
    for name, fn in (("age", age_x), ("age+buys+h6", model_x)):
        o = fit_eval(early, late, fn)
        print(f"  {name} {o}")
    # age effect inside each regime: drop rate age<24 vs >=24
    for label, part in (("through 6 Oct", early), ("9-11 Oct", late)):
        y = [r for r in part if r["age_h"] < 24]
        o = [r for r in part if r["age_h"] >= 24]
        print(f"  {label}: age<24h drop {fmt(rate(y, lambda r: r['y']), pct=True)} (n {len(y)} coins {coins(y)} pos_coins {coins([r for r in y if r['y']])}) | age>=24h {fmt(rate(o, lambda r: r['y']), pct=True)} (n {len(o)} coins {coins(o)} pos {coins([r for r in o if r['y']])})")

    section("Jev")
    jev_rows = [r for r in joined if r["p_drop"] is not None]
    print(f"reads with a drop answer {len(jev_rows)} coins {coins(jev_rows)} drops {sum(r['y'] for r in jev_rows):.0f} drop coins {coins([r for r in jev_rows if r['y']])}")
    print(f"coin-weighted AUC jev {fmt(w_auc([(r['p_drop'], bool(r['y']), w) for r, w in zip(jev_rows, coin_w(jev_rows))]))} "
          f"AUC -age {fmt(w_auc([(-r['age_h'], bool(r['y']), w) for r, w in zip(jev_rows, coin_w(jev_rows))]))}")
    # Brier
    ws = coin_w(jev_rows)
    base = sum(w * r["y"] for r, w in zip(jev_rows, ws)) / sum(ws)
    print(f"Brier jev {brier([r['p_drop'] for r in jev_rows], [r['y'] for r in jev_rows], ws):.3f} vs base {brier([base]*len(jev_rows), [r['y'] for r in jev_rows], ws):.3f} base rate {base:.3f}")
    # calibration
    bins = [(0, 0.2), (0.2, 0.4), (0.4, 0.6), (0.6, 1.01)]
    for a, b_ in bins:
        part = [r for r in jev_rows if a <= r["p_drop"] < b_]
        if not part:
            continue
        print(f"  said {a:.0%}-{min(b_,1):.0%}: reads {len(part)} coins {coins(part)} mean p {mean(part, lambda r: r['p_drop']):.2f} actual drop {fmt(rate(part, lambda r: r['y']), pct=True)} pos coins {coins([r for r in part if r['y']])}")
    recent = [r for r in jev_rows if r["day"] >= "2026-10-10"]
    print(f"since 10 Oct: reads {len(recent)} coins {coins(recent)} drops {sum(r['y'] for r in recent):.0f} drop coins {coins([r for r in recent if r['y']])} "
          f"AUC jev {fmt(w_auc([(r['p_drop'], bool(r['y']), w) for r, w in zip(recent, coin_w(recent))]))} "
          f"AUC -age {fmt(w_auc([(-r['age_h'], bool(r['y']), w) for r, w in zip(recent, coin_w(recent))]))}")
    # does jev add to age on a time split of jev rows?
    jtr, jte = time_split([r for r in jev_rows if model_x(r)])
    def age_jev(r):
        return [math.log1p(r["age_h"]), r["p_drop"]]
    print("time split of reads Jev answered (and that have the 3 inputs):")
    for name, fn in (("age", age_x), ("jev alone", lambda r: [r["p_drop"]]), ("age+jev", age_jev), ("3-input", model_x), ("3-input+jev", lambda r: model_x(r) + [r["p_drop"]])):
        o = fit_eval(jtr, jte, fn)
        print(f"  {name:12} {o}")
    # coin split
    print("coin split of the same Jev rows:")
    jctr, jcte = coin_split([r for r in jev_rows if model_x(r)])
    for name, fn in (("age", age_x), ("jev alone", lambda r: [r["p_drop"]]), ("age+jev", age_jev), ("3-input", model_x)):
        o = fit_eval(jctr, jcte, fn)
        print(f"  {name:12} {o}")

    section("horizon labels (outcomes), universe reads")
    for h in (6, 24, 72):
        part = [r for r in joined if f"o{h}_end" in r]
        print(f"h{h}: reads {len(part)} coins {coins(part)} "
              f"down35 {fmt(rate(part, lambda r, h=h: r[f'o{h}_dn35']), pct=True)} "
              f"down70 {fmt(rate(part, lambda r, h=h: r[f'o{h}_dn70']), pct=True)} "
              f"dead(end<=-80|min<=-90) {fmt(rate(part, lambda r, h=h: r[f'o{h}_dead']), pct=True)} "
              f"up50-before-35 {fmt(rate(part, lambda r, h=h: r[f'o{h}_up']), pct=True)} "
              f"mean end {fmt(mean(part, lambda r, h=h: r[f'o{h}_end']), pct=True)} "
              f"mean min {fmt(mean(part, lambda r, h=h: r[f'o{h}_min']), pct=True)}")
    # transfer: fit on 1h drop, the scores' AUC against 24h labels. And refit on the 24h label.
    part24 = [r for r in have_x if "o24_end" in r]
    print(f"\nreads with 3 inputs AND 24h path: {len(part24)} coins {coins(part24)}")
    # correlation of 1h drop with 24h outcomes
    d1 = [r for r in part24 if r["y"]]
    n1 = [r for r in part24 if not r["y"]]
    print(f"  if 1h-dropped ({len(d1)} reads, {coins(d1)} coins): 24h up50 {fmt(rate(d1, lambda r: r['o24_up']), pct=True)} down35 {fmt(rate(d1, lambda r: r['o24_dn35']), pct=True)} down70 {fmt(rate(d1, lambda r: r['o24_dn70']), pct=True)} dead {fmt(rate(d1, lambda r: r['o24_dead']), pct=True)} mean end {fmt(mean(d1, lambda r: r['o24_end']), pct=True)}")
    print(f"  if 1h-held    ({len(n1)} reads, {coins(n1)} coins): 24h up50 {fmt(rate(n1, lambda r: r['o24_up']), pct=True)} down35 {fmt(rate(n1, lambda r: r['o24_dn35']), pct=True)} down70 {fmt(rate(n1, lambda r: r['o24_dn70']), pct=True)} dead {fmt(rate(n1, lambda r: r['o24_dead']), pct=True)} mean end {fmt(mean(n1, lambda r: r['o24_end']), pct=True)}")
    labels = {
        "up50": "o24_up",
        "dn35": "o24_dn35",
        "dn70": "o24_dn70",
        "dead": "o24_dead",
    }
    # temporarily stash y
    print("refit age and 3-input on each 24h label, time split and coin split (only rows with a 24h path)")
    for lab, key in labels.items():
        tagged = []
        for r in part24:
            rr = dict(r)
            rr["y24"] = r[key]
            tagged.append(rr)
        for split_name, splitter in (("time", time_split), ("coin", coin_split)):
            a, b = splitter(tagged)
            # monkey: fit_eval uses ykey
            oa = fit_eval(a, b, age_x, ykey="y24")
            om = fit_eval(a, b, model_x, ykey="y24")
            print(f"  {lab:6} {split_name:4} age AUC {fmt((oa or {}).get('auc'))} (pos {(oa or {}).get('pos')} / {(oa or {}).get('n')}, pos_coins {(oa or {}).get('pos_coins')}) | 3-input AUC {fmt((om or {}).get('auc'))} (pos {(om or {}).get('pos')})")

    # age bands vs 24h
    section("age vs 24h path (the coin question), coin-weighted")
    p24 = [r for r in joined if "o24_end" in r]
    ordered = sorted(p24, key=lambda r: r["age_h"])
    if ordered:
        t = len(ordered) // 3
        print(f"cuts < {ordered[t]['age_h']:.1f}h | < {ordered[2*t]['age_h']:.1f}h  (n {len(ordered)} reads {coins(ordered)} coins)")
        for name, part in (("youngest", ordered[:t]), ("middle", ordered[t:2*t]), ("oldest", ordered[2*t:])):
            print(f"  {name:10} n {len(part):4} coins {coins(part):3} "
                  f"up50 {fmt(rate(part, lambda r: r['o24_up']), pct=True):>6} "
                  f"dn35 {fmt(rate(part, lambda r: r['o24_dn35']), pct=True):>6} "
                  f"dn70 {fmt(rate(part, lambda r: r['o24_dn70']), pct=True):>6} "
                  f"dead {fmt(rate(part, lambda r: r['o24_dead']), pct=True):>6} "
                  f"end {fmt(mean(part, lambda r: r['o24_end']), pct=True):>7} "
                  f"min {fmt(mean(part, lambda r: r['o24_min']), pct=True):>7}")
    # also 6h
    p6 = [r for r in joined if "o6_end" in r]
    ordered = sorted(p6, key=lambda r: r["age_h"])
    t = len(ordered) // 3
    print(f"6h path by age, cuts < {ordered[t]['age_h']:.1f}h | < {ordered[2*t]['age_h']:.1f}h")
    for name, part in (("youngest", ordered[:t]), ("middle", ordered[t:2*t]), ("oldest", ordered[2*t:])):
        print(f"  {name:10} n {len(part):4} coins {coins(part):3} up50 {fmt(rate(part, lambda r: r['o6_up']), pct=True):>6} dn35 {fmt(rate(part, lambda r: r['o6_dn35']), pct=True):>6} dn70 {fmt(rate(part, lambda r: r['o6_dn70']), pct=True):>6} end {fmt(mean(part, lambda r: r['o6_end']), pct=True):>7}")

    section("stables, pre-specified, first read per coin, 24h path")
    # definitions use only fields known at the read. Evaluated on earliest read of each coin so a coin counts once.
    base_rows = first_per_coin([r for r in joined if "o24_end" in r])
    defs = {
        "S1 age>=48 & h24<=-40 & |h6|<=25": lambda r: r["age_h"] >= 48 and r["h24"] is not None and r["h24"] <= -40 and r["h6"] is not None and abs(r["h6"]) <= 25,
        "S2 age>=24 & h24<=-30 & -15<=h6<=15 & bundler<=0.05": lambda r: r["age_h"] >= 24 and r["h24"] is not None and r["h24"] <= -30 and r["h6"] is not None and -15 <= r["h6"] <= 15 and r["bundler"] is not None and r["bundler"] <= 0.05,
        "S3 age>=72 & |h6|<=20 & h24<=-20": lambda r: r["age_h"] >= 72 and r["h6"] is not None and abs(r["h6"]) <= 20 and r["h24"] is not None and r["h24"] <= -20,
        "S4 age>=48 & |h6|<=20 (calm old, no dump required)": lambda r: r["age_h"] >= 48 and r["h6"] is not None and abs(r["h6"]) <= 20,
        "young age<12": lambda r: r["age_h"] < 12,
        "old age>=72": lambda r: r["age_h"] >= 72,
        "dumped h24<=-50 any age": lambda r: r["h24"] is not None and r["h24"] <= -50,
        "calm |h6|<=15 & age>=24": lambda r: r["age_h"] >= 24 and r["h6"] is not None and abs(r["h6"]) <= 15,
    }
    print(f"first reads with a 24h path: {len(base_rows)} coins")
    print(f"  base up50 {fmt(rate(base_rows, lambda r: r['o24_up']), pct=True)} dn35 {fmt(rate(base_rows, lambda r: r['o24_dn35']), pct=True)} dn70 {fmt(rate(base_rows, lambda r: r['o24_dn70']), pct=True)} dead {fmt(rate(base_rows, lambda r: r['o24_dead']), pct=True)} end {fmt(mean(base_rows, lambda r: r['o24_end']), pct=True)}")
    for name, fn in defs.items():
        hit = [r for r in base_rows if fn(r)]
        miss = [r for r in base_rows if not fn(r)]
        if len(hit) < 3:
            print(f"  {name}: only {len(hit)} coins, skip rates")
            continue
        print(f"  {name}")
        print(f"    n {len(hit)} coins | up50 {fmt(rate(hit, lambda r: r['o24_up']), pct=True)} dn35 {fmt(rate(hit, lambda r: r['o24_dn35']), pct=True)} dn70 {fmt(rate(hit, lambda r: r['o24_dn70']), pct=True)} dead {fmt(rate(hit, lambda r: r['o24_dead']), pct=True)} end {fmt(mean(hit, lambda r: r['o24_end']), pct=True)} min {fmt(mean(hit, lambda r: r['o24_min']), pct=True)}")
        print(f"    complement n {len(miss)} | up50 {fmt(rate(miss, lambda r: r['o24_up']), pct=True)} dn35 {fmt(rate(miss, lambda r: r['o24_dn35']), pct=True)} dn70 {fmt(rate(miss, lambda r: r['o24_dn70']), pct=True)} dead {fmt(rate(miss, lambda r: r['o24_dead']), pct=True)} end {fmt(mean(miss, lambda r: r['o24_end']), pct=True)}")
    # later period only, so the definition isn't scored on the days it was inspired by the tape
    late_first = [r for r in base_rows if r["day"] >= "2026-10-09"]
    print(f"same defs on first reads from 9 Oct on ({len(late_first)} coins) — a later tape, still not a locked OOS trial")
    for name, fn in defs.items():
        hit = [r for r in late_first if fn(r)]
        if len(hit) < 3:
            print(f"  {name}: {len(hit)} coins")
            continue
        print(f"  {name}: n {len(hit)} up50 {fmt(rate(hit, lambda r: r['o24_up']), pct=True)} dn70 {fmt(rate(hit, lambda r: r['o24_dn70']), pct=True)} dead {fmt(rate(hit, lambda r: r['o24_dead']), pct=True)} end {fmt(mean(hit, lambda r: r['o24_end']), pct=True)}")

    # deep-only drawdown stables
    section("deep reads with a 4d drawdown and a 24h path (chart feature, GMGN)")
    deep = first_per_coin([r for r in joined if r["drawdown"] is not None and "o24_end" in r])
    print(f"coins {len(deep)}")
    if deep:
        def stables_chart(r):
            return r["age_h"] >= 48 and r["drawdown"] >= 0.5 and r["h6"] is not None and abs(r["h6"]) <= 25
        hit = [r for r in deep if stables_chart(r)]
        print(f"  chart stables (age>=48, drawdown>=0.5, |h6|<=25): {len(hit)}")
        if len(hit) >= 3:
            print(f"    up50 {fmt(rate(hit, lambda r: r['o24_up']), pct=True)} dn70 {fmt(rate(hit, lambda r: r['o24_dn70']), pct=True)} end {fmt(mean(hit, lambda r: r['o24_end']), pct=True)}")
        # drawdown thirds
        ordered = sorted(deep, key=lambda r: r["drawdown"])
        t = max(1, len(ordered) // 3)
        for name, part in (("small dd", ordered[:t]), ("mid dd", ordered[t:2*t]), ("deep dd", ordered[2*t:])):
            print(f"  {name:8} n {len(part)} dd {part[0]['drawdown']:.2f}-{part[-1]['drawdown']:.2f} up50 {fmt(rate(part, lambda r: r['o24_up']), pct=True)} dn70 {fmt(rate(part, lambda r: r['o24_dn70']), pct=True)} dead {fmt(rate(part, lambda r: r['o24_dead']), pct=True)} end {fmt(mean(part, lambda r: r['o24_end']), pct=True)}")

    section("feature fragility: in-sample AUC vs time-split AUC, and correlation with age")
    # candidates available on many rows
    feats = [
        ("-age", lambda r: -r["age_h"] if r["age_h"] else None),
        ("buys", lambda r: r["buys"]),
        ("h6", lambda r: r["h6"]),
        ("-liq", lambda r: -r["liq"] if r["liq"] else None),
        ("mcap/liq", lambda r: (r["mcap"] / r["liq"]) if r["liq"] else None),
        ("bundler", lambda r: r["bundler"]),
        ("rug_ratio", lambda r: r["rug_ratio"]),
        ("holders", lambda r: r["holders"]),
        ("smart", lambda r: r["smart"]),
        ("top10", lambda r: r["top10"]),
        ("dev_launches", lambda r: r["dev_launches"]),
        ("dev_bundled", lambda r: r["dev_bundled"]),
        ("vol1h", lambda r: r["vol1h"]),
        ("drawdown", lambda r: r["drawdown"]),
    ]
    tr_all, te_all = time_split(joined)
    for name, fn in feats:
        ins = [(fn(r), bool(r["y"]), w) for r, w in zip(joined, coin_w(joined)) if fn(r) is not None]
        # coverage
        cov = [r for r in joined if fn(r) is not None]
        # time split AUC using the raw feature as the score (direction as stored; AUC>0.5 means higher => drop)
        te_f = [r for r in te_all if fn(r) is not None]
        tr_f = [r for r in tr_all if fn(r) is not None]
        auc_te = w_auc([(fn(r), bool(r["y"]), w) for r, w in zip(te_f, coin_w(te_f))]) if te_f else None
        auc_in = w_auc(ins) if ins else None
        # residual: within age quartile, does the feature still rank? report AUC of feature inside oldest half and youngest half
        young = [r for r in cov if r["age_h"] < 24]
        old = [r for r in cov if r["age_h"] >= 48]
        auc_y = w_auc([(fn(r), bool(r["y"]), w) for r, w in zip(young, coin_w(young))]) if len(young) >= 30 else None
        auc_o = w_auc([(fn(r), bool(r["y"]), w) for r, w in zip(old, coin_w(old))]) if len(old) >= 30 else None
        pos_c = coins([r for r in cov if r["y"]])
        print(f"  {name:14} cov {len(cov):4} reads {coins(cov):3} coins pos_coins {pos_c:3} | in-sample AUC {fmt(auc_in)} | time-test AUC {fmt(auc_te)} n {len(te_f)} pos {sum(r['y'] for r in te_f):.0f} | AUC inside age<24 {fmt(auc_y)} | age>=48 {fmt(auc_o)}")

    section("power")
    pos_c = coins([r for r in joined if r["y"]])
    neg_c = coins(joined) - pos_c  # not exact if a coin both drops and doesn't; use drop-coin set
    # a coin that dropped on any read
    drop_coins = {r["mint"] for r in joined if r["y"]}
    never = {r["mint"] for r in joined if r["mint"] not in drop_coins}
    print(f"drop coins {len(drop_coins)} never-dropped coins {len(never)} (a coin with mixed reads counts as a drop coin)")
    # coin-level label: earliest read
    one = first_per_coin(joined)
    one_pos = sum(r["y"] for r in one)
    print(f"earliest read per coin: {len(one)} coins, {one_pos:.0f} dropped ({one_pos/len(one):.1%})")
    auc_age_coins = w_auc([(-r["age_h"], bool(r["y"]), 1.0) for r in one])
    se = hanley_se(auc_age_coins or 0.5, int(one_pos), len(one) - int(one_pos))
    print(f"earliest-read AUC of -age {fmt(auc_age_coins)} Hanley SE {fmt(se, 3)} (treats coins as independent)")
    for target, prev in ((0.60, 0.16), (0.65, 0.16), (0.70, 0.16), (0.65, 0.08)):
        print(f"  coins to separate AUC {target} from 0.50 at ~80% power, prevalence {prev:.0%}: {n_for_auc(target, prev)}")
    print(f"two-sample coins per arm to detect 12% -> 22% up50 rate: {two_sample_n(0.22, 0.12)}")
    print(f"two-sample coins per arm to detect 16% -> 8% drop rate: {two_sample_n(0.08, 0.16)}")
    print(f"20 calls, observed 4/20 = 20% vs a 12% base: 95% Wilson roughly wide; a rule cannot be retired at n=20")
    # wilson
    def wilson(k, n, z=1.96):
        ph = k / n
        den = 1 + z*z/n
        centre = (ph + z*z/(2*n)) / den
        half = z * math.sqrt(ph*(1-ph)/n + z*z/(4*n*n)) / den
        return centre - half, centre + half
    print(f"  Wilson 95% for 4/20: {wilson(4,20)}")
    print(f"  Wilson 95% for 2/20: {wilson(2,20)}")
    print(f"  Wilson 95% for 8/20: {wilson(8,20)}")
    # events per input
    print(f"rule of thumb ~10 events/input: 49 drop coins support ~5 inputs, 14 time-split test drops support ~1. The 3-input model is already past the test set.")

    section("held and base screens")
    hs = json.loads((data / "held-scores.json").read_text())
    for list_name in ("held", "base"):
        S = [v for v in hs.values() if v.get("status") == "ok" and (v.get("list") or "held") == list_name]
        print(f"{list_name}: scored rows {len(S)}")
        for conf in (True, False):
            L = [x for x in S if bool(x.get("confirmed")) == conf]
            # coin weight
            per = Counter(x["mint"] for x in L)
            if not L:
                print(f"  confirmed={conf}: 0")
                continue
            W = sum(1 / per[x["mint"]] for x in L)
            up = sum((1 / per[x["mint"]]) * (1 if x.get("up_first") else 0) for x in L) / W
            end = sum((1 / per[x["mint"]]) * num(x.get("ret_24h")) for x in L) / W
            print(f"  confirmed={conf}: rows {len(L)} coins {len(per)} up50 {up:.1%} mean 24h {end:.1%}")
        # coin-level fisher-ish: one row per coin, confirmed if any confirmed
        byc = {}
        for x in S:
            byc.setdefault(x["mint"], []).append(x)
        # use earliest file's row
        cell = Counter()
        for mint, xs in byc.items():
            xs.sort(key=lambda z: z.get("list", ""))
            x = xs[0]
            cell[(bool(x.get("confirmed")), bool(x.get("up_first")))] += 1
        print(f"  one row/coin (first list row): {dict(cell)}")

    section("calls ledger")
    calls = json.loads((data / "calls.json").read_text())
    print(f"calls {len(calls)}")
    cdays = Counter(__import__("datetime").datetime.utcfromtimestamp(c["at"]).strftime("%Y-%m-%d %H:%M")[:10] for c in calls)
    print("  days", dict(cdays))
    print("  actions", Counter(c["action"] for c in calls))
    print("  grades", Counter(c["grade"] for c in calls))
    with24 = 0
    for c in calls:
        o = outcomes.get(f"call:{c['id']}")
        if o and o.get("h24"):
            with24 += 1
    print(f"  calls with a 24h outcome in outcomes.json: {with24}")

    section("owner coin reads (files with a single spot and no screen)")
    owner = []
    for f in sorted(p.name for p in data.iterdir() if FILE_RE.match(p.name)):
        arr = json.loads((data / f).read_text())
        if not isinstance(arr, list):
            continue
        kinds = Counter(x.get("kind") for x in arr)
        if kinds.get("screen"):
            continue
        spots = [x for x in arr if x.get("kind") == "spot"]
        if len(spots) != 1:
            continue
        d = spots[0]["dossier"]
        key = f"{f}:{d.get('mint')}"
        sc = scores.get(key) or {}
        o = outcomes.get(key) or {}
        owner.append({
            "f": f, "sym": d.get("symbol"), "mint": d.get("mint"), "age": num(d.get("age_hours")),
            "mcap": num(d.get("mcap_usd")), "min1h": sc.get("min_ret"), "drop": (sc.get("min_ret") is not None and sc.get("min_ret") <= -DROP),
            "h24_end": (o.get("h24") or {}).get("end"), "h24_min": (o.get("h24") or {}).get("min"),
            "h72_end": (o.get("h72") or {}).get("end"), "h72_min": (o.get("h72") or {}).get("min"),
            "dead24": (o.get("h24") or {}).get("min") is not None and (o.get("h24") or {}).get("min") <= -0.8,
        })
    print(f"single-spot files {len(owner)}")
    for r in owner:
        print(f"  {r['f']} {str(r['sym'])[:12]:12} age {r['age']:8.1f}h mcap {r['mcap']:.0f} 1h min {r['min1h']} 24h end {r['h24_end']} min {r['h24_min']} 72h end {r['h72_end']} min {r['h72_min']}")
    dead = [r for r in owner if r["dead24"] or (r["h72_min"] is not None and r["h72_min"] <= -0.8) or (r["h24_min"] is not None and r["h24_min"] <= -0.9)]
    print(f"near-zero within 24h (min<=-80% or similar): {len(dead)}")
    young_dead = [r for r in dead if r["age"] < 27]
    print(f"  of those, age<27h: {len(young_dead)} / {len(dead)}")

    section("LP outcomes, pool-weighted")
    lp = json.loads((data / "lp-outcomes.json").read_text())
    L = [v for v in lp.values() if v.get("status") == "ok" and v.get("h6") and v.get("h24")]
    print(f"ok with 6h and 24h: {len(L)} reads, {len({x['address'] for x in L})} pools")

    def pool_w(rows):
        per = Counter(r["address"] for r in rows)
        return [1 / per[r["address"]] for r in rows]

    def wmean(rows, fn):
        ws = pool_w(rows)
        return sum(w * fn(r) for r, w in zip(rows, ws)) / sum(ws)

    def pool_ci(rows, fn, n=800, seed=3):
        pools = list({r["address"] for r in rows})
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

    def pnl(r, h, strat):
        if strat == "nothing":
            return 0.0
        if strat == "hold":
            return num(r[f"h{h}"]["hold"])
        return num(r[f"h{h}"][strat]["pnl"])

    for h in (6, 24):
        print(f"\n{h}h")
        for s in ("sol_below", "token_above", "hold"):
            m = wmean(L, lambda r, h=h, s=s: pnl(r, h, s))
            win = wmean(L, lambda r, h=h, s=s: 1.0 if pnl(r, h, s) > 0 else 0.0)
            lo, hi = pool_ci(L, lambda r, h=h, s=s: pnl(r, h, s))
            extra = ""
            if s != "hold":
                extra = f" pos {wmean(L, lambda r, h=h, s=s: num(r[f'h{h}'][s]['position'])):.3f} fees {wmean(L, lambda r, h=h, s=s: num(r[f'h{h}'][s]['fees'])):.3f}"
            print(f"  {s:14} mean {m:+.3f} [{lo:+.3f},{hi:+.3f}] win {win:.1%}{extra}")
        # breakeven multiple
        pos = wmean(L, lambda r, h=h: num(r[f"h{h}"]["sol_below"]["position"]))
        fees = wmean(L, lambda r, h=h: num(r[f"h{h}"]["sol_below"]["fees"]))
        print(f"  SOL-below breakeven fee multiple vs pool-average: {-pos/fees if fees else None:.2f}x (position {pos:+.3f}, fees {fees:+.3f})")

    # pre-specified LP rules. Medians from earliest 60% of POOLS, scored on later pools. One strategy: SOL-below or nothing.
    pools_first = {}
    for r in L:
        if r["address"] not in pools_first or r["read_at"] < pools_first[r["address"]]:
            pools_first[r["address"]] = r["read_at"]
    ordered_pools = sorted(pools_first, key=lambda a: pools_first[a])
    cut = int(len(ordered_pools) * 0.6)
    train_p, test_p = set(ordered_pools[:cut]), set(ordered_pools[cut:])
    train_rows = [r for r in L if r["address"] in train_p]
    test_rows = [r for r in L if r["address"] in test_p]
    print(f"\npool split by first-read time: train pools {len(train_p)} reads {len(train_rows)} | test pools {len(test_p)} reads {len(test_rows)}")
    # also a pure time split of reads for comparison with the published backtest
    Lt = sorted(L, key=lambda r: r["read_at"])
    cut_r = int(len(Lt) * 0.6)
    test_addrs = {r["address"] for r in Lt[cut_r:]}
    train_addrs = {r["address"] for r in Lt[:cut_r]}
    print(f"read time split: train {cut_r} test {len(Lt) - cut_r} test pools {len(test_addrs)} of which already in train {len(test_addrs & train_addrs)}")

    def med(rows, key):
        xs = sorted(num((r.get("features") or {}).get(key)) for r in rows if (r.get("features") or {}).get(key) is not None)
        return xs[len(xs)//2] if xs else None

    def feat(r, k):
        v = (r.get("features") or {}).get(k)
        return None if v is None else num(v)

    age_med = med(train_rows, "age_h")
    fee_med = med(train_rows, "fee_tvl_1h")
    range_med = med(train_rows, "range_6h")
    dd_med = med(train_rows, "drawdown_4d")
    print(f"train medians: age {age_med} fee/tvl 1h {fee_med} range6h {range_med} dd4d {dd_med}")

    rules_lp = {
        "always SOL-below": lambda r: True,
        "always nothing": lambda r: False,
        "always hold": None,  # special
        "age>=48 and fee<=train median and range<=train median": lambda r: (feat(r, "age_h") or 0) >= 48 and feat(r, "fee_tvl_1h") is not None and feat(r, "fee_tvl_1h") <= fee_med and feat(r, "range_6h") is not None and feat(r, "range_6h") <= range_med,
        "age>=96 and fee<=train median": lambda r: (feat(r, "age_h") or 0) >= 96 and feat(r, "fee_tvl_1h") is not None and feat(r, "fee_tvl_1h") <= fee_med,
        "fee top third excluded (fee<=train 66th)": None,
    }
    # 66th percentile of fee on train
    fees_tr = sorted(feat(r, "fee_tvl_1h") for r in train_rows if feat(r, "fee_tvl_1h") is not None)
    fee66 = fees_tr[int(len(fees_tr) * 0.66)] if fees_tr else None
    rules_lp["fee<=train 66th pct (skip the hottest)"] = lambda r, fee66=fee66: feat(r, "fee_tvl_1h") is not None and feat(r, "fee_tvl_1h") <= fee66

    def report_rule(name, rows, choose_sol):
        # choose_sol True => sol_below else nothing. For hold, pass a sentinel.
        if not rows:
            print(f"  {name}: no rows")
            return
        def f(r, h=6):
            return pnl(r, h, "sol_below") if choose_sol(r) else 0.0
        def f24(r):
            return pnl(r, 24, "sol_below") if choose_sol(r) else 0.0
        fired = [r for r in rows if choose_sol(r)]
        m6, m24 = wmean(rows, f), wmean(rows, f24)
        lo, hi = pool_ci(rows, f) if len({r['address'] for r in rows}) >= 8 else (None, None)
        print(f"  {name}")
        print(f"    fires on {len(fired)}/{len(rows)} reads, {len({r['address'] for r in fired})} pools | 6h {m6:+.3f} [{lo if lo is not None else float('nan'):+.3f},{hi if hi is not None else float('nan'):+.3f}] | 24h {m24:+.3f} | always-SOL on same rows 6h {wmean(rows, lambda r: pnl(r,6,'sol_below')):+.3f} 24h {wmean(rows, lambda r: pnl(r,24,'sol_below')):+.3f}")

    print("-- scored on LATER pools (pool was not in the train half)")
    for name, fn in rules_lp.items():
        if fn is None:
            continue
        report_rule(name, test_rows, fn)
    # hold
    print(f"  always hold on later pools: 6h {wmean(test_rows, lambda r: pnl(r,6,'hold')):+.3f} 24h {wmean(test_rows, lambda r: pnl(r,24,'hold')):+.3f}")

    # Jev
    mapped = {"bid_ask_sol_below": "sol_below", "token_side_above": "token_above", "skip": "nothing"}
    J = [r for r in L if r.get("jev_setup") in mapped]
    print(f"\nJev setup calls: {len(J)} reads, {len({r['address'] for r in J})} pools, choices {Counter(r['jev_setup'] for r in J)}")
    def jev_pnl(r, h):
        s = mapped[r["jev_setup"]]
        return pnl(r, h, s)
    for h in (6, 24):
        print(f"  {h}h follow Jev {wmean(J, lambda r, h=h: jev_pnl(r, h)):+.3f} | always SOL {wmean(J, lambda r, h=h: pnl(r,h,'sol_below')):+.3f} | always nothing 0 | always hold {wmean(J, lambda r, h=h: pnl(r,h,'hold')):+.3f}")
    # Jev on later pools only
    Jt = [r for r in J if r["address"] in test_p]
    if len({r["address"] for r in Jt}) >= 8:
        print(f"  later pools only ({len(Jt)} reads, {len({r['address'] for r in Jt})} pools): 6h Jev {wmean(Jt, lambda r: jev_pnl(r,6)):+.3f} vs SOL {wmean(Jt, lambda r: pnl(r,6,'sol_below')):+.3f}")

    # where SOL-below is least bad: pre-specified calm old, report the train half too but mark it in-sample
    print("\nSOL-below by pre-specified condition, ALL pools (descriptive, not a rule to adopt)")
    conds = {
        "age>=96": lambda r: (feat(r, "age_h") or 0) >= 96,
        "age<24": lambda r: (feat(r, "age_h") or 99) < 24,
        "fee/tvl 1h >= 2": lambda r: (feat(r, "fee_tvl_1h") or 0) >= 2,
        "fee/tvl 1h < 0.5": lambda r: feat(r, "fee_tvl_1h") is not None and feat(r, "fee_tvl_1h") < 0.5,
        "range_6h < 0.3": lambda r: feat(r, "range_6h") is not None and feat(r, "range_6h") < 0.3,
        "drawdown_4d < 0.15": lambda r: feat(r, "drawdown_4d") is not None and feat(r, "drawdown_4d") < 0.15,
        "age>=96 & fee<0.5 & range<0.4": lambda r: (feat(r, "age_h") or 0) >= 96 and feat(r, "fee_tvl_1h") is not None and feat(r, "fee_tvl_1h") < 0.5 and feat(r, "range_6h") is not None and feat(r, "range_6h") < 0.4,
    }
    for name, fn in conds.items():
        part = [r for r in L if fn(r)]
        if len({r["address"] for r in part}) < 5:
            print(f"  {name}: pools {len({r['address'] for r in part})} (too few)")
            continue
        m = wmean(part, lambda r: pnl(r, 6, "sol_below"))
        m24 = wmean(part, lambda r: pnl(r, 24, "sol_below"))
        win = wmean(part, lambda r: 1 if pnl(r, 6, "sol_below") > 0 else 0)
        fees = wmean(part, lambda r: num(r["h6"]["sol_below"]["fees"]))
        pos = wmean(part, lambda r: num(r["h6"]["sol_below"]["position"]))
        lo, hi = pool_ci(part, lambda r: pnl(r, 6, "sol_below"))
        print(f"  {name:40} pools {len({r['address'] for r in part}):3} reads {len(part):3} 6h {m:+.3f} [{lo:+.3f},{hi:+.3f}] win {win:.0%} fees {fees:+.3f} pos {pos:+.3f} | 24h {m24:+.3f}")

    section("launch_forensics coverage by day (isitbundled is new)")
    for d in sorted(by_day):
        part = by_day[d]
        n = sum(1 for r in part if r["dev_launches"] is not None)
        print(f"  {d} dev_launches present {n}/{len(part)}")

    section("reproduce the published 481-read drop model (earliest reads by time)")
    # drop-model.json was fit at 17:37 on 481 reads; track.json later has 581.
    # The 60/40 cut of those 481 is the published test: 193 reads, 14 drops, AUC 0.897968.
    early = sorted(have_x, key=lambda r: r["read_at"])[:481]
    tr481, te481 = early[: int(0.6 * len(early))], early[int(0.6 * len(early)) :]
    def _age_x(r):
        return [math.log1p(r["age_h"])] if r["age_h"] > 0 else None
    o_age = fit_eval(tr481, te481, _age_x)
    o_m = fit_eval(tr481, te481, model_x)
    print(f"train {len(tr481)} {tr481[-1]['day']} test {len(te481)} drops {sum(r['y'] for r in te481):.0f} {te481[0]['day']}..{te481[-1]['day']}")
    print(f"  age AUC {o_age['auc']:.6f} Brier {o_age['brier']:.3f} vs base {o_age['brier_base']:.3f}")
    print(f"  3-input AUC {o_m['auc']:.6f} Brier {o_m['brier']:.3f} vs base {o_m['brier_base']:.3f} coef {['%.3f'%c for c in o_m['coef']]}")
    # scores for the bootstrap, fixed fit
    def _sc(fn):
        packed = [(r, fn(r)) for r in tr481]
        w = coin_w([r for r, _ in packed])
        m = fit_logit([x for _, x in packed], [r["y"] for r, _ in packed], w)
        return [model_p(m, fn(r)) for r in te481]
    boot481 = boot_auc_diff(te481, _sc(model_x), _sc(_age_x), n=400, seed=3)
    print(f"  bootstrap AUC(3-input)-AUC(age) on that test: {boot481}")

    section("24h end by age, FIRST read per coin (median, so one winner cannot set the mean)")
    one24 = first_per_coin([r for r in joined if "o24_end" in r])
    for a, b in ((0, 6), (6, 12), (12, 24), (24, 72), (72, 100000)):
        part = [r for r in one24 if a <= r["age_h"] < b]
        if len(part) < 5:
            print(f"  {a}-{b}h n {len(part)}")
            continue
        ends = sorted(r["o24_end"] for r in part)
        med = ends[len(ends) // 2]
        top = max(part, key=lambda r: r["o24_end"])
        rest = [r for r in part if r is not top]
        print(f"  {a:3}-{b:<6}h n {len(part):3} median {med:+.1%} mean {sum(r['o24_end'] for r in part)/len(part):+.1%} "
              f"up50 {sum(r['o24_up'] for r in part)/len(part):.0%} dn70 {sum(r['o24_dn70'] for r in part)/len(part):.0%} "
              f"without {top['symbol']} ({top['o24_end']:+.0%}) mean {sum(r['o24_end'] for r in rest)/len(rest):+.1%}")

    section("power / events summary numbers for the report")
    print("done")


if __name__ == "__main__":
    main()
