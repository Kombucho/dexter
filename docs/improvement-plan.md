# Dexter improvement plan

## Changelog

### 2026-10-12, call paths at 6h

`33c1525` is scored. Nothing proposed. Capital stays in SOL. Detail is in `docs/call-h6.md`.

20 calls, all on 2026-10-11. 18 have a 6h path. 2 are a price mismatch and are not scored. h24 and h72 are not in the file. Grades are not a rule. Eighteen paths on one day are under the line where a call is retired.

The one buy ended −11.30% at 6h. The 11 avoids ended +2.75% on average and −4.80% at the median. None of them fell 70%, and 6 fell 35%. The earliest in-universe read of 161 coins, on the same 6h mark, ended −11.26% on average. Following the coin calls deploys that one buy and sits on the rest, which is one day, so it does not clear. The 3 sol_below calls are a token path (+4.37% mean), not an LP pnl. The SOL-quoted cache has no bar in the six hours after them.

The forward log gained 07:00 and 08:00 UTC on 12 Oct and still has the earlier gaps. Fully covered positions stay at 23. The capture multiple stays unjudged.

### 2026-10-12, full 1-minute candle pull

`89fd2a1` is scored. Nothing proposed. Capital stays in SOL.

The pull is 350 mint files, 891,301 minutes. 235 are Gecko, 115 are the GMGN fallback, and 88 files have no minutes. 160 coins have a full 24h path. On the later 64, a 24h hold is −17.64%/day (90% −30.55% to −4.74%, drawdown −47%, worst day −34.65%). The 30% stop is −13.27%/day and the 50% take-profit is −6.74%/day. Sitting out coins under 12h catches 11 of 16 lows at or under −70% and rejects 3 coins that ended positive. That book is −7.36%/day (90% −11.61% to −3.10%), and the worst coin it keeps ends at −92%. Under 72h the worst end it keeps is −68% and the mean is −4.60%/day. Detail is in `docs/coin-exit.md` and `docs/avoid-age.md`.

The rug file rebuilt on this set is 178 mints. 160 recompute a 24h path. On the later slice, age under 12h catches 4 of 6 ruins and falsely rejects 3 of 17. Clusters and a lock under 25%, as stored, add no later ruin. Filling nulls from the same sweep makes the lock catch 6 of 6 and falsely reject 5 of 17. Mint and freeze still never fire. Detail is in `docs/landed-fields.md`.

The forward TVL refresh is the same four clock hours and the same 23 fully covered positions. The capture multiple stays unjudged at a median of 0.13×.

### 2026-10-12, sol_usd and the rug fields

`955514b` is scored. Nothing proposed. Capital stays in SOL. Detail is in `docs/landed-fields.md`.

`sol_usd` is on all 410 forward rows, between $110.76 and $112.34. The log is four clock hours (21:00, 22:00, 03:00, 06:00 UTC), with the gaps left as gaps. 23 positions sit fully inside a logged pool's hours. Their capture multiple, position fees divided by the SOL deposit's share of that hour's pool fees, has a median of 0.13× (10th 0.00×, 90th 1.24×). Under 30 positions, so it is not judged, and it is not a book.

The rug file is 167 mints. 139 join a local 1-minute path and an age at that read. On the later 56, age under 12h still catches 5 of 7 ruins and falsely rejects 3 of 13. As stored on the earliest read, clusters and a lock under 25% catch no extra ruin on that slice. Mint and freeze are stored as renounced wherever they are present, so those add-ons never fire. Filling nulls from the same sweep (at most 16 minutes later) raises coverage from 26 to 70. A lock under 25% then catches 7 of 7 ruins and falsely rejects 5 of 13. Clusters add false rejects and no extra later ruin. Neither source clears the bar.

### 2026-10-12, positions closed after 28 Sep

`b221a6e` is scored. Nothing proposed. Capital stays in SOL. Detail is in `docs/after-cutoff.md`.

The consistent-wallet rule was already locked: 30 closes, 5 distinct days, positive SOL, using only closes before the read, and a position of that wallet still open in the pool. It is open on 227 of 228 scored reads. The 1h Bid-Ask book is then the same as always-on: −0.05%/day on the four days after three earlier days (90% −0.09% to −0.00%, worst day −0.10%) and −0.03%/day on the later three days. The gate does not separate pools, and the mean is negative.

Opens on or after the cutoff, inside a tested hold: 37,917. A 1h close is −0.23%/day on the days after the first three (90% −0.55% to +0.07%, worst day −1.29%) and −0.09%/day on the later 40% of days. Holds of 6–24h and past 24h have positive means and intervals that include a loss. The hold is known at the close, so none of these is a choice at the open.

The 2,066 positions that were open at the cutoff and have since closed average +0.01%. They are the tail the 28 Sep file dropped. They do not make a rule.

The capture multiple stays blank. The forward log runs 2026-10-11 21:00 UTC to 2026-10-12 03:00 UTC, 107 pools, 303 hours. 23 positions sit fully inside a logged pool's hours and 90 overlap part of one. `price` on those rows is the pool price, not SOL per USD, so `dep_sol` cannot be divided into `tvl_usd`.

Call paths are still delayed. The rug-feature file requested earlier is still open.

### 2026-10-12, net LVR, wide ranges, 10% exit

Nothing proposed. Capital stays in SOL. Detail is in `docs/lp-shape-lvr.md`.

The gate was locked first: on the 6 hours before the read, equal-weight ±15%, fees minus the delta-hedge gain over the inventory change, deploy only when that net is above 0. Widths are ±10%, ±15%, ±25%, and twice the prior 6h quadratic variation, clipped to 5–50%. The exits are the first close outside the range, and the first mark under 0.90. The fee-sort contrast uses the median 24h fee/TVL of the earlier calendar days only (27.60%).

226 reads. A trailing net exists on 221. The gate is open on 17.

On the four days after three earlier days, SOL-below hold is −0.00%/day. The same book with net above 0 is +0.010%/day on 7 reads (90% +0.003% to +0.018%, drawdown 0, worst day 0) and clears that window. The later 40% of calendar days is 4 reads on 2 deployed days, so it does not clear. Fee/TVL above the earlier median is +0.01%/day on both slices and the interval includes a loss, or under half the days are positive. It is flat, not a ranking that beats sitting.

Centered equal-weight ranges lose more than SOL-below at one hour. On the four days, ±10% is −0.92%/day (worst day −2.36%), ±15% is −0.54%/day (worst day −1.79%), ±25% is −0.15%/day (interval includes a loss). The volatility-scaled width is +0.15%/day on those four days and the interval includes a loss (worst day −0.21%). On the later three days it is +0.28%/day (90% +0.01% to +0.54%) and the cost versus sitting is inside the noise, with a worst day of −0.16%. Gating the wide books leaves 7 and then 4 reads. Out of range, and down 10%, do not cut the SOL-below tail (that book rarely marks −10% inside an hour) and they make the wide books worse.

### 2026-10-12, LVR gate and rug screen

Neither changes the default. Capital stays in SOL. Detail is in `docs/lvr-gate.md` and `docs/rug-screen.md`.

The fee gate was locked first: deploy only when the trailing 24h fee/TVL, as an hourly fraction, is above twice the prior 6 hours' realized variance/8. The forward TVL log does not cover these reads. The gate is open on 150 of 225 reads, and on 77 of the 119 one-hour reads in the four scored days, so the sample is large enough to judge. On those four days the gated books are 1h Bid-Ask −0.002%/day (90% −0.01% to +0.01%, worst day −0.03%), 1h Spot −0.05%/day (worst day −0.20%), and calm 6h Bid-Ask −0.21%/day (worst day −0.83%, 37 reads). The later three days are −0.01%, −0.05%, and −0.27%. Every mean is negative or the interval includes a loss. The ungated books are worse. Nothing clears.

Ruin is a 24h end at or below −80%, on the same 139 coins. The age rule is under 12h. On the later 56 it catches 5 of 7 ruins and falsely rejects 3 of 13 coins that ended positive. Adding top-10 at or above 25%, or bundler supply at or above 25%, catches no extra ruin there and adds false rejects. Dev holdings at or above 25% changes nothing. A negative 1h net flow catches one more ruin and falsely rejects 8 of 13. The earlier half does not rescue any of them. Shared-funder clusters, mint authority, freeze authority, and LP lock are stored on 32 of 139 earliest reads, so they are not a rule.

What would let those four be scored on this same set: the earliest read (usually a screen) carrying renounced-mint, renounced-freeze, LP locked ratio, and the shared-funder cluster count. No other pull is waiting on these two tests.

### 2026-10-12, 201-mint candles

`c3b68c7` is 201 mint files of 1-minute candles. 139 of them have a full 24h path after an in-universe read. The default stays sit in SOL. Detail is in `docs/mint-candle-oos.md`, `docs/coin-exit.md`, and `docs/avoid-age.md`.

The LP arms were already scored on a SOL-quoted 5-minute cache that covers 72 of 73 LP pools. Re-running that selector changes nothing: still SOL on all 123 scored reads. The 1-minute files are in USD, about 120× the read's p0, so they are not a raw join. Pinned so the minute at the read equals p0, the same four days are 1h Bid-Ask −0.01%/day (90% −0.03% to +0.02%), 1h Spot −0.16%/day (90% −0.27% to −0.04%), calm 6h Bid-Ask −0.25%/day (90% −0.48% to −0.03%). Later-day holds are −0.01% at 1h, −1.19% at 6h, −6.36% at 24h. No arm's verdict flips. The earlier red LP book was not a small-sample artefact.

The coin-exit sample was the small one. On the first 46 mints, a 24h hold looked green. On these 139 it is −4.56%/day overall and −22.62%/day on the later 56 (90% −36.81% to −7.28%, drawdown −68%). The 30% stop and the 50% take-profit lose on that later slice too. None is adopted.

An age avoid, using the card's buckets and not fit on this sample, does not beat sitting. Sitting out coins under 12h catches 10 of 15 later-slice ruins and wrongly rejects 3 coins that ended up. The book is still −8.26%/day (90% −13.45% to −3.06%), and the worst coin it still holds ends at −92%. Sitting out everything under 72h leaves a −68% end and a negative mean. Adopted: none.

Still waiting on the data agent: `positions_sol_only_after.jsonl.gz`, and `call:<id>` paths after 00:15 UTC 12 Oct.

### 2026-10-11, harvest-window fees versus base fee times volume

`3b864b9` on `data-snapshot` is the harvest-window hourly file: 1,800 pools, 725,306 hours, $67.5M of fees, `tvl_usd` null on every row. The capture multiple stays blank. Detail is in `docs/fee-rate.md`.

What the file does answer: fees charged that hour, divided by volume times the position's base fee. On 430,649 hours with at least $100 of volume the median ratio is 0.95× (10th 0.90×, 90th 1.16×). The volume-weighted mean is 1.20×. The median across pools is 1.32×. Over each position's own hours, short holds are 1.27× charged and 1.13× after the protocol fee; holds past 24h are 1.02× and 0.92×. The later 40% by open time is 1.32× charged and 1.17× after protocol. Base fee times volume is the right order. The dynamic fee is a modest uplift on the busier hours. It does not replace the 0.080 in-range share from the candle walk-forward, and it does not move the 1h book off sit in SOL.

Still running on the data agent's machine: SOL-only positions closed after 2026-09-28, the rest of the 1-minute candles, and the forward TVL log. Call paths start after 00:15 UTC 12 Oct. Next when a position is open during a logged TVL hour: the capture multiple. The post-cutoff positions are also what can show a wallet in the pool at a read.

### 2026-10-11, real closed positions

Status at the time of that pass. Done: the age card, Jev off the vote, the walk-forward on the candle sim, the five queued tests, and the selector. All of them sit in SOL. The harvest-window fee file had not landed yet.

The 383,435 closed SOL-only positions (`a4b5b97`) are scored in `docs/real-positions-oos.md`. A 1-hour close is a hold of 0.5h to 1.5h. On the later 216 days that book is +0.06% per pool-weighted day, the 90% interval is +0.02% to +0.12%, and the cost versus sitting is inside the noise. Narrow (≤40 bins) and wide (≥80 bins) 1-hour closes do not clear the interval. Holds of 6–24h and holds past 24h look greener on the later days, and the selector sits on 6–24h for 434 of 479 scored days because that train record clears the numeric bar. The hold is known at the close, not at the open, a position still open on 2026-09-28 is missing, and the earlier path of holds past 24h drew down 81%. Nothing is proposed.

### 2026-10-11, strategy selector

The menu is in `src/dexter/quant/selector.ts`. For each read the capital choice is sit in SOL, 1h SOL-below Bid-Ask, 1h SOL-below Spot, or a 6h Bid-Ask offered only when the coin is at least 48h old and the prior 6h return is inside ±20%. Watch and avoid deploy nothing, so a tie with SOL stays in SOL. An arm is eligible only from earlier days, and only if the mean is above 0, the 90% interval is above 0, drawdown is inside 10%, the worst decile is inside 5%, and at least half the days are positive.

On the 123 reads after the first three days, the selector chose SOL every time. Always-on 1h Bid-Ask was −0.05%/day, always-on 1h Spot was −0.26%/day, and 6h Bid-Ask only on the calm pools was −0.29%/day. None beat sitting. The coin line and the lookout line now say `selector: sit in SOL`. Detail is in `docs/selector.md`.

### 2026-10-11, the five queued tests

Nothing proposed. The default stays sit in SOL. Detail is in `docs/queue-oos.md`.

- **Consistent LP wallets.** The harvest's last close is 2026-09-28 15:13 UTC. The first LP read is 2026-10-02 12:12 UTC. All 383,435 positions were already closed, so presence at the read is zero on every pool. The live open-portfolio call is who is in the pool now, and it was not used to explain those reads. This waits on the post-28-Sep harvest already running: a position open across the read is the flag.
- **Fee burst.** Prior 10-minute volume and 24h fee/TVL, fit only on earlier days, deciding a 1h Bid-Ask hold. The fit sat out on all 5 scored days. On the later reads, 24h fee/TVL correlates +0.47 with the next hour's active-bin fees, and the 10-minute volume correlates +0.01. The fee ranks the fee. It does not pay for the inventory, so the book does not beat sitting.
- **Spot versus Bid-Ask, 1h, active-bin fees.** Later days: Bid-Ask −0.03%/day (90% −0.06% to −0.00%), Spot −0.16%/day (90% −0.27% to −0.05%). Earlier days are red for both, and Spot is the larger loss.
- **Shared-funder supply.** The MELT half this snapshot stores, summed on the earliest spot read that has holder groups (106 coins), added to age. At 6h and at 24h the add-on does not beat age and does not beat sitting. Jito bundle ids are not on the reads, so that half was not fit. The pre-migration tape is not something to stand up for this sample.
- **Meta-label.** Primary is age at least 72h. Secondary is top-10 and 1h net flow, fit only on earlier coins the primary would have taken. 6h mean −0.22%/day, interval crosses zero, cost above sitting. 24h mean −1.57%/day on two deployed days.

### 2026-10-11, walk-forward before any default change

Nothing proposed. The printed decision stays sit in SOL. Detail is in `docs/walkforward-oos.md`.

LP, SOL-below, Bid-Ask, down 50%. Fees are the base fee times volume times the share of our capital in the bins that candle actually traded, over TVL at the read. On the completed 1h paths that share is 0.080 of the old pool-average fee. Out of sample is 6–10 Oct, 3 days, pool-weighted:

| rule | mean/day | 90% interval | positive days | max drawdown |
| --- | ---: | --- | ---: | ---: |
| no LP | 0 | | | |
| hold 1h | −0.03% | −0.06% to −0.00% | 1/3 | −0.10% |
| stop inside 1h | −0.03% | −0.06% to −0.00% | 1/3 | −0.10% |
| out of range inside 1h | −0.01% | −0.01% to +0.00% | 1/3 | −0.02% |
| hold 6h | −1.27% | −2.16% to −0.38% | 0/3 | −3.79% |
| stop inside 6h | −1.35% | −2.33% to −0.38% | 0/3 | −4.03% |
| out of range inside 6h | −0.20% | −0.40% to −0.00% | 1/3 | −0.62% |
| volume dying inside 6h | −1.26% | −2.15% to −0.36% | 0/3 | −3.74% |
| hold 24h | −6.70% | −8.04% to −5.36% | 0/3 | −18.83% |
| stop inside 24h | −6.52% | −8.35% to −4.69% | 0/3 | −18.37% |
| out of range inside 24h | −0.19% | −0.38% to +0.01% | 2/3 | −0.57% |
| volume dying inside 24h | −4.40% | −5.99% to −2.82% | 0/3 | −12.71% |

The earlier four days are red on every one of those rules. Leaving the range is the least bad exit and it still loses to doing nothing.

Coins, first in-universe read, end return, false yes costs 3× the loss. Age alone and age plus bundler supply, deployer supply, top-10, holder count, or 1h net flow were fit only on earlier days. None clears three deployed days with the interval above zero and a cost below sitting. Two prints are green and still not proposals: holder count at 6h is +0.13%/day on two days and costs more than sitting; 1h net flow at 24h is +1.25%/day on two days. Age at least 72h, on the later coins, is −3.1% at 6h and −3.9% at 24h. Insider supply is on 47 coins and only one scored day. Deployer launch count is 28 coins on a single day, so it was not fit.

The forward TVL hour (`8596be9`, 2026-10-11 21:00 UTC, 107 pools) does not overlap the harvest, which ends 2026-09-28. The capture multiple stays blank. Harvest-window fees versus base fee times volume are in `docs/fee-rate.md`.

### 2026-10-11

Nothing adopted. The champion on the coin question and on LP remains sitting in SOL.

- **Age still beats the three-input drop model out of sample.** Walk-forward on the refreshed snapshot (`e0e865b` outcomes, `51fd35c` candles), fit only on earlier days: 1h drop, 352 reads, 4 days, age AUC 0.89, Brier 0.079, against the fixed three inputs AUC 0.87, Brier 0.081, base-rate Brier 0.107. Jev's column on the 103 reads he answered is AUC 0.74. On whether the 24h end is positive (245 reads, 3 days) age is AUC 0.54 and the three inputs are 0.55, both next to the base rate. The auto-picker that chose 3 of ~90 features is off in `walkForward`. `dropModel()` still refuses to write unless a coin split beats age with the interval above 0.
- **Every age band still has a negative median 24h end** on the earliest in-universe read (0–6h −96%, 6–12h −62%, 12–24h −45%, 24–72h −42%, ≥72h −7%). The scoreboard now uses that first read, not every later read of the same coin.
- **Pre-registered misses, not a model.** 4 of the ≥72h coins with a 24h path still hit −70% (4/57). 4 of the <6h coins did not (4/19). Counts land in `data/quant/misses.json` the next time `score` or `outcomes` runs.
- **1m exits on the 46 Gecko candles pulled so far do not clear both halves.** Rules were locked first: hold 24h, stop at a 1m low 30% under entry (fill at that close), take profit at a 1m high 50% over entry and do not reopen. The later 40% of coins (19 coins, 4 days): hold mean +17.9%/day with the interval crossing zero and drawdown −20%; the stop mean −9.3%/day, drawdown −43%, and it costs more than sitting on the same path (0.75 against 0.16); the take-profit mean +30%/day on that slice alone, while the earlier 27 coins draw down −15% and the interval includes a loss. A form has to clear both halves. None does. Hold's full-sample sum is 88% one coin (Agency, +1630%). These 46 mints are the most-read ones, not the universe. Detail in `docs/coin-exit.md`.
- **The held screen still does not beat sitting out.** First scored row per coin: 32 confirmed, median 24h end −7.3%, 41% positive; 18 not confirmed, median −7.1%. The positive mean on the confirmed set is the right tail. Thresholds stay where they are.
- **Fee capture stays unmeasured.** The harvest numerator is in `docs/capture.md`. Historical pool TVL does not exist on the endpoints we can call. Forward hourly TVL for the deepest SOL pool was requested on this PR.

Still blocked, and already asked: `call:<id>` paths after the windows close (h6 after 00:15 UTC 12 Oct, h24 after 18:12 UTC 12 Oct, h72 after 18:12 UTC 14 Oct); SOL-only positions closed after 2026-09-28; the rest of the 1m candles (46 of ~350, already pushing); hourly TVL from now on. No rule left on this snapshot is both unblocked and untested.

Snapshot: `data-snapshot` at `80c7366` (11 Oct 2026), scored against code on `main` at `67a363a`. Later labels are `e0e865b`. Analysis only. No orders, no wallet code, no keys. Scripts: `scripts/analysis/improvement_checks.py` (offline, on a copy of `data/quant`), `scripts/analysis/lp_fee_pilot.py`, `scripts/analysis/lp_variants.py`, `scripts/analysis/lp_sweep_rules.py`, `scripts/analysis/capture_score.py`, and `scripts/analysis/coin_exit.py`. Figures below are from those runs unless noted.

The product is two yes/no answers per coin: LP (SOL-only, below price, Meteora DLMM) and coin. The current loop optimizes a third question, "does it fall 30% in the next hour?", and that question's skill is coin age. Age does not pick pumps. It picks who dies. Treating a better 1h AUC as progress makes the coin decision worse, because the coins that wick up are the same young coins that go to zero.

## Do these three first

The checks in [What the extra scan changes](#what-the-extra-scan-changes) and [What the 12-month LP sweep adds](#what-the-12-month-lp-sweep-adds) do not reorder these three. The Meteora data API is free, and it is how item 3 gets answered. Fee caps, mcap tiers, both stables triggers, wider ranges, a trailing-return gate, the loopholetape pool rule, and a 75% stop were tested on this snapshot. None of them is an LP-yes. A one-hour hold and a single take-profit change the hurdle inside the sim. They do not replace the capture measurement. Top-10 under 25% and "the deployer already survived once" are not a fourth input.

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

## What the extra scan changes

Four claims, weighed against the same snapshot. Rank is unchanged: age card, then cut Jev's vote, then measure fee capture before any LP-yes. The tests below are why the new material does not jump that queue.

### The data API works, and it is cheap. `total_claims` is not the 2.2× answer.

`scripts/analysis/lp_variants.py` hit `https://dlmm.datapi.meteora.ag` with no key. All of these returned 200: `/portfolio`, `/wallets/{wallet}/pools/{pool}/total_claims`, `/positions/{pool}/pnl`, `/positions/{addr}/historical`, `/portfolio/total`. Latencies on one call were 0.3–1.1s. `total_claims` is the lifetime sum for that wallet in that pool (`fee_claim_count` was 130 on the sample, rewards 0). It is not fees during a position's open-to-close, and it is not a ratio to the pool's fee/TVL. `/portfolio/total` is all-time closed PnL. The object that can answer capture is still `allTimeFees` on `/positions/{pool}/pnl`, divided by the sim's fees over that position's own candles and its own price range.

Cost of the check that was actually run: 802 chunks of 5m candles, one per pool from six hours before its first read to 24 hours after its last, finished in 66s. A bounded capture study, not a full history (one top wallet has on the order of 25,000 closed positions; do not page that): 12 wallets, two portfolio pages, one closed-position page on the SOL-sided pools those pages return, `/historical` on the SOL-only positions, and 5m candles over each position's open-to-close. That is on the order of 1,500 GETs. At the pace this run sustained it is a couple of minutes. Free. No Helius, no `lpOwners`.

The resim of the current strategy on those candles matches `lp-outcomes.json` on all 228 reads (median absolute error under 0.01 percentage point). Pool-weighted −50% Bid-Ask is −1.8% at 6h and −9.8% at 24h, the same numbers as the stored sim. Variants below are not a second fee model. They are the same formula with a different range, shape, or exit.

### Fee cap, $5M, and the stables trigger do not beat doing nothing

Thresholds were fixed before the run. Fee/TVL 24h on these reads has median 19% and 75th percentile 42% (the field is already in percent). The pool split is the same one as above: rules scored on the later 30 pools. "Take only those" is the mean on the fires. The book that sits out otherwise is closer to zero only because the skips are scored as zero.

| rule, later pools | pools | 6h if you take it | 24h if you take it |
| --- | ---: | ---: | ---: |
| always SOL-below | 30 | −1.4% [−2.2%, −0.4%] | −8.2% |
| fee/TVL 24h < 20 | 17 | −0.7% [−1.5%, +0.1%] | −4.7% |
| fee/TVL 24h < 35 | 21 | −0.4% [−1.0%, +0.1%] | −5.0% |
| mcap ≥ $5M | 8 | +0.2% | +0.7% |
| mcap ≥ $5M and fee/TVL 24h < 20 | 8 | +0.2% | +0.7% |
| stables | 7 | −0.9% | −3.0% |
| nothing |  | 0 | 0 |

The two mcap lines are the same 8 pools. Every later pool above $5M already had 24h fee/TVL under 11% (median 2.6%), and every one of those reads was older than 96h (median age 713h). Flat, on old calm pools. On all 27 pools above $5M, 6h is 0.0% [−0.2%, +0.3%] and 24h is −5.0%, because the large-cap pools that were also hot are still in the left tail. Adding the fee cap back (24 pools, age median 281h) gives +0.3% at 6h and +0.2% at 24h. That is the calm/old result with a ticker-size fee credit, exit costs ignored. It is not an LP-yes. Eight pools whose results sit inside a tenth of a percent cannot establish an edge.

The fee cap avoids the ugly slice and still loses. Fee/TVL 24h ≥ 35% is 31 pools, age median 28h, SOL-below −4.3% at 6h and −17.8% at 24h. Under 20% on all 44 such pools is −1.1% at 6h [−2.1%, +0.3%] and −3.3% at 24h. Less bad than always-on. Still not better than nothing at 24h.

Stables, pre-specified as drawdown from the 4-day high ≥ 40% (or mcap/ATH ≤ 0.5), and 6h range ≤ 35%, and age ≥ 24h, and 1h buys and sells both positive with the smaller at least 30% of the larger. On the later pools the tight-range clause is what binds: 22 pools were "deep", 7 were also tight, and all 7 of those already had two-way flow. Result −0.9% at 6h and −3.0% at 24h. On all 21 pools that pass, −0.3% [−0.6%, +0.2%] at 6h and −0.8% at 24h, age median 335h. Same conclusion as the earlier calm/old card. The dumped-then-sideways trigger, on the pools the volume sweep actually saved, is a flat old coin. It does not pay.

Bin step 100 is a slice, not a strategy. The sim's 40 geometric bins are not the pool's bin step. Step 100 is 36 of 73 pools and is the worse half: −2.5% at 6h [−4.0%, −1.1%] and −15.2% at 24h, against −1.1% and −4.6% for every other step. Step 100 and fee/TVL 24h ≥ 35% is −3.5% and −15.6% (25 pools, age median 28h). The −49% trade is not in this file. The condition that trade sat in is the left tail we already had.

### Wider Bid-Ask lowers the hurdle. It does not show that the LP made money.

Shape only changes inventory. `simulate` pays `base fee × candle volume / TVL × fraction of the candle inside [lo, hi]`, and that formula does not look at bin weights. A wider range is "in range" more often, so it is handed almost the same pool-average fee as the narrow one (24h fees are +3.5% at −50% and +4.4% at −90%). Bid-Ask puts more of the capital further from price, so less of it converts when the coin drops. Spot converts more. That inventory comparison is fair. The fee dollars are the assumption item 3 exists to test, and they are a worse assumption for a wide position, because most of the capital is not in the active bin.

Later 30 pools, pool-weighted:

| setup | 6h | 24h | 24h position | 24h fees | fee multiple to break even at 24h |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bid-Ask −50% (current) | −1.4% | −8.2% | −11.7% | +3.5% | 3.4× |
| Spot −50% | −3.6% | −11.3% | −14.8% | +3.5% | 4.3× |
| Bid-Ask −75% | +0.7% [+0.4%, +1.0%] | −0.1% [−1.6%, +1.3%] | −4.3% | +4.2% | 1.0× |
| Spot −75% | −1.1% | −4.2% | −8.4% | +4.2% | 2.0× |
| Bid-Ask −90% | +1.1% [+0.9%, +1.4%] | +2.6% [+1.9%, +3.3%] | −1.6% | +4.3% | 0.4× |
| Spot −90% | −0.1% | −0.8% | −5.1% | +4.3% | 1.2× |

Spot is worse at every width. Bid-Ask is the shape to keep inside this sim. On all 73 pools, Bid-Ask −90% is +1.5% at 24h [+0.8%, +2.3%], of which the position is −2.8% and the fees are +4.4%. Break-even capture falls from 3.8× on the current −50% range to 0.65×. The interval excludes zero only if the position really collects something close to the pool-average fee while covering ninety percent of the downside. If a wide Bid-Ask collects a small fraction of that, the +2.6% disappears and what remains is the −1.6% inventory loss. Do not flip LP to yes on this table. Do change the capture study: report the multiple separately for a range near the price and a range far below it. The 2.2× hurdle is a property of the −50% shape, not of SOL-below in general.

−75% Bid-Ask on the later pools ties nothing at 24h (interval includes zero, break-even about 1×). That is the honest middle. It is not a rule to ship.

### The 75% stop does not help. Volume dying loses less and still loses.

Both are variants of the current −50% Bid-Ask, hold-to-horizon as the control. The stop fires on the first 5m candle whose low marks the position under 0.75 of entry, fills at 0.75 unless the close is already worse, and stops the fees there. On the later pools it fires on 6% of reads by 6h and 39% by 24h, and the result is −1.9% at 6h and −8.3% at 24h [−10.9%, −6.0%], against hold −1.4% and −8.2%. It locked in the dip. On all 73 pools it trims 24h from −9.8% to −7.3% [−9.0%, −5.7%]. Still a loss.

Volume dying: after the first hour, exit at the close of the first candle whose trailing hour of volume is under 25% of the first hour. Later pools: exit rate 16% by 6h and 78% by 24h, result −1.3% at 6h and −4.7% at 24h [−6.9%, −2.1%]. Less bad than holding the day, because you leave. The interval still excludes zero on the downside. This matches the pilot (median hold about 8h) and it is not an edge.

Exits on bundler selling and on net buys turning negative are not in the 5m candles. They were not tested. A post-read tape of who sold would be a new dataset, and it does not belong ahead of the capture study.

### Insider supply, top-10 under 25%, and a deployer who already survived

MELT (arXiv 2602.13480, github.com/git-disl/MELT) clusters wallets three ways: same transaction, same non-exchange funder, same Jito bundle id. At migration, bundled accounts hold 36.5% of supply on average, and merging those bundles lifts the top-10 holder share by 24 percentage points on high-risk launches against 6 points on low-risk ones. Raw top-10 is the concealed number. The feature worth having is "coordinated supply still held," and it is not free. Their feature build reads a parsed pre-migration tape plus the bundle file; the raw transactions are described as over 1TB. Dexter does not store funder clusters or Jito bundle ids. Do not stand that pipeline up to feed a model this snapshot cannot score.

What we do store, tested on the first read per coin, inside age bands so it cannot rediscover age:

- GMGN top-10 is under 0.25 for 86% of the 90 first reads that have both the field and a 24h path (median 0.18). There is no contrast at the age the claim is about. Of coins aged 1–2h, 3 have a 24h path, all have top-10 under 0.25, and all three reached −70% (median end −100%). Aged 1–6h: 12 coins, all under 0.25, 75% reached −70%. Aged ≥ 72h, the 10 coins with top-10 ≥ 0.25 had a 0% rate of −70% and a median end of −16%; the 29 under 0.25 had 7% and −7%. Concentrated old coins did not die more. The cut does not predict survival here. It is the common case.
- GMGN dev-team holding, the screen-wide "supply still with the dev" field. Under 24h: 15 coins with dev-team > 0, 73% reached −70%, median end −100%, against 21 coins at 0, 43% and −59%. That is the young-coin death rate, a bit worse when the dev is still in, on 15 coins. At age ≥ 48h the −70% rates are 9% and 8%. Not an input.
- `launch_forensics.insiders_hold_pct` is populated on 106 reads from 11 Oct (median 0, about 40% positive) and none of those reads have a 24h path. Untestable until those outcomes exist.
- "Deployer has a prior surviving token" is not in the snapshot. `launch_forensics.dev` is a string, an address, on 98 reads. `dev_launches_7d` does not overlap a 24h path on any first read. A count of launches in the last week is not a survival record.

Leave this off the model. If coordinated supply is computed later, it is a dossier column, scored inside an age band, on a week that was not used to decide the cut. It does not outrank age, and it does not outrank filling the 24h column for the 11 Oct reads that already have the vendor's insider number.

## What the 12-month LP sweep adds

`https://api.loopholetape.com/v1/stats/meteora-lp` returned 200 with no key (schema `loophole-tape/stats/meteora-lp/1`, generated 11 Oct 2026). The figures below are that JSON, not a retelling.

October 1–11, 89,132 positions, 491 wallets, 1,198 pools: result after their 1.5% token-leak charge is +0.14% per deposited dollar, median hold 0.63h. Gross result is +0.26%. The earlier window, 6–15 Sep, is +2.06% after the same charge, on 54,077 positions. Their own limits say that earlier window is the histories of wallets still active on 30 Sep, so wallets that quit are missing and the +2% is flattered. Regime is the largest gap in their file. It is not a gap we can replay: this snapshot has no September positions.

Quote-only (a bid under the price) is +0.12% after the charge, median hold 0.54h. Token-only is −1.21%, median hold 0.9h. Same direction as SOL-below versus token-above here. Their fee/TVL 10–30% bucket is +0.37% and over 100% is −0.41%, both after the charge, at those short holds. Prior 6h move down more than 50% is +0.65% on 1,565 positions. Turnover under 0.05× TVL in an hour is −0.33%.

The composed rule (pool 1–10 days old, 24h fee/TVL at least 10%, 6h price not down more than 10%) was found by looking at 51 cells. On the September window they wrote it down before the pull and then did not hold it: the rule was +1.17%, and pools under a day old were +2.22%. The forward read, positions opened 30 Sep through 7 Oct, prints +0.496% with 6 of 7 days up, and the tape sets `cell_bar_met` to false. Treat +0.50% as a printed forward number that missed their bar, not as a rule that cleared it.

### Our days, and a gate that opens onto the next loss

Stored −50% Bid-Ask, pool-weighted, by the UTC day of the read. Seven days have a finished 24h path. 7–8 Oct and 11 Oct are absent (no saved LP read, or the 24h path had not closed).

| day | pools | 6h | 24h |
| --- | ---: | ---: | ---: |
| 2 Oct | 21 | −2.1% | −13.9% |
| 3 Oct | 22 | −4.1% | −8.4% |
| 4 Oct | 16 | +0.7% | −13.2% |
| 5 Oct | 24 | −0.4% | −5.0% |
| 6 Oct | 15 | +0.3% | −4.4% |
| 9 Oct | 20 | +0.4% | −2.2% |
| 10 Oct | 18 | −2.1% | −5.7% |

24h is negative every day. The best 6h day is +0.7%. Nothing in this file looks like their September +2%.

The gate was fixed before the run: pool-weighted 6h SOL-below of reads whose 6h window has already finished, looking back 48h, open only if that mean is positive and at least 5 pools are in it. It is defined on 180 of 228 reads. When it is open (45 reads, 31 pools) the next 6h is −2.1% [−3.3%, −0.8%]. When it is closed, the next 6h is −1.3% [−2.5%, +0.2%]. The book that sits out when the gate is closed is −0.8%, which beats always-on (−1.9% on those reads) by skipping, and loses to doing nothing. 10 Oct is the illustration: the trail was +0.4% and the day's own 6h was −2.1%. A 1h trail over the prior 24h never closes, because the 1h sim is positive on every day, so the gate is "always on" and copies the unconditional +0.2%. Do not arm a regime gate on this sample. Do keep a one-line daily realized LP result, so the gate can be tested when a second regime is actually in the file.

### Hold length is the loss. Take-profit once ties zero. Reopening does not.

Same candles as the shape test, Bid-Ask, no exit. The 6h row matches the stored sim (median absolute error under 0.01 percentage point).

| hold | −50% position | −50% fees | −50% net | −90% net |
| --- | ---: | ---: | ---: | ---: |
| 0.5h | −0.12% | +0.19% | +0.07% [0.0%, +0.1%] | +0.2% |
| 1h | −0.14% | +0.33% | +0.19% [+0.1%, +0.2%] | +0.3% |
| 2h | −0.46% | +0.60% | +0.14% | +0.5% |
| 6h | −3.3% | +1.5% | −1.8% | +1.1% |
| 24h | −13.3% | +3.5% | −9.8% | +1.5% |

The 1h number is positive on all seven days, including 3 Oct, the worst 6h day. It is a fee meter, not a regime. Break-even capture at 1h is 0.4× the pool-average fee the sim grants, against 2.2× at 6h and 3.8× at 24h. Their measured October book, +0.14% at a 0.63h median hold, is the same size as this 0.5–1h sim. That is a consistency check. It is not proof the sim's fee dollar is the real fee dollar. By 6h the inventory has overtaken the fees. By 24h every day is red.

Take-profit: first 5m candle whose high trades above the top of the range, fill at that close, do not reopen. On −50% it fires on 74% of reads inside an hour and 91% inside 6h. Result at 6h is +0.0% [−0.1%, +0.2%]: position −0.3%, fees +0.3%. At 24h it is −0.0% [−0.3%, +0.3%], against −9.8% for holding. The exit cuts the loss. It does not beat doing nothing. The 75% stop, alone, is still −1.9% at 6h and −7.3% at 24h. Price going back above the range is the exit that matters in this sim. A level at 75% of value is not.

Reopen compounds a new SOL-below range at each take-profit close. On −50% that is −3.0% at 6h [−4.2%, −1.6%] and −12.6% at 24h, about 10 rolls by 6h and 15 by 24h. Rolling up a range that converts on the way down compounds the inventory loss. On −90% the same loop prints +1.9% at 6h and +3.9% at 24h [+2.3%, +5.5%]. That is the unproven pool-average fee, collected once per roll. Do not ship the reopen. One exit, then stop, is the variant that ties zero.

### Their rule, the buckets, mcap, and the tighter stables trigger

The rule on our reads: pool age 1–10 days, 24h fee/TVL ≥ 10%, 6h return ≥ −10%. 49 reads, 24 pools. Stored 6h −1.9% [−3.6%, +0.3%], 24h −7.6% [−12.1%, −2.7%], 1h hold +0.2%, the same cent as every pool. On the later 8 pools: 6h −0.2% [−1.4%, +1.3%], 24h −6.4% [−12.2%, −0.4%], 1h +0.2%. Pools under a day old are the contrast they used: 6h −3.1%, 24h −22%, and at 1h they are +0.3%, slightly above the rule, because the sim pays more fees on the hotter young pools. We do not reproduce +0.50%. At the hold they actually use, the rule is indistinguishable from "LP everything for an hour."

Their fee buckets, at our 1h sim and then at the stored 6h and 24h: 10–30% is +0.3% / −2.2% / −8.6% (27 pools). Over 100% is +0.3% / −4.6% / −24.6% (10 pools). The short-hold +0.3% matches the size of their +0.37% and does not match their −0.41% on fee/TVL over 100%, because our fee formula pays the hot pools more. The 6h and 24h columns do match the warning: hotter is worse if you stay. Prior 6h down more than 50% is 5 reads and 4 pools. Their +0.65% is not testable here. Turnover under 0.05× is 8 pools, 6h +0.3%, not their −0.33%. The sweep is hot pools, so that bucket is the thin edge of the sample.

Pool age, which is the part of their table that shows up cleanly: under a day, 24h is −21% to −23%. Three to ten days is +0.5% at 6h and −1.4% at 24h (19 pools). Ten to thirty days is +0.9% at 24h (15 pools, and they agree with each other, so the interval is tight). Over thirty days is −0.5% (8 pools). The +0.9% is the calm-old fee credit again. It is not a new rule, and it dies as a reason to stay once you remember the fee is simulated.

Mcap, pool-weighted SOL-below:

| mcap | pools | 1h −50% | 6h | 24h |
| --- | ---: | ---: | ---: | ---: |
| under $1M | 21 | +0.3% | −5.6% [−8.6%, −2.0%] | −14.8% |
| $1–5M | 41 | +0.2% | −0.8% [−1.7%, +0.5%] | −15.2% |
| ≥ $5M | 27 | +0.1% | 0.0% [−0.2%, +0.3%] | −5.0% |

At one hour, mcap does nothing. At a day, $1–5M is as bad as under $1M. The practitioner band (pool at least a day old and mcap $1–5M, 29 pools) is +0.2% at 1h, −1.5% at 6h [−2.7%, +0.2%], and the −50% reopen at 6h is −2.6%. Wide −90% on that band is the fee-credit result from the previous section (+1.2% at 6h). Meridian's claim that mcap and raw volume are weak is right for the one-hour question and wrong for a hold to 24h, where small and mid caps are the loss. Top-LP win rate inside the pool is not on these dossiers. Lower volatility is the calm-old flat line we already have. Neither becomes an input.

Stables v2, fixed before the run: already down at least 50% from the 4-day high or from ATH, then 2h range ≤ 15% and 6h range ≤ 25%, with two-way 1h flow. The tight-range clause binds: 54 pools were down that far, 15 were also tight, and all 15 had two-way flow. Stored 6h −0.3% [−0.8%, +0.3%], 24h −0.5% [−1.8%, +1.0%], 1h +0.1%. Same answer as the looser stables rule. Flat, not a pump, not an LP-yes.

What changes in the LP work, and only there: mark the capture study, and any forward log, at about one hour and at the first trade back above the range. A 6h or 24h hold is the wrong success test for a book whose real median hold is under an hour. The outside estimate for "small wallets, this month, short holds" is +0.14% after their charge, not 2× fees, and the +2% month is not in this snapshot. Still no LP-yes until the fees are the position's own claimed fees.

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
- The idea that the next edge is a fourth input. The binding constraint is the label and the event count, not the dossier. Top-10 under 25% is the common case (86% of scored coins) and the young coins under that cut still go to −70%. A MELT-style coordinated-supply feature is a pipeline, not a column we already have.
- Shipping a wider SOL-below because Bid-Ask −90% prints +2.6% at 24h on the later pools. That number is +4.3% of simulated pool-average fees against −1.6% of inventory. The fee term does not know that the capital is sitting far from the active bin. The capture study has to measure it before anyone trades it.
- A 75% value stop, or a volume-dying exit, as the fix for SOL-below. On the later pools the stop matches the loss and the volume exit is still −4.7% at 24h. The exit that ties zero in the sim is a single take-profit the first time price trades back above the range, and then no reopen. Reopening a −50% range is −3.0% at 6h and −12.6% at 24h.
- A trailing realized-LP gate. When the prior 48h of finished 6h results were positive, the next 6h was −2.1%, worse than when the trail was negative. The 1h trail never turns off.
- The loopholetape pool rule (1–10 days, fee/TVL ≥ 10%, 6h return ≥ −10%) as an LP-yes. It was one of 51 cells, it lost to younger pools on the window where it was written down, the forward bar is unmet, and on our later pools it is −0.2% at 6h and −6.4% at 24h.

## The plan you wrote, against this

1. **Grades from historical band odds, recomputed after outcomes.** Do this. The band is age, the odds are three numbers (1h drop, 24h ruin, 24h wick), and the median end is on the card so a wick cannot masquerade as a buy. Recompute from `outcomes.json`, not from a refit.

2. **Two-sided reads, P(drop) and P(pump).** Do this, with those definitions. They move in opposite directions with age. A single score cannot be both.

3. **Per sweep: outcomes, refit, adopt only if better out of sample, score every rule against the baseline, retire what loses after 20 calls.** The factory is right. Point it at the 24h coin question and at LP-versus-nothing, and make the champion "age" (or "do nothing", for LP) rather than "the base rate". A rule that beats the base rate and loses to age is not an adoption. Twenty calls is the wrong retirement threshold; use the power table. Kill the auto-picker before the factory runs, or the factory will adopt `dev_bundled_7d`.

4. **Real LP fee capture from Meteora positions, yours and top LPs.** This is the LP work. The endpoints answer 200 with no key. A bounded study is on the order of 1,500 GETs, a couple of minutes, and it must not page a wallet's entire closed-position history. `total_claims` is lifetime fees for a wallet in a pool, so it is the wrong numerator. The pilot shows top LPs roughly flat. It does not show the multiple. Build the contemporaneous comparison, split by width, and mark it at about one hour and at the first trade back above the range. A −50% hold needs 0.4× the sim's fee to break even at 1h, 2.2× at 6h, and 3.8× at 24h. The −90% shape's lower hurdle still assumes the sim's pool-average fee. Do not run the on-chain owner scan. The fee cap, the mcap tiers, both stables triggers, the loopholetape rule, and a trailing-return gate were tested. They tie zero, or they lose, or they open onto the next red day.

5. **GMGN 1m candles cross-checked against pump.fun, phantom spikes dropped.** Needed before any chart feature, including a Gecko-confirmed version of the drawdown bucket above, enters a rule. Not needed for the age card. The 1h label is already Gecko minute bars, with the quote-token mismatch check in `score()`.

6. **Misses become test cases.** Cheap, and only after the card exists, so there is a number that was wrong. A miss is a coin whose bucket said one thing and the path did another, stored with the read timestamp. It does not create events.

## After those three

4. **Fill 24h and 72h paths, paced.** `outcomes()` is the label factory. Gecko is the bottleneck (a 444-read fetch already ran past an hour). One call per pool covers many reads; the code does this. Finish the partial 72h column before inventing features. Cost: Gecko 429s, not GMGN bans.

5. **Keep the lookout as a sampler, not a decision.** It is the only list that can see a coin after it leaves the volume board, which is the only place a real "dumped then floored" setup can show up. Eleven coins were added on 11 Oct. None have a path. Let them age 48h, score them with the same card, and do not fit `LOOK`'s thresholds (fall 50%, band 35%, bundles ≤ 2%, model ≤ 10%, TVL ≥ $30k, swing ≤ 40%) on this list. isitbundled does not cover non-pump.fun launches; a null scan is "unknown", and the code already treats unknown as bundles-not-out. Leave that. Cost per recheck: one GMGN kline, one isitbundled batch, one devflow (Helius, Alchemy fallback, last 100 transactions), one Meteora pool query. Cap the list at the 7 days you already set.

6. **One-row-per-coin in `scoreboard`.** It currently averages every read with a 24h path, including out-of-universe reads, against calls. Restrict it to the universe and to the first read of each coin, and print the age-band baseline next to the call. Otherwise a call on a 4h-old coin "beats the baseline" by matching the young-coin wick rate.

7. **Miss file.** A short JSON appended when a bucket is wrong by a pre-registered amount (for example the coin was ≥ 72h and the 24h low was ≤ −70%, or it was < 6h and it did not die and the median-end claim is what failed). Input to the next card, not a new model.

## What is wrong with the approach, in one place

The hour-scale drop is a real event (49 coins) and age ranks it. The trade is a day to three days, and over that horizon age ranks ruin and also ranks the wick, in opposite directions, with a negative median end in every bucket. Improving the 1h AUC, adding Jev, adding isitbundled's 7-day counts, or refitting three inputs every sweep all spend the next hundred coins on a question you are not trading. The LP sim has already answered "naive SOL-below on hot pools loses if you stay." It loses on all seven days at 24h. At one hour it is +0.2%, which is +0.33% of simulated fees against −0.14% of inventory, the same size as a measured October book of +0.14% at a 0.63h median hold. The fee cap, the mcap tiers, both stables triggers, the 75% stop, the loopholetape rule, and a trailing-return gate were the next search. They tie zero, they lose, or the gate opens onto the next red day. A single take-profit when price trades back above the range ties zero. Reopening does not. A wider Bid-Ask only looks green because the fee formula pays the pool average to capital that is not in the active bin. The open LP question is empirical fee capture over the position's own life, at the hold that was actually used and at that one exit, split by how far below the price the range sat. The open coin question is whether any bucket other than "young" ever shows a positive median end once Agency-sized winners are not allowed to set the mean. This snapshot says no. Raw top-10 under 25% does not change that.
