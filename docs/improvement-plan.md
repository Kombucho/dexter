# Dexter improvement plan

Snapshot: `data-snapshot` at `80c7366` (11 Oct 2026), scored against code on `main` at `67a363a`. Analysis only. No orders, no wallet code, no keys. Scripts: `scripts/analysis/improvement_checks.py` (offline, on a copy of `data/quant`) and `scripts/analysis/lp_fee_pilot.py` (public Meteora data API). Figures below are from those runs unless noted.

The product is two yes/no answers per coin: LP (SOL-only, below price, Meteora DLMM) and coin. The current loop optimizes a third question, "does it fall 30% in the next hour?", and that question's skill is coin age. Age does not pick pumps. It picks who dies. Treating a better 1h AUC as progress makes the coin decision worse, because the coins that wick up are the same young coins that go to zero.

## Do these three first

### 1. Retire the 1h logistic. Print an age-band card with both tails.

**Problem.** `dropModel()` in `src/dexter/quant/read.ts` fits `log1p(age)`, `log1p(buys last hour)` and the 6h change, and `dropP()` / `lookoutFromSweep()` gate the lookout on that probability (`LOOK.addModelP = 0.25`). The published test AUC is real and it is not a three-feature edge.

On the exact cut stored in `drop-model.json` (earliest 481 reads that have the three inputs; test = last 40% = 193 reads, 14 drops, 9–10 Oct):

| scorer | AUC | Brier | Brier of the train base rate |
| --- | ---: | ---: | ---: |
| age alone | 0.922 | 0.067 | 0.091 |
| the 3-input logit | 0.898 | 0.069 | 0.091 |

0.898 matches `drop-model.json` `test.auc` to six decimals (`0.897968`). A coin-cluster bootstrap of (3-input AUC − age AUC) on that test: mean −0.024, 90% interval [−0.048, +0.001], ≤ 0 in 94% of resamples. Age matches the model. Buys and the 6h change do not earn a parameter.

The coefficients that get deployed are not even that test fit. `dropModel()` tests the 60/40 fit, then refits on every row and writes that. The tested fit's age coefficient is about 0 (+0.03); the file's full-sample age coefficient is −0.36. `loadDropModel()` serves the refit.

On the full 581-read universe (the track record: 213 coins, 49 drop coins, coin-weighted 1h drop rate 15.6%, 70% rug 4.7%):

| split | age AUC | 3-input AUC |
| --- | ---: | ---: |
| time 60/40, test 233 reads, 25 drops, 21 coins (9–11 Oct) | 0.90 | 0.84 |
| coin split (no shared mint), test 170 reads, 28 drops, 24 coins | 0.87 | 0.84 |
| time-split test, coins absent from train: 83 reads, 22 drops, 19 coins | 0.83 | 0.78 |
| walk-forward, 352 reads, 30 drops, 4 days, 150 coins | 0.89 | 0.87 |
| last 100 reads by time, all 11 Oct, 14 drops, 11 coins, saved `drop-model.json` | 0.90 (raw −age) | 0.85 |

Bootstrap of (model − age) on the 233-read time test: 90% interval [−0.092, −0.032], ≤ 0 in all 400 resamples. Walk-forward Brier 0.079 (age) vs 0.081 (3-input) vs 0.106 (a constant). The published walk-forward 0.91 was an earlier window (252 reads / 3 days / 16 drops). Replaying both scorers on the fuller window, age is ahead by a small amount and the extra inputs still do not help.

Liquidity does not rescue a rule. Inside this universe (already ≥ $10k liquidity, mcap/liquidity ≤ 120, farmed-buy markets removed) `age < 24h or liquidity < $40k` is just the age rule: liquidity under $40k fires on one coin. Age + log liquidity is AUC 0.91 against age's 0.90 on the time split. mcap/liquidity alone is AUC 0.46.

A locked age cut, coin-weighted, all 581 reads:

| rule | share of reads | 1h drop rate if it fires | if it does not |
| --- | ---: | ---: | ---: |
| age < 6h | 15% | 51% (20 of 37 coins) | 10% |
| age < 12h | 24% | 40% (27 of 60) | 7% |
| age < 24h | 35% | 32% (32 of 87) | 6% |
| age < 48h | 48% | 27% (40 of 115) | 4% |

Same split in both regimes. Through 6 Oct: age < 24h drops 24% vs 6.5% if older. 9–11 Oct: 41% vs 4.2%. The level moved. The ranking did not.

**What to build.** In `read.ts`:

- Add `ageBand` and write `data/quant/bands.json` at the end of `outcomes()` (and `score()` once the hour is in). Buckets: 0–6h, 6–12h, 12–24h, 24–72h, ≥72h. For each bucket, from the earliest read of each coin: n, P(30% within 1h), P(24h low ≤ −70%), P(+50% before −35% in 24h), median 24h end. Show the trailing 7 days beside the full sample so the young-coin rate can move from 24% to 41% without a new fit.
- `spotLine` / `printRead` print those three rates and the n. That is the grade. Delete the words strong / moderate / weak.
- `dropP` and `LOOK.addModelP` stop calling `loadDropModel()`. A lookout add is "age < 12h" (or whichever bucket's 1h rate is the one you refuse to hold), not "logistic ≥ 0.25".
- `dropModel()` stays as a diagnostic that prints age vs the three-input fit vs Jev and refuses to write `drop-model.json` unless the coin-split AUC beats age and the bootstrap interval on the difference is entirely above 0. `upsideModel()` gets the same bar on median 24h end, not on the wick label (below).

**How we'd know.** On coins whose first read is after the table was built, the bucket's realized 1h-drop rate and 24h-ruin rate land inside the sampling noise of the printed rate. Forward bar for adding any second input: coin-split AUC lift over age, 90% coin-bootstrap interval above 0, on the horizon you actually trade. We can already see AUC 0.65 vs 0.50 (about 36 positive coins at a 16% rate). We cannot see a 0.02 lift. Age is past that bar. Buys are not.

**Cost.** No API calls. One pass over `scores.json` and `outcomes.json` per sweep, seconds. Owner time: read three rates instead of a fake probability.

**What would fool us.** Counting the same coin five times (coin-weight the table; the card is per coin). Fitting the bucket edges on the same rows you quote (the edges above were fixed before looking: 6 / 12 / 24 / 72). Quoting the all-time young-coin rate in a week when that rate is 41%. A time split that looks honest while 150 of 233 test reads are coins already in the train: that happened here, but 22 of the 25 test drops were new coins, and the fresh-coin age AUC is still 0.83. The leak inflates read counts. It is not where the drops are.

### 2. Take Jev's vote away. Keep the dossier.

**Problem.** Jev is asked, in `spotRead`, for P(30% in 60m) and P(70% rug), and that number is a lookout gate (`LOOK.addJev = 0.35`) and part of the prompt. On LP, `lpRead` asks for a setup and `lpReport` in `lpsim.ts` scores it.

Same 134 reads that have a drop answer (70 coins, 18 drop coins): Jev AUC 0.73, age AUC 0.86. Since 10 Oct: 56 reads, 9 drop coins, Jev 0.68, age 0.88. Adding Jev to age on a time split of those reads lowers AUC from 0.89 to 0.84. Adding it to the three-input fit lowers it again. It is not a useful feature.

Calibration: 109 of 134 answers sit between 0.20 and 0.40 (mean 0.31, actual drop rate 20%). Nine answers sit at 0.40–0.60 and 4 of those coins dropped. Nothing was ≥ 0.60. The 0.35 gate fires on a middle-of-the-road answer, which is why the lookout's 11 names include "Jev 0.38" next to coins the age card would have flagged anyway. Track-record Brier was 0.19 vs a base-rate 0.225 using full-sample coin weights. With weights computed inside the Jev rows only, Brier is 0.158 vs that subset's own base rate 0.160. Either way it is not a probability you can size on. `calib` in `track.json` is still null (18 drop coins, gate is 30). Waiting for 30 will not overturn a 0.13 AUC gap against age.

LP, pool-weighted, 90 reads / 47 pools where Jev said SOL-below, token-above, or skip (54 skips, 25 SOL-below, 11 token-above):

| | 6h | 24h |
| --- | ---: | ---: |
| follow Jev | −1.6% | −1.4% |
| always SOL-below on those reads | −0.5% | −4.5% |
| do nothing | 0 | 0 |

At 24h the skips avoid some of the bleed and still lose to doing nothing. On the later pools only (20 reads, 17 pools): Jev −5.1% at 6h vs always SOL-below −0.1%.

**What to change.**

- `lookoutFromSweep`: delete the `LOOK.addJev` clause.
- `spotLine`: stop printing Jev as P(drop). The age-band card replaces it.
- `lpRead`: stop asking `setup`. `lpsim.ts` `lpReport` can keep the historical score so this result stays visible.
- Leave `jevAsk` in `spotRead` writing `jev` onto the JSON for one more month if you want the column, then delete the call. Do not put the column back into a logit. `calibrated()` and `CALIB_MIN_POS_COINS` should not turn it into a probability.

The dossier (exit impact, dev cashflow, isitbundled, holders) stays. That is what you read before a yes. It is not what the model is.

**How we'd know.** Lookout adds shrink to the young-age rule, and a later refit of age + Jev still loses to age on a coin split. If a future month produces a coin-split lift with the interval above 0, put the column back as a feature. That is the only reopen condition.

**Cost.** `jevAsk` is ~$0.0001 a call. The cost that matters is the decision. Removing the vote is free. Building the dossier is the GMGN-heavy part of a deep read and is unchanged.

**What would fool us.** Judging Jev on the 18 drop coins he happened to be asked about, which are the deep dives (top volume), then generalising. The comparison above is on those same rows, against age, so the selection hits both scorers. A single Oct 11 afternoon where he looks sharp (the track's post-10 Oct AUC of 0.53 in an earlier note; here, on 56 reads through the 18:08 sweep, it is 0.68). Eighteen coins is a mood, not a test.

### 3. LP stays "no" on the pools the sweep studies, until fee capture is measured on the position's own hours.

**Problem.** `simulate()` in `lpsim.ts` pays the position the pool-average base fee (`fee × candle volume / TVL`, scaled by how much of the candle sat in range). The backtest is every saved LP read: the sweep's top fee/TVL pools, not the deepest SOL pool. `deepestPool()` is what `logCall` and `lookout` use after 11 Oct. `coin` and `board` still call `bestPool()` (fee/TVL 24h). Those are the pools where SOL-below loses the most.

228 reads, 73 pools, pool-weighted, this snapshot:

| strategy | 6h | 24h |
| --- | ---: | ---: |
| SOL-below | −1.8% [−2.9%, −0.6%], wins 79%. Position −3.3%, fees +1.5% | −9.8% [−12.6%, −7.0%]. Position −13.3%, fees +3.5% |
| token-above | −5.6% | −14.8% |
| hold | −3.2% (interval includes 0), wins 34% | mean +13%, wins 25% |

Break-even against the position loss, if you could raise fee capture and nothing else, is 2.2× the pool-average fee at 6h and 3.8× at 24h. The 24h hold mean is a lottery: most paths lose.

Pre-specified rules, thresholds taken from the earlier 60% of pools (43 pools) and scored only on pools whose first read is later (30 pools, 75 reads):

| rule | pools it fires on | 6h | 24h |
| --- | ---: | ---: | ---: |
| always SOL-below | 30 | −1.4% [−2.2%, −0.4%] | −8.2% |
| always nothing |  | 0 | 0 |
| age ≥ 48h and fee/TVL and 6h range ≤ train median | 15 | −0.1% [−0.3%, +0.1%] | −0.9% |
| age ≥ 96h and fee/TVL ≤ train median | 11 | 0.0% [−0.1%, +0.1%] | 0.0% |
| skip fee/TVL above the train 66th percentile | 19 | 0.0% [−0.2%, +0.2%] | −2.2% |
| always hold | 30 | −3.5% | +1.6% |

The calm/old filter stops the bleeding. It does not beat doing nothing. Eleven to fifteen pools cannot show a 2 point edge; the full-sample 6h interval is already 2 points wide on 73 pools.

Descriptive, not a rule: SOL-below on coins under 24h is −4.0% at 6h and −29% at 24h (18 pools). Age ≥ 96h and fee/TVL under 0.5% and 6h range under 0.4 is −0.2% at 6h [−0.5%, +0.2%] and +0.1% at 24h (23 pools). Same conclusion. Flat.

A read-level time split would have lied a bit: 18 of 41 test pools were already in the train. The numbers above are a pool split.

**Pilot of real positions, not a capture multiple.** `scripts/analysis/lp_fee_pilot.py` reads `/portfolio` and `/positions/{pool}/pnl` for 4 of the 12 wallets in `src/dexter/lp/top_lps.json`. Public Meteora API, no Helius, no `lpOwners`, no keys. First page, 30-day window:

- 144 pool records whose deposits were ≥ 80% SOL. Cumulative fees / cumulative deposits 0.56%. Cumulative PnL / cumulative deposits +0.27%. Equal-weight mean PnL/deposit +0.15%. Cumulative deposits recount capital that was withdrawn and reused, so this is not a 6h yield.
- 75 closed positions with a zero token deposit (SOL-only) on the 5 largest of those pools. Median hold 7.9h (p25 0.7h, p75 28h), median width 102 bins. Median PnL/deposit +0.0%, mean +0.3%. Median fee/deposit per 24h held 0.10% (p25 0.01%, p75 0.41%).

Top LPs in this page are flat, SOL-sided, and hold for hours, not for the 24h mark the sim uses. Median width ~100 bins is wider than `LP.BINS = 40`. That matches the September note in `smartlp.ts` (wider, longer, SOL-sided) and it is still a selected sample: these wallets were ranked because their days were green. It is a ceiling for a copier, not our expectancy.

Dividing those fees by today's pool fee/TVL is not a capture multiple. `/pools` only has the rolling 5m–24h windows. A position from last week compared with this afternoon's fee rate is noise. The sim's 2.2× question is unanswered.

**What to build.**

- A scorer next to `simulate()` (script under `scripts/analysis/`, not in the order path): for each closed position from `positionsPnl`, pull that pool's 5m candles from open to close (`ohlcv`), run the same fee formula over the position's actual price range and the pool TVL you are willing to assume, and set capture = `allTimeFees` / simulated fees. Report the median for SOL-only positions, split by hold < 6h, 6–24h, and > 24h, and by whether the range was below price at entry. Adopt an LP-yes only if that median on SOL-below, in-range, in calm pools clears 2× on at least ~50 positions whose open time is in a later week than the week you chose the filter on.
- `board()` and the `coin` branch of `main()` call `bestPool`. Point them at `deepestPool`, which is what `logCall` already uses. Until the capture study exists, the LP line on a top fee/TVL pool is no.
- `lookout()` calls `logCall` whenever its untuned rule says yes (`lookout`, around the `yes.push` lines). That writes `buy` / `sol_below` into `calls.json` before a single outcome. Stop the write. Keep the print.

**How we'd know.** Capture median, with a pool-cluster interval, on positions that were not used to pick the range shape. Separately, a forward log of deepest-pool SOL-below on the calm/old card, marked at 6h and 24h, against doing nothing. The current 11-pool tie is the prior: expect ~0 until fees prove otherwise. About 50–80 such pools to see a 2 point edge, scaling from the 73-pool interval.

**Cost.** Meteora data API is free at ~30 req/s. Portfolio + position pages for 12 wallets is a few hundred calls. Candles are the bulk (5m, chunked at 6h inside `ohlcv`). No Helius if you start from `top_lps.json` and do not run `harvest.ts` (`lpOwners` is `getProgramAccounts`). Do not spend the Alchemy/Helius budget here. Owner time: none until the table exists.

**What would fool us.** Today's fee/TVL as the denominator. Top-LP survivorship (they were picked for green days). Cumulative deposits as capital. The sweep's top fee/TVL list as if it were the deepest-pool strategy: a calm deep pool that is never in the top 15 by fee/TVL is absent from `lp-outcomes.json`. Scoring a pool on its fifth read as if it were five pools (the report above is pool-weighted; a raw read average is not). Assuming base-fee × volume/TVL equals what a 40-bin Bid-Ask actually collects: that is the question, and this snapshot cannot answer it.

## The coin question is the 24h path, and the two tails are different

`outcomes.json` covers 381 of the 581 in-universe reads (143 coins) at 24h, and 203 reads (100 coins) at 72h. The 11 Oct afternoon is mostly missing, including all 20 ledger calls. Coin-weighted:

| horizon | down 35% | down 70% | end ≤ −80% or low ≤ −90% | +50% before −35% | mean end | mean low |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 6h | 38% | 12% | 7% | 19% | −12% | −32% |
| 24h | 61% | 26% | 17% | 26% | −19% | −48% |
| 72h | 76% | 42% | 23% | 39% | −22% | −60% |

The wick label gets easier as the window grows (39% "hit +50% first" by 72h) while the mean end gets worse (−22%). A model of `up50_first` will learn "young" and call it upside. `upside-model.json` is that model: test AUC 0.57 on 47 reads and 2 hits. Refit here, coin-weighted, on reads that have both the three inputs and a 24h path: age AUC 0.69 on the coin split (22 hit-coins), three-input AUC 0.69. For 24h down-70%, age AUC 0.85 and the three-input fit 0.89 (22 positive coins). A 0.04 gap on 22 coins is inside the noise. Do not ship it.

First read per coin, Gecko 24h path (so one coin, one row; the mean is not the decision, the median is):

| age at the read | coins | median end | mean end | +50% before −35% | low ≤ −70% |
| --- | ---: | ---: | ---: | ---: | ---: |
| < 6h | 16 | −91% | −46% | 31% | 75% |
| 6–12h | 11 | −45% | −45% | 45% | 64% |
| 12–24h | 22 | −51% | −17% | 59% | 27% |
| 24–72h | 30 | −42% | +46% | 33% | 27% |
| ≥ 72h | 64 | −9% | −7% | 20% | 6% |

The +46% mean at 24–72h is Agency at +1526%. Without that coin the mean is −5%, and the median is −42%. The 12–24h bucket "hits" +50% first on 59% of coins and the median end is −51%. Young coins do both: they wick and they die. A coin that already dropped 30% within the hour (26 coins) goes on to a 24h mean end of −55%, with 64% reaching −70%. A coin that held the hour still has a 24h mean end of −14% and a 21% chance of −70%.

So "coin yes" cannot be one score. Ruin (low ≤ −70% within 24h) is an age question, and we already have the events (~26% of 143 first reads, age AUC 0.86 on the read-weighted 24h paths). Upside, defined as a positive median end, has no bucket in this snapshot. The ≥72h bucket is the only one that mostly survives (low ≤ −70% on 6% of those 64 coins) and its median end is still −9%.

That is the stables result, counted rather than tuned.

### Stables, from fields on the read

Pre-specified, first read per coin, 143 coins with a 24h path. Base rate: +50%-first 32%, down 70% 26%, dead-tape 17%, mean end −4.5%.

| definition | coins | +50% first | down 70% | dead-tape | mean end |
| --- | ---: | ---: | ---: | ---: | ---: |
| age ≥ 48h, 24h change ≤ −40%, \|6h change\| ≤ 25% | 1 |  |  |  |  |
| age ≥ 24h, 24h ≤ −30%, 6h inside ±15%, bundler ≤ 5% | 1 |  |  |  |  |
| age ≥ 48h and \|6h\| ≤ 20% (calm, no dump required) | 45 | 9% | 4% | 0% | −6% |
| complement of that calm set | 98 | 43% | 36% | 25% | −4% |
| 24h change ≤ −50%, any age | 6 | 17% | 0% | 0% | −39% |
| age < 12h | 27 | 37% | 70% | 56% | −46% |
| GMGN 4d drawdown ≥ 0.5, age ≥ 48h, \|6h\| ≤ 25% (deep reads) | 5 | 0% | 0% |  | −15% |

"Already dumped, found a floor, bundles out" is almost absent from the top-50-by-volume screen. The coins that would match it are not in the discovery set. Calm-and-old is present, and it is the survival bucket: almost nobody rugs 70%, almost nobody does +50% first, mean end slightly red. A coin that is down 50% on the day is still falling (mean end −39%, and every one of the 6 went on to −35%). The GMGN "deep drawdown" third of deep reads shows a mean 24h end of +51% (27 coins). The feature is a GMGN high, and GMGN highs include phantom spikes, so that bucket mixes real dumps with coins whose chart high never happened. The outcome is Gecko and can still be up. Do not build a setup on it. The Gecko version of "down hard" is the 6-coin row, and it bleeds.

Bundler rate, rug ratio, holder count, smart-money count and top-10 share do not rank 1h drops once age is even roughly held fixed (AUC about 0.45–0.54 inside age < 24h). `screen.launch_forensics.dev_bundled_7d` is AUC 0.92 on 49 reads and 7 drop coins, and every one of those reads is 11 Oct. Inside age ≥ 48h the dev-launches AUC falls to 0.42 (37 old reads, 1 drop). The walk-forward input picker will select it the day it shows up. That is the failure mode of "pick the 3 inputs furthest from 0.5".

`calls.json`: 20 calls, all 11 Oct, zero with a 24h path. Grades on them are not data. Single-spot files that look like owner asks and have a 24h path: the ones that went to about zero (low ≤ −80%) were under 27h old (DUST, STUPIDINU, AI, SOCKET). Agency (38h), JEANPHIL (333h) and HOTBOT (55h) did not. That agrees with the age card. It is not a second study.

Held screen, coin-weighted: confirmed 29 coins, +50%-first 21%, mean 24h +8%; the rest of those lists, 22 coins, 11% and ~0%. One row per coin: 7/26 vs 2/17. Fisher exact p = 0.28. Base screen: 7 confirmed coins, 0 hits, mean 24h −5%. Leave the collectors. Do not act on them, and do not retune the thresholds on this n.

## Regime

Coin-weighted 1h drop rate by day: 3 Oct 28% (40 reads, 9 drop coins), 4 Oct 14%, 5 Oct 9%, 6 Oct 2%, 9 Oct 7%, 10 Oct 12%, 11 Oct 15%. The "2% → 14%" move from 6 Oct to 11 Oct is real, and 3 Oct was worse than 11 Oct. Young-coin risk rose from 24% to 41% after 6 Oct; old-coin risk stayed around 4–6%. With 49 drop coins, an age × regime logit is a story, not a fit. Print both rates on the card. Do not add a parameter.

## Power

Hanley–McNeil, coins treated as independent, 80% power to separate an AUC from 0.50 at a 16% positive rate:

| true AUC | positive coins needed | total coins |
| ---: | ---: | ---: |
| 0.60 | 81 | ~500 |
| 0.65 | 36 | ~225 |
| 0.70 | 19 | ~120 |

We have 49 drop coins and 164 coins that never dropped, so age-versus-chance is settled (first-read AUC of −age is 0.81, SE about 0.05). A new input that truly adds 0.02 AUC is not detectable here. Rule of thumb, 10 events per input: the test slice of the published model had 14 drops, which supports one input. That input is age.

A 10 point lift on a 12% upside rate needs about 220 coins per arm. A cut from 16% drops to 8% needs about 255 per arm. Twenty calls: a 4/20 hit rate has a 95% Wilson interval of about 8–42%. Retiring a rule after 20 calls will retire noise and keep noise. Use 20 calls as the moment you are allowed to look, and the sample-size table as the moment you are allowed to delete.

24h ruin is the richer label (about a quarter of coins, not 16% of reads) and age already separates it. Spend the next outcomes on filling 24h and 72h for reads that don't have them, not on another 1h feature.

## What to stop

- The three-input drop model as a decision, and the daily auto-pick of 3 inputs out of ~90 in `walkForward`. It already lost to the fixed model (published 0.88 vs 0.91) and the fixed model is age. `dev_bundled_7d` will win the next in-sample sort.
- Jev as a probability, a lookout gate, and an LP setup. Column only, then delete.
- Grades. The band table is the grade, with n printed next to it.
- `upsideModel()` as something lookout or a sweep could load. AUC 0.57 on 2 hits, and a real refit just rediscovers "young".
- Acting on held or base. p = 0.28 and 0/7.
- `lookout()` writing the calls ledger.
- `bestPool()` on the `coin` and `board` paths.
- GMGN 1m candle features (`chart.gmgn_1m_last_100m.*` in `track.json`, in-sample AUC ~0.80 on deep reads) as model candidates. They are the phantom-pump series. Exclude `chart.gmgn` from the candidate list inside `walkForward` until a cross-check drops the spikes. Point-in-time rug ratio, smart-money and holder counts stored on the read are legal for that read; they do not beat age inside an age band, and refetching them later for an old timestamp is look-ahead. `flatNums` should only ever see the JSON written at read time.
- Karma callers as a growth project. No screen row in this snapshot is tagged `karma_caller`. There is nothing to grade. The pump.fun budget can wait.
- The idea that the next edge is a fourth input. The binding constraint is the label and the event count, not the dossier.

## The plan you wrote, against this

1. **Grades from historical band odds, recomputed after outcomes.** Do this. The band is age, the odds are three numbers (1h drop, 24h ruin, 24h wick), and the median end is on the card so a wick cannot masquerade as a buy. Recompute from `outcomes.json`, not from a refit.

2. **Two-sided reads, P(drop) and P(pump).** Do this, with those definitions. They move in opposite directions with age. A single score cannot be both.

3. **Per sweep: outcomes, refit, adopt only if better out of sample, score every rule against the baseline, retire what loses after 20 calls.** The factory is right. Point it at the 24h coin question and at LP-versus-nothing, and make the champion "age" (or "do nothing", for LP) rather than "the base rate". A rule that beats the base rate and loses to age is not an adoption. Twenty calls is the wrong retirement threshold; use the power table. Kill the auto-picker before the factory runs, or the factory will adopt `dev_bundled_7d`.

4. **Real LP fee capture from Meteora positions, yours and top LPs.** This is the LP work. The pilot shows the endpoints and shows top LPs roughly flat. It does not show the 2.2× multiple. Build the contemporaneous comparison. Do not run the on-chain owner scan.

5. **GMGN 1m candles cross-checked against pump.fun, phantom spikes dropped.** Needed before any chart feature, including a Gecko-confirmed version of the drawdown bucket above, enters a rule. Not needed for the age card. The 1h label is already Gecko minute bars, with the quote-token mismatch check in `score()`.

6. **Misses become test cases.** Cheap, and only after the card exists, so there is a number that was wrong. A miss is a coin whose bucket said one thing and the path did another, stored with the read timestamp. It does not create events.

## After those three

4. **Fill 24h and 72h paths, paced.** `outcomes()` is the label factory. Gecko is the bottleneck (a 444-read fetch already ran past an hour). One call per pool covers many reads; the code does this. Finish the partial 72h column before inventing features. Cost: Gecko 429s, not GMGN bans.

5. **Keep the lookout as a sampler, not a decision.** It is the only list that can see a coin after it leaves the volume board, which is the only place a real "dumped then floored" setup can show up. Eleven coins were added on 11 Oct. None have a path. Let them age 48h, score them with the same card, and do not fit `LOOK`'s thresholds (fall 50%, band 35%, bundles ≤ 2%, model ≤ 10%, TVL ≥ $30k, swing ≤ 40%) on this list. isitbundled does not cover non-pump.fun launches; a null scan is "unknown", and the code already treats unknown as bundles-not-out. Leave that. Cost per recheck: one GMGN kline, one isitbundled batch, one devflow (Helius, Alchemy fallback, last 100 transactions), one Meteora pool query. Cap the list at the 7 days you already set.

6. **One-row-per-coin in `scoreboard`.** It currently averages every read with a 24h path, including out-of-universe reads, against calls. Restrict it to the universe and to the first read of each coin, and print the age-band baseline next to the call. Otherwise a call on a 4h-old coin "beats the baseline" by matching the young-coin wick rate.

7. **Miss file.** A short JSON appended when a bucket is wrong by a pre-registered amount (for example the coin was ≥ 72h and the 24h low was ≤ −70%, or it was < 6h and it did not die and the median-end claim is what failed). Input to the next card, not a new model.

## What is wrong with the approach, in one place

The hour-scale drop is a real event (49 coins) and age ranks it. The trade is a day to three days, and over that horizon age ranks ruin and also ranks the wick, in opposite directions, with a negative median end in every bucket. Improving the 1h AUC, adding Jev, adding isitbundled's 7-day counts, or refitting three inputs every sweep all spend the next hundred coins on a question you are not trading. The LP sim has already answered "naive SOL-below on hot pools loses" tightly enough that more rule search on 73 pools is the same mistake. The open LP question is empirical fee capture over the position's own life, and the open coin question is whether any bucket other than "young" ever shows a positive median end once Agency-sized winners are not allowed to set the mean. This snapshot says no.
