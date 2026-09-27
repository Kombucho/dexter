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
