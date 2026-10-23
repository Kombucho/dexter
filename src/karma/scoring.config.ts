/**
 * Karma scoring thresholds (PRD §5).
 * Every number that shapes a label or a grade lives here so Phase 1 validation
 * can tune them without touching engine code. Aggregates use the median, never the mean.
 */
export const SCORING = {
  version: "v1-defaults",

  // §5.1 lookback: last 90 days OR last 30 distinct tokens, whichever is smaller
  lookbackDays: 90,
  lookbackMaxTokens: 30,
  // A token needs 24h of post-entry history before it can be scored (copy_return_24h)
  settleSeconds: 24 * 3600,
  // After 30 tokens are found, keep scanning back at least this far to catch their earlier buys...
  minExtraScanSeconds: 3600,
  // ...and at most this far, even if some positions still look unbalanced
  maxExtraScanSeconds: 48 * 3600,
  // Hard cap on transactions fetched per wallet, so a bot-like wallet can't blow the credit budget
  maxTxScan: 6000,

  // §5.2 reconstruction
  fullyExitedFraction: 0.9,
  // A SOL leg smaller than this is a transfer/airdrop, not a swap
  minSwapSol: 0.001,
  // Sold more than bought × this means the buys happened before the lookback window
  soldMoreThanBoughtTolerance: 1.02,

  // §5.3 follower simulation
  copyLatencySeconds: 120,
  // Window for peak_price_after_entry / copy_peak_multiple (PRD leaves it open; 24h matches copy_return_24h)
  peakWindowSeconds: 24 * 3600,

  // §5.4 DUMP detector: wallet took profit, meaningfully exited, price then fell ≥50%
  dump: { minWalletRoi: 0, minFractionSold: 0.5, maxDrawdownAfterExit: -0.5, windowSeconds: 24 * 3600 },

  // §5.5 labels
  rug: { dropFromPeak: -0.8, windowSeconds: 24 * 3600 },
  win: { minCopyReturn24h: 0.5, minPeakMultiple: 2.0, fairWindowMultiple: 1.5 },
  loss: { maxCopyReturn24h: 0 },

  // §5.8 sample-size floor (v1/v2 models — a hard UNPROVEN cliff at n<10)
  unprovenMinTokens: 10,

  // v3 trust model: no cliff. Shrinkage (see TRUST_PRIORS) pulls a thin record toward the
  // population mean in proportion to how thin it is, so n=4 scores honestly near average
  // instead of being hidden. This floor only excludes wallets with nothing to measure at all.
  minCallsToScore: 3,

  // v3 grade cut points on the 0–100 trust score. Absolute, frozen, versioned — NOT percentile
  // bands, so the grades still move if the whole population gets worse. Calibrated against the
  // 733-wallet corpus by `npm run calibrate` (section 5); re-run it before ever touching these.
  trustGrades: { S: 66, A: 56, B: 46, C: 36, D: 24, F: 0 },

  /**
   * Non-negotiable integrity floors, applied AFTER the karma formula.
   *
   * The score is multiplicative, so a caller with an exceptional rug record can carry a bad
   * dump record into a passing grade — 1.5× the market dump rate with zero rugs comes out at
   * karma 49, a "Fair / worth following" B. That is the exact contradiction the old model was
   * attacked for, just relocated, and no amount of threshold tuning removes it: it is a
   * property of multiplying two axes. So it gets stated as a rule instead of tuned away.
   *
   * A caller who cashes out into the crash meaningfully more often than the market does is
   * never "worth following", whatever else is true about them. This is the single source of
   * truth for that rule (leaderboard.ts used to patch it at board-build time).
   *
   * These multiples are read against the SHRUNK rate, i.e. against what we actually believe
   * about the caller rather than what one thin sample suggested. That has a deliberate
   * consequence: the raw record needed to trip the floor falls as evidence accumulates —
   * ~1.7× the market dump rate at 20 calls, ~1.5× at 50, ~1.43× at 200. We do not brand
   * someone a dumper until the sample can carry the claim.
   */
  integrityFloor: { dumpVsMarket: 1.4, rugVsMarket: 1.5, cappedGrade: "D" as const },

  /**
   * Outcome floor, applied after the formula and after the integrity floors.
   *
   * Integrity can be spotless while almost every settled call loses. Shrinkage already pulls
   * that record down; this cap is the backstop so a wipeout cannot wear S, A, or B once we
   * believe the loss rate (shrunk losses at least 3× the corpus). It caps, it never promotes,
   * and an integrity floor (D) still wins when both would apply.
   */
  outcomeFloor: { lossVsMarket: 3, cappedGrade: "C" as const },

  // A token counts as "active now" if the wallet swapped it within this window
  activeWindowSeconds: 48 * 3600,
  // Tx cap for the live probe (/api/activity): bot wallets return partial=true instead of blowing the budget.
  // (Can't pre-filter by size: signatures carry no amounts, so the cap bounds fetches, filters run after.)
  liveProbeMaxTx: 150,
  // Live-strip significance: ignore swaps below this (SOL), and drop tokens whose total volume in the window
  // stays below liveMinPositionSol — micro-churn isn't a position anyone is being dumped on
  liveMinSwapSol: 0.05,
  liveMinPositionSol: 1,
  // A live position whose SOL volume exceeds this fraction of the wallet's current balance is "conviction size"
  liveConvictionFraction: 0.1,
  // Diamond hands: still holding a conviction-entered position this long after entry, having sold under half
  diamondMinHoldSeconds: 7 * 86400,
  diamondMaxFractionSold: 0.5,

  // §5.7 grades, checked in order F → D → S → A → B → C
  grades: {
    F: { minRugRate: 0.3, minDumpRate: 0.6 },
    D: { minDumpRate: 0.4, profitableMaxMedian: -0.25 },
    S: { minHitRate: 0.55, minMedian: 0.25, maxDumpRate: 0.1, maxRugRate: 0.1 },
    A: { minHitRate: 0.45, minMedian: 0, maxDumpRate: 0.2, maxRugRate: 0.15 },
    B: { minHitRate: 0.35, maxDumpRate: 0.3 },
    C: { maxDumpRate: 0.4 },
  },

  // §6.6 Coin Scan gates and depth
  coin: {
    topHolders: 50,
    // Eligibility: the market moves in seconds, so we scan from birth. The structural signals
    // (dev record, holder concentration, bundles, fan-out) are the whole point of a fresh scan —
    // they're valid the instant the coin exists. Thin track record is flagged "provisional", not
    // refused. 0 = no age gate; a pump mint with no DEX pool yet is aged from pump's own timestamp.
    minAgeSeconds: 0,
    // A dev's coin still carrying at least this market cap counts as "alive" (vs a dead launch).
    devAliveMcapUsd: 5000,
    // Under this age the holder book is still forming: mark the scan provisional and skip the
    // volume floor (a 10-minute-old coin can't have a meaningful 24h number yet).
    provisionalUnderSeconds: 3600,
    // Dead-coin floor, only enforced once the coin is old enough for 24h volume to mean something.
    min24hVolumeUsd: 1000,
    // A holder wallet younger than this (full history fits one signature page) is flagged fresh
    freshWalletSeconds: 7 * 86400,
    // Fresh wallets whose first activity falls in the same bucket get clustered as "created together".
    // This is the FALLBACK smell only — used when a holder's funder can't be resolved. The primary
    // signal is the funding graph below: birth time can be staggered to evade, the purse cannot.
    bundleBucketSeconds: 3600,
    // Sybil bundle detection (the TURF pattern): fresh holders sharing one immediate funder wallet.
    // A cluster needs at least this many members to count — one funded wallet isn't a bundle.
    bundleMinCluster: 2,
    // Corroboration gate against the innocent-shared-funder false positive (a CEX hot wallet is the
    // first funder of thousands of unrelated people). A real Sybil fan-out seeds near-identical
    // amounts from a script; a CEX sends varied amounts. Accept a cluster only when the per-wallet
    // seed amounts are this uniform (coefficient of variation ≤ this) OR the funder is itself a
    // fresh burner (see bundleFunderBurnerSeconds). Ship corroboration-first; the CEX list is belt-and-braces.
    bundleUniformCv: 0.25,
    // A funder whose own full history fits one signature page and is this young is a throwaway
    // distributor, not an exchange — its own freshness corroborates the cluster.
    bundleFunderBurnerSeconds: 14 * 86400,
    // Fan-out probe: sample up to this many of the funder's transactions, STRIDED across its whole
    // life (not the most recent — a distributor's funding burst is early and recency bias would miss
    // it), to count distinct wallets seeded. Lifetime tx count and balance are free; this is the
    // refinement, and it only runs when a wallet has enough history to possibly be a farm.
    fanoutSampleTx: 40,
    // At or above this many distinct funded wallets, the purse is a farm faucet, not a person.
    farmRecipients: 20,
    // The decisive tell between a Sybil distributor and an exchange: a distributor sprays its SOL
    // and sits near-empty; an exchange hot wallet holds a fortune. A funder still holding more than
    // this many SOL is an exchange, never a bundle purse — reject the cluster even if it isn't yet
    // on the CEX list and even if the seed amounts looked uniform (round withdrawals coincide).
    exchangeFunderMinBalanceSol: 500,
    // A farm purse drains itself funding its wallets. One still holding this much that has sent out less than
    // this share of its balance is an active, rich wallet sending small amounts (tips, gas, payments), not a
    // holder farm: e.g. the $CRAWL deployer, 1,321 SOL held, 15 SOL out to 34 wallets (2026-10-15).
    farmMaxDispensedShare: 0.1,
    // Linked wallets (one funder, bundled) must hold at least this % of supply together to call a coin COORDINATED;
    // below it they're a caution flag. Was any size, which made nearly every coin "coordinated" (2026-10-15).
    coordinatedMinPct: 5,
    // A dev with this many launches is a launch factory, a bot shipping coins, not a builder: graduating a few doesn't
    // clear it (Kimchi's dev, 21 Oct 2026: 3 of 333+ migrated, under 1% vs a typical dev's ~1 in 13). Launchpads
    // that migrate nearly everything are excluded (isPlatformDeployer).
    devFactoryLaunches: 50,
    // One holder (not a pool, the curve, the dev or a documented project wallet) on this % of supply can sell into every
    // buyer alone: COORDINATED whatever its label. Kimchi (21 Oct 2026): a 9-hour-old wallet on 75.3%, and the top-10
    // line only ever said "caution". 6 of 514 recent scans have a holder over 20%, 2 over 50%.
    whalePct: 50,
    // The live exchange gate (sources/wallet-history.ts funderGate): an exchange must spray farm-scale
    // AND hold at least this much. Binance's hot wallet ~1.23M SOL; the $Brim insider purse ~4.7k SOL
    // while spraying 47 wallets. Fan-out without this balance is a faucet, not an exchange.
    exchangeBalanceSol: 50_000,
    // …or an around-the-clock one: a full 1,000-signature page inside this many hours. Measured 25 Sep
    // 2026: Relay solver 0.01h, Binance 0.9h, Coinbase 1/2 ~3.4h. An insider purse seeds and goes quiet.
    serviceSpanHours: 48,
    // ── Entry lens (sources/holder-entry.ts): when and how each top holder got the coin ──
    entryHolders: 20, // top holders whose entry we reconstruct (~2-3 calls each)
    entryLaunchWindowSeconds: 3600, // bought within this long of launch = launch-window cohort
    entrySniperSeconds: 120, // …within this long = sniper
    entryFreshSeconds: 2 * 86400, // wallet born this soon before its first acquisition = fresh at entry
    // A cohort (launch-window + fresh-at-entry, or routed in by token transfer) holding this much
    // supply turns the verdict to coordinated.
    entryCohortPct: 15,
    // Fresh-at-entry counts as a launch insider only inside the coin's first day. Later, wallets born to buy a
    // year-old coin are new money (USELESS, TROLL: 20%+ "insiders" at 500+ days), so they become their own warning:
    // a fresh-wallet wave holding this much of the top book is a caution, not a coordinated verdict.
    entryFreshCohortSeconds: 86400,
    entryFreshWavePct: 15,
    // Snipers (entrySniperSeconds) still holding this much supply = coordinated on its own.
    entrySniperHoldPct: 8,

    // ── Holder-behaviour sampling: "is this crowd organic, and by how much?" ──
    // Manufactured holders hide in the TAIL (each kept tiny to sink below top-N), so a top-10 look
    // misses them — we stratify: a few from the top, the rest drawn across the tail. Sequential:
    // sample round 1, and only widen to sampleMax when the split is borderline (buying precision,
    // not drama). Gated to unproven young coins with a real crowd — the only place it earns its cost.
    sampleMinHolders: 30, // below this the "crowd" question is moot; skip sampling
    sampleRound1: 12, // first-look sample size
    sampleMax: 28, // hard ceiling after escalation (protects the free-tier RPC budget)
    sampleTopStrata: 4, // how many of the sample come from the top holders vs the tail
    sampleRealTxCount: 50, // ≥ this many lifetime txns → a real trader, not inventory
    sampleThinTxCount: 15, // fresh AND under this many txns → manufactured-leaning
    // Escalate only when the 95% half-width is wider than this AND the estimate is near the line.
    sampleEscalateBand: 0.15,
  },

  // Price data
  maxPoolsPerToken: 2,
  // 1-minute candles around entry, 15-minute candles elsewhere
  fineWindowSeconds: 6 * 3600,
  // Wallet VWAP this many times off the market price means the price series doesn't match the trade
  maxEntryPriceMismatch: 20,
};

export type ScoringConfig = typeof SCORING;

/**
 * Population priors for the v3 trust model — measured, not chosen.
 *
 * `p`   the base rate across every scored call in the corpus: what a KOL-called coin does on
 *       average. Grading a caller against 0 instead of against p means grading the asset class.
 * `tau` the TRUE between-caller standard deviation once binomial noise is subtracted
 *       (observed variance − mean p(1−p)/n). This is how much callers genuinely differ.
 * `reliability` split-half correlation, Spearman-Brown corrected. THE gate on whether a metric
 *       is allowed into the score at all. Measured on wallets with ≥12 calls, same samples for
 *       every metric, so the differences between them are not a sample-size artifact.
 *
 * Reproduce every number here with `npm run calibrate`. They are frozen on purpose: a score
 * whose priors drift with the corpus is not a score. Calibrate reports the drift; bump the
 * version deliberately when the market has genuinely moved.
 *
 * Source: 733 wallets · 5,667 scored calls · 3,890 distinct coins · 2026-09-22.
 */
export const TRUST_PRIORS = {
  version: "trust-v4-outcomes-2026-10",
  /** Dump and rug priors. Frozen from the fair-window measurement; not retuned in v4. */
  corpus: { wallets: 733, calls: 5667, coins: 3890, as_of: "2026-09-24" },
  /**
   * Outcome measurement for the loss prior and the displayed typical return.
   * 874 wallet files, 11,858 deduped scored calls, 533 wallets with ≥3 calls,
   * 422 with ≥12 for the split-half. 2026-10-14.
   */
  outcomeCorpus: { wallets: 533, calls: 11858, splitHalfWallets: 422, as_of: "2026-10-14" },

  /** The coin collapsed ≥80% from its 24h peak and never gave a fair exit. Persistent — scored. */
  rug: { p: 0.251, tau: 0.083, reliability: 0.69 },
  /** The caller exited profitably into the collapse. Most persistent trait — scored heaviest. */
  dump: { p: 0.199, tau: 0.099, reliability: 0.67 },
  /**
   * A 2× was reachable within 24h. p and tau stay frozen from the September measurement so the
   * shrinkage anchor does not drift. Re-measured 2026-10-14: p 0.251, tau 0.063, split-half
   * Spearman-Brown 0.38. Weaker than the loss rate, so the outcome term weights it less.
   */
  win: { p: 0.256, tau: 0.075, reliability: 0.2 },
  /**
   * Settled LOSS that is not also a dump or a rug — the same calls the card paints as lost.
   * p 0.183 (measured 0.1827), tau 0.153, split-half r 0.42, Spearman-Brown 0.59.
   * Persistent enough to score. Separate from dumps and rugs, so a loss is not counted twice.
   */
  loss: { p: 0.183, tau: 0.153, reliability: 0.59 },
  /**
   * Call-level median of copy_return_24h (−48.3%). Shown on the card, never an input.
   * A caller can lose almost every call and still sit above this, because the middle call
   * in the corpus is already a large loss. Scoring it would undo the loss rate.
   */
  typicalReturn: { median: -0.483 },

  /**
   * Integrity: dump squared, rug to the 1.5. Unchanged from v3.
   * Outcome: clamp( (win/pWin)^winExp / (loss/pLoss)^lossExp , outcomeMin, outcomeMax ).
   * At the corpus rates the factor is 1, so the market-rate karma anchor stays put.
   * The clamp stops a hot streak minting a 100 and stops one wipeout zeroing an honest record.
   */
  weights: { dumpExp: 2, rugExp: 1.5, lossExp: 0.4, winExp: 0.2, outcomeMin: 0.5, outcomeMax: 1.15 },
} as const;

export type TrustPrior = { p: number; tau: number; reliability: number };

/**
 * v5 caller model: two axes, measured 2026-10-15 (scripts/calibrate-v5.ts) on 533 wallets / 11,779 calls,
 * after the timed exit backfill (scripts/exit-timing.ts, 591 wallets' trades).
 *
 *   HONESTY  sold into you: half the bag out within 30 min of the call, at a profit (engine/exit.ts), or the
 *            old DUMP label where the caller's trades couldn't be read. p 0.196, tau 0.125, split-half 0.73.
 *            Held-out (324 callers, timed only): the top third does it again on 33% of later calls, the
 *            bottom third on 7.5%. The old label: 29% vs 17%.
 *   MONEY    bad for the follower: a no-window collapse, a negative 24h return, or the call went quiet
 *            (nobody traded after it). p 0.736, tau 0.100, split-half 0.52. Rugs the caller rode down
 *            predict later follower losses best (42% → 55% of later calls lose half), so they live here.
 *            A 2× shot: p 0.251, tau 0.064, split-half 0.34, so it weighs less.
 *
 *   karma = 100 · anchor · (1 − sold)² · clamp( (p_bad/bad)^badExp · (win/p_win)^winExp, min, max )
 * with every rate shrunk toward its prior. A caller at every norm scores `normKarma`.
 */
export const TRUST_V5 = {
  version: "trust-v5-two-axes-2026-10-15",
  corpus: { wallets: 533, calls: 11779, timedWallets: 591, as_of: "2026-10-15" },
  sold: { p: 0.196, tau: 0.125, reliability: 0.73 },
  bad: { p: 0.736, tau: 0.1, reliability: 0.52 },
  win: { p: 0.251, tau: 0.064, reliability: 0.34 },
  quiet: { p: 0.043, tau: 0.069, reliability: 0.64 },
  weights: { soldExp: 2, badExp: 2, winExp: 0.5, moneyMin: 0.5, moneyMax: 1.5 },
  normKarma: 50,
  /** Letter cuts on v5 karma. The norm caller (50) is a B: about as good as a typical caller for followers. S/A cuts sit near the 90th/75th percentile; the gates prune them further. */
  grades: { S: 80, A: 66, B: 50, C: 38, D: 26, F: 0 },
  /** What each top letter needs besides the number (money = moneyFactor, 1 at the norm; sold = vs the norm). */
  gates: { S: { soldMax: 0.6, moneyMin: 1.25 }, A: { moneyMin: 1.05 }, B: { moneyMin: 0.92 } },
  /** Honesty floors: selling into followers at these multiples of the norm caps the letter. Rugs no longer floor. */
  soldFloor: { d: 1.4, f: 2.0 },
  /** No 2× shot in this many settled calls or more: the letter is capped at C. */
  wipeoutCalls: 6,
  /** Stars need a record: S needs this many settled calls, A this many. */
  minCalls: { S: 15, A: 10 },
} as const;

/**
 * Trader priors: wallets graded on their own buys (apes, Fomo). Nobody posts these calls; on Fomo every buy AND
 * every sell goes out to the people copying them, so a 24h hold is the wrong ruler. What copying them did is: buy
 * when they buy, sell when they sell (what's still held marked at the 24h price), per coin, from their trades.
 *   sold  half the bag out within 30 min of the buy, at a profit (the same timed read as callers)
 *   bad   copying them in and out lost money
 *   win   copying them in and out made 1.5× or more (2× in and out is rare for traders and barely a trait:
 *         split-half 0.30; 1.5× holds at 0.60)
 * Measured 2026-10-15 (scripts/measure-traders.ts): 369 wallets, 3,604 coins, priors from 188 wallets with 5+.
 * Same shape as TRUST_V5 (shrunk rates, honesty × money, same cuts, gates and floors).
 */
export const TRUST_TRADER = {
  ...TRUST_V5,
  version: "trust-trader-2026-10-15",
  corpus: { wallets: 369, calls: 3604, timedWallets: 188, as_of: "2026-10-15" },
  sold: { p: 0.085, tau: 0.12, reliability: 0.88 },
  bad: { p: 0.691, tau: 0.113, reliability: 0.56 },
  win: { p: 0.108, tau: 0.094, reliability: 0.6 },
  /** In-and-out copy return that counts as a win. */
  winMultiple: 1.5,
  /** Median in-and-out copy return across all 3,604 coins (0.82×). Shown, not scored. */
  typicalCopy: -0.18,
} as const;

/**
 * Dev Karma priors: how pump.fun devs treat the people who buy their launches. Same shape as TRUST_PRIORS
 * (shrunk rates, multiplied, same grade cuts and floors), different axes:
 *   dump:   the dev bought, sold ≥80% of the bag in profit, and the coin now sits ≥80% under its high
 *   bundle: other wallets ended the creation block holding ≥20% of supply (the launch check)
 * Graduation is displayed, never scored. Set by `npm run dev-calibrate`.
 */
export const DEV_PRIORS = {
  // v2, 2026-10-22. v1 counted a dump over every launch the dev held a bag in, and almost all of those never drew a
  // buyer: there was nobody to sell into, so a dev with 1,295 dead launches read 0 of 250 "sold into" and graded S.
  // Across the 1,322 stored dev reports, v1's S devs had a 0.5% graduation rate and a median launch ATH of $3.3k (the
  // launch price), its F devs 46% and $15k: the letter ran backwards against what buyers got. Dumps happen where buyers
  // are: 34 in 5,446 held launches that stayed under $8k ATH, 558 in 1,243 that passed $10k.
  // Both axes below are measured on the stored reports' latest 12 launches (looked-up devs, so skewed to devs people
  // check), method of moments across devs. Changing `version` re-scores every stored dev report.
  version: "dev-v4-2026-10-22",
  sample: { devs: 1322, launches: 7625, as_of: "2026-10-22" },
  /** A settled launch DREW BUYERS when its all-time high reached this (USD): about 3× pump.fun's launch price… */
  drewBuyersAth: 10_000,
  /**
   * …or when the dev sold out (≥80%) at this profit or more (USD): the money came from buyers. dev-v4: DxwD sold 100%
   * of launch after launch at $550-1,000 profit on coins peaking at $7-10k, under the ATH bar, and graded S on 1 of 44.
   * 571 of the 1,326 profitable sell-outs in the stored launches peaked under $10k (median dev profit $205).
   */
  drewBuyersDevProfit: 100,
  // Dump axis, over held launches that drew buyers (dev-v4: a profitable sell-out on a coin now 80% off its high or back
  // under drewBuyersAth): 332 devs with ≥2, 1,632 launches, 1,339 dumps. Of 113 devs with ≥5, the median did it every time.
  dump: { p: 0.82, tau: 0.212, reliability: 0 },
  /** Shrunk dump rate at each letter's floor. Absolute: the norm is ~82%, so multiples of it can't reach D or F. */
  dumpAnchors: { S: 0.2, A: 0.4, B: 0.6, C: 0.8, D: 0.93 },
  // Bundles stay unmeasured: 509 launches checked, almost no dev has 3+, so no split-half is possible yet.
  bundle: { p: 0.044, tau: 0.153, reliability: 0 },
  // Ship axis: settled launches that drew buyers (dev-v4 definition). 945 devs with ≥3, 8,616 launches, 1,845 drew buyers.
  ship: { p: 0.214, tau: 0.262, reliability: 0 },
  /**
   * Who isn't graded as a dev, and why (dev-v3, 2026-10-22). A grade is one person's record, read off enough launches
   * that had buyers to sell into:
   *   launchpad: ≥20 launches and ≥85% migrated (the card's isPlatformDeployer).
   *   factory:   ≥20 settled launches, shrunk drew-buyers rate under 0.25× the norm: their coins die unbought.
   *   service:   ≥1,000 launches: a deploy service or a bot. 99 of 1,359 stored devs, and all 3 v2 S devs and 12 of
   *              its 17 A devs (7qS9: 3,697 launches, rarely buys its own; 9RrK: 5,037, buys and sells 100% each time).
   *   too few:   under 5 held launches that drew buyers: not enough to judge. 310 of 1,359 stored devs clear it.
   */
  minJudged: 5,
  serviceLaunches: 1000,
  launchpad: { minLaunches: 20, migrated: 0.85 },
  factory: { minSettled: 20, belowNorm: 0.25 },
  /** Displayed only: pump.fun's `complete` flag, across 11,784 settled launches from the v1 sample. */
  graduation: { p: 0.075 },
  weights: { dumpExp: 2, bundleExp: 1.5 },
  /** A launch counts once it's this old: outcomes are still moving before that. */
  settleMs: 86_400_000,
  /** Launch checks run on at most this many of the dev's latest settled launches (each ~7s of RPC, then stored). */
  bundleChecks: 3,
  bundleShare: 20,
} as const;

export const GRADE_TITLES = {
  S: "Chad",
  A: "Solid",
  B: "Fair",
  C: "Coinflip",
  D: "Exit Liquidity",
  F: "Larper",
} as const;
