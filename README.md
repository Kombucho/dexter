# Agent Dexter

Finds coins being loaded before they pump. Thesis: whoever plans a pump takes supply through wallets
first. Karma answers "who will hurt you on this coin" when you ask. Dexter watches the whole launch
stream and asks "who is loading right now, and have we seen them load before?"

## Loop

1. **Stream** (free): every pump.fun launch and graduation from PumpPortal, DexScreener boosts/profiles.
2. **Observe** (near-free): price every live bonding curve off-chain, 100 per keyless call. Trigger a read
   when a coin takes ≥20 SOL in its first hour, graduates, is dev-heavy, or someone pays DexScreener.
3. **Read** (~40-70 Helius calls): true top holders, Karma's entry lens (snipers, born-to-buy, routed-in),
   funder clusters, clockwork-entry check, and the cohort memory (did these wallets load a coin that ran?).
4. **Follow** (cheap): every 5 min, how much the cohort still holds and the price. Holding while quiet =
   still loading; shrinking = distributing.
5. **Grade**: outcomes at 1/6/24/72h. `stats` prints hit rate (peak ≥3x) and rug rate by verdict vs all reads.

The score is a prior. The ledger decides.

## Run

```
npm run hunt            # the loop (logs to stdout)
npm run read <mint>     # one read now
npm run board           # last 72h of reads, cohort and price since
npm run dash            # localhost:4747, reads with CA + pump.fun/dex/gmgn links, scoreboard, agent log
npm run stats           # does any verdict beat the base rate?
npm run sync-karma      # re-vendor Karma's lenses into src/karma (never edit src/karma by hand)
```

Env: `.env.local` with `HELIUS_API_KEY` (required). Optional `PUMPPORTAL_API_KEY` (funded 0.02 SOL,
unlocks per-coin trade streams), `DEXTER_READS_PER_HOUR` (default 20, the free-tier budget).

pump.fun's own API geo-blocks this machine, so nothing here depends on it; curves are read on-chain.

## Upside (shadow)

Question, also `upside_60m` on the Jev rubric: does the coin rise +30% before it falls -20%, within 60 minutes of the signal? The label uses trade prices, or a 1-minute trade-weighted series built from them. A wick high is not a hit. Both barriers printing in the same minute is a loss. The row stores time-to-hit, MFE, MAE, and the end-of-hour multiple. One t0 per coin per trigger (the earliest). The eval prints median end-of-hour multiple of the picks next to AUC.

`npm run hunt` records a shadow signal when a read finishes. It does not trade. Then:

```
npm run upside:collect   # features at t0, rules score, Jev P(upside) if JEV_API_KEY is set
npm run upside:grade     # after 60 minutes: label from that coin's trades/candles, rugs included
npm run upside:train     # 60/20/20 by launch time; threshold on validation; live only if test confirms
npm run upside:eval      # rules vs Jev vs hold on the test slice (add `rules` to judge the rules policy)
npm test                 # label, fill, threshold/kill-switch, three-way eval
```

Coins are split 60/20/20 by launch time. The threshold is the validation bar that meets `UPSIDE_TARGET_HIT` (default 0.45) with at least `UPSIDE_MIN_PICKS` (default 20) picks. It is saved only if the test slice confirms that hit rate. After that, shadow picks pause when the last 20 resolved selections (minimum 10) fall below the target. Scoring continues while paused, and a paused coin is still labeled from its own path so a rug counts and the switch can reopen.

The entry is the first trade at or after the signal plus a delay. No trade within 30 seconds is unpriceable. The eval sweeps delays 0/30/60/120s and reports the share that printed. Cost is the pool fee (`UPSIDE_FEE_BPS`, default 100), `UPSIDE_PRIORITY_FEE_SOL`, and constant-product slippage on the curve reserves captured at the signal (`UPSIDE_TRADE_SOL`, default 0.5). Missing reserves are not given a made-up slippage, and an uncosted print is not a take.

Jev is asked one question. Score questions need more than two anchors. The probability Jev returns cannot open a shadow take until a calibration check passes (at least 30 resolved, Brier skill above 0, bucket gap at most 0.15). This path never sends an order. The existing dump and loading models are unchanged; the dump percentile is only a gate feature (fixed cutoff, not fit on the test window).

Env besides the hunt keys: `JEV_API_KEY` (optional). `DEXTER_X_POSTS_JSONL` (optional) is the X/CA-post source — Dexter has no X firehose, and pump.fun callouts are positions rather than post text. `UPSIDE_TARGET_HIT`, `UPSIDE_MIN_PICKS`, `UPSIDE_TRADE_SOL`, `UPSIDE_PRIORITY_FEE_SOL`, `UPSIDE_FEE_BPS`.

Sources that may not answer, and what happens: pump.fun's API is not called (this host is geo-blocked; curves are read on-chain). Jupiter's token search (`lite-api.jup.ag/tokens/v2/search`) answered from this host: `organicScore`, `audit.mintAuthorityDisabled`, and `audit.freezeAuthorityDisabled` are read. `audit.isSus` was omitted on the tokens checked, so a missing flag stays null and is not treated as clean or as flagged. A failed Jupiter call leaves the whole audit null. GeckoTerminal answered for pool lookup; if a later grade call fails, the hour stays unresolved and the next `upside:grade` retries. A coin Gecko says has no pool is a rug, not a skip. The dump score is attached only when the signal is still fresh and GMGN answers. Bot cutoffs (8 trades, median gap ≤ 2s) and the dump gate (percentile ≥ 90 fails) are constants.
