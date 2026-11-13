# Dexter

Personal quant for Hyperliquid stock perps (HIP-3, mostly the `xyz` dex from trade.xyz).

The memecoin and Solana version lives on the `archive/memecoin` branch and isn't maintained.

## Daily routine

1. `python3 scripts/hl-stocks/scan.py` scores every liquid stock perp on weekly, daily and 4h Ichimoku (9/26/52) and writes `data/hl-stocks/scan.json`.
2. `python3 scripts/hl-stocks/rank.py` prints the ranking.
3. Shortlist, then run the X agent for sentiment, then combine the two into calls.
4. Save the calls as `scripts/hl-stocks/picks-YYYY-MM-DD.json` and grade them a week later.

No API keys are needed: Hyperliquid's info API and Yahoo's chart API are both public.
