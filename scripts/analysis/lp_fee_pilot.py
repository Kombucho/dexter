#!/usr/bin/env python3
"""Pilot: realized DLMM fees for the committed top-LP wallets.

Public Meteora data API only (https://dlmm.datapi.meteora.ag). No wallet keys,
no orders, no Helius, no getProgramAccounts. Prints aggregates. Wallet addresses
stay in src/dexter/lp/top_lps.json and are not reprinted.

This is not a fee-capture multiple. Pool fee/TVL from /pools is the current
window, not the window the position was open, so dividing by it is invalid.
What this prints is hold time, width, fee/deposit and PnL/deposit.
"""
from __future__ import annotations

import json
import time
import urllib.request
from pathlib import Path

API = "https://dlmm.datapi.meteora.ag"
WSOL = "So11111111111111111111111111111111111111112"


def get(url: str):
    req = urllib.request.Request(url, headers={"User-Agent": "dexter-analysis"})
    with urllib.request.urlopen(req, timeout=25) as r:
        return json.loads(r.read().decode())


def num(v) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


def main():
    wallets = json.loads(Path("src/dexter/lp/top_lps.json").read_text())["wallets"][:4]
    pools = []
    for i, w in enumerate(wallets):
        j = get(f"{API}/portfolio?user={w}&days_back=30&page=1&page_size=50")
        time.sleep(0.12)
        for p in j.get("pools") or []:
            if p.get("tokenYMint") != WSOL:
                continue
            dep = num(p.get("totalDepositSol"))
            if dep < 0.5:
                continue
            dx, dy = num(p.get("totalDepositTokenXSol")), num(p.get("totalDepositTokenYSol"))
            pools.append({
                "i": i, "w": w, "pool": p["poolAddress"], "sym": p.get("tokenX"),
                "dep": dep, "fee": num(p.get("totalFeeSol")), "pnl": num(p.get("pnlSol")),
                "sol_share": dy / (dx + dy) if dx + dy else None,
            })
    sol = [p for p in pools if p["sol_share"] is not None and p["sol_share"] >= 0.8]
    dep, fee, pnl = sum(p["dep"] for p in sol), sum(p["fee"] for p in sol), sum(p["pnl"] for p in sol)
    print(f"page-1 SOL-quoted pools from 4 top-LP wallets: {len(pools)}")
    print(f"  of which deposits were >=80% SOL: {len(sol)}")
    print(f"  cumulative fee/deposit {fee / dep:.4f}  cumulative pnl/deposit {pnl / dep:.4f}")
    print(f"  equal-weight mean fee/deposit {sum(p['fee']/p['dep'] for p in sol)/len(sol):.4f}")
    print(f"  equal-weight mean pnl/deposit {sum(p['pnl']/p['dep'] for p in sol)/len(sol):.4f}")
    print("  (cumulative deposits recount capital that was withdrawn and put back in; not a 6h yield)")

    # five SOL-sided pools, first page of closed positions each
    sol.sort(key=lambda p: -p["dep"])
    pos = []
    for p in sol[:5]:
        j = get(f"{API}/positions/{p['pool']}/pnl?user={p['w']}&status=closed&page=1&page_size=15")
        time.sleep(0.12)
        for x in j.get("positions") or []:
            fees = x.get("allTimeFees") or {}
            deps = x.get("allTimeDeposits") or {}
            fee_sol = num((fees.get("total") or {}).get("sol"))
            dep_sol = num((deps.get("total") or {}).get("sol"))
            opened, closed = num(x.get("createdAt")), num(x.get("closedAt"))
            hold = (closed - opened) / 3600 if opened and closed and closed > opened else None
            bins = (num(x.get("upperBinId")) - num(x.get("lowerBinId")) + 1) if x.get("upperBinId") is not None else None
            dep_x = num((deps.get("tokenX") or {}).get("amountSol"))
            if dep_sol > 0.05 and hold and dep_x == 0:
                pos.append({"hold": hold, "bins": bins, "dep": dep_sol, "fee": fee_sol, "pnl": num(x.get("pnlSol"))})
    print(f"closed SOL-only positions (token-X deposit 0) on 5 of those pools, first page: {len(pos)}")
    if not pos:
        return
    holds = sorted(p["hold"] for p in pos)
    bins = sorted(p["bins"] for p in pos if p["bins"])
    yld = sorted((p["fee"] / p["dep"]) / (p["hold"] / 24) for p in pos)
    pnls = sorted(p["pnl"] / p["dep"] for p in pos)
    def q(xs, f):
        return xs[min(len(xs) - 1, int(f * (len(xs) - 1)))]
    print(f"  hold hours: median {q(holds, 0.5):.2f}  p25 {q(holds, 0.25):.2f}  p75 {q(holds, 0.75):.2f}")
    print(f"  bins: median {q(bins, 0.5):.0f}")
    print(f"  fee/deposit per 24h held: median {q(yld, 0.5):.4f}  p25 {q(yld, 0.25):.4f}  p75 {q(yld, 0.75):.4f}")
    print(f"  pnl/deposit: median {q(pnls, 0.5):+.4f}  mean {sum(pnls)/len(pnls):+.4f}")
    print("  not a capture multiple: that needs the pool's fee/TVL over the same open-to-close window")


if __name__ == "__main__":
    main()
