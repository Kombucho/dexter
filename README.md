# Dexter

Personal quant for Hyperliquid stock perps (HIP-3, mostly the `xyz` dex from trade.xyz).

The memecoin and Solana version lives on the `archive/memecoin` branch and isn't maintained.

## Daily routine

1. `python3 scripts/hl-stocks/scan.py` scores every liquid stock perp on weekly, daily and 4h Ichimoku (9/26/52) and writes `data/hl-stocks/scan.json`.
2. `python3 scripts/hl-stocks/rank.py` prints the ranking with live funding (%/yr, + = longs pay). `CROWDED` means over 20%/yr, so size down or wait. `long@io-6` means another venue charges less for the same long.
3. Shortlist with `playbook.py` (setups, entry/stop/exit); it ends with a ready-to-paste catalysts prompt for the X agent (also saved to data/hl-stocks/x-prompt-DATE.md). Run the X agent on it, then combine the two into calls.
4. Save the calls as `scripts/hl-stocks/picks-YYYY-MM-DD.json` and grade them a week later.

## Rules from the backtests (13 Nov 2026)

- The Ichimoku score has no proven edge over 10 years. Treat it as a filter, and grade it weekly.
- Put stops under moving-average clusters (`data/hl-stocks/levels.json`), not on them.
- Funding is a holding cost: a 30%/yr long held for two weeks costs about 1.2%.
- Weekend perp prices are fair (they price the Monday open), so don't fade them.

No API keys are needed: Hyperliquid's info API and Yahoo's chart API are both public.
