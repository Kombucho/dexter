"""
Rank the wallets the copy trader follows (lp/copy.ts reads src/dexter/lp/copy_wallets.json).

Fast memecoin LPs only: SOL-quoted, not majors/LSTs, held <= 3h, >= 0.2 SOL. A wallet qualifies with >= 20 such
positions in the last WINDOW days, >= 5 in the last 7 days (still active), and a median hold >= 6 min (a copy
detected ~30 s late still overlaps most of the hold). Ranked by mean ROI per position (clipped at +500%).
Persistence check (29 Sep 2026): the top fifth ranked before 15 Sep made +1.4%/position after vs +0.2% middle,
-0.4% bottom; 17 of the top 20 stayed positive.

usage: uv run --with pandas python src/dexter/lab/copyrank.py
"""
import json, os, time
import pandas as pd

WINDOW, TOP = 21, 20
MAJORS = {"JitoSOL", "USDC", "USDT", "JUP", "cbBTC", "mSOL", "bSOL", "jupSOL", "WBTC", "ETH", "INF", "SOL"}
d = pd.read_json(os.path.join("data", "lp", "positions.jsonl"), lines=True)
d = d[d.closed.notna() & (d.dep_sol > 0.2) & (d.hold_h <= 3) & ~d.symbol.isin(MAJORS)]
end = d.closed.max()
d = d[d.opened >= end - WINDOW * 86400]
d["roi"] = (d.pnl_sol / d.dep_sol).clip(-1, 5)
g = d.groupby("owner").agg(n=("roi", "size"), roi=("roi", "mean"), win=("roi", lambda x: (x > 0).mean()), hold_h=("hold_h", "median"), bins=("bins", "median"), dep=("dep_sol", "median"),
                           recent=("opened", lambda x: (x >= end - 7 * 86400).sum()))
g = g[(g.n >= 20) & (g.recent >= 5) & (g.hold_h >= 0.1)].sort_values("roi", ascending=False).head(TOP)
print(g.round(4).to_string())
json.dump({"ranked": time.strftime("%Y-%m-%d"), "harvest_until": time.strftime("%Y-%m-%d %H:%M", time.gmtime(end)), "window_days": WINDOW,
           "wallets": [{"owner": o, **{k: round(float(v), 4) for k, v in r.items()}} for o, r in g.iterrows()]},
          open(os.path.join("src", "dexter", "lp", "copy_wallets.json"), "w"), indent=1)
