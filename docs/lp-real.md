# Real Meteora LP outcomes

Read-only backfill of closed DLMM positions from the public Meteora data API (`https://dlmm.datapi.meteora.ag`). No wallet, no signing, no chain owner scan. The command is `npm run quant -- lpbackfill`. It writes `data/quant/lp-real.json` (gitignored) and refreshes `docs/lp-real.sample.json`. Wallet addresses are stored as a four-character prefix.

The wallets are the twelve already in `src/dexter/lp/top_lps.json`, ranked on 2026-09-28 for at least 30 positions, 5 days, and a positive net. This is that set's later history, not a random sample of LPs. Pool-weighted and wallet-weighted means give each pool or wallet one vote after an equal-position average inside it. A large deposit does not outvote a small one.

## What the API can cover

The pool list has 115,345 SOL-quote pools. Sorting by `pool_created_at` and walking backward, 33,551 of them are non-stable memecoin pools created in the past 365 days (newest 2026-10-11, oldest in that window 2025-10-11). The last page of the list still has a real pool from 2024-01-07, so the catalogue goes back further than a year. Epoch timestamps were not in the newest-first pages that cover the year. 225 stable, SOL, and liquid-staking symbols were skipped.

Positions are not listed on a pool. They require a wallet. `days_back` on `/portfolio` rejects anything above 365. For each wallet the run kept up to three SOL-memecoin pools per month, by deposit, at most 36 pools, and the first page of 20 closed positions with at least 0.05 SOL deposited. That is 6,122 positions across 369 wallet-pools. 248 of those pools had further pages that were not read. 5,962 positions are SOL-below (token deposit under 2% of the SOL-valued deposit), 137 are two-sided, and 23 are token-only.

`shape` is null on every row. `/positions/{address}/historical` returns transaction totals, not liquidity per bin, so Spot, Bid-Ask, and Curve cannot be told apart.

## Open-time features

Age, the 6h price change, the prior range, and a constant-supply mcap estimate use only information available at the open. The price is the open of the hourly candle that contains the entry. Ranges and the 6h return use candles that had already finished. `fee_tvl` and `vol_tvl` are null on every row: the API has no TVL at the open and no TVL history. Today's `/pools` fee/TVL was not copied in. Mcap is today's market cap times the open price over today's price, labeled `const_supply`. 2,587 of 6,122 positions have a 6h return. Age is present on every SOL-below row, because it comes from the pool's `created_at`.

Hold buckets below are the realized result of positions that closed in that bucket. They are not a mark of every entry at 6h, 24h, or 3 days.

## SOL-below

Pool-weighted PnL / deposit is **+0.27%**, 90% interval **[+0.12%, +0.43%]**, across 5,962 positions and 199 pools. The position median is +0.05%. The pool-weighted win rate is 77%. Wallet-weighted, the same book is **+0.33% [+0.21%, +0.47%]** across all 12 wallets.

| Hold | Positions | Pools | Pool-weighted PnL/deposit | 90% interval | Median | Win rate |
| --- | --- | --- | --- | --- | --- | --- |
| under 1h | 1,188 | 154 | −0.15% | [−0.32%, −0.01%] | 0.00% | 43% |
| 1–6h | 912 | 155 | +0.04% | [−0.05%, +0.13%] | +0.01% | 81% |
| 6–24h | 1,641 | 167 | +0.14% | [−0.31%, +0.49%] | +0.07% | 92% |
| 1–3d | 1,420 | 155 | +0.57% | [+0.35%, +0.79%] | +0.29% | 87% |
| over 3d | 801 | 119 | +0.06% | [−0.95%, +0.87%] | +0.75% | 81% |

The sub-hour bucket is the one whose interval sits below zero. Hundreds of those closes have a PnL of exactly zero (scratches), and the wins do not cover the losses. The 1–3 day bucket is the one whose interval sits above zero: about half a percent of capital. Past three days the median stays positive (+0.75%) and the pool-weighted mean falls back to +0.06% with an interval that includes zero, which is a few pools losing enough to cancel the typical fee.

By month of the open, the pool-weighted mean is positive in every month from July 2025 through October 2026 except May 2026 (−0.12%, interval [−0.98%, +0.42%], 48 pools). August 2026 is +0.83% [+0.34%, +1.46%] and September 2026 is +0.92% [+0.33%, +1.75%]. Of 398 open-days, 334 have a positive pool-weighted mean. Among days with at least five pools, 252 of 298 are green. A single day still moves: 13 Nov 2025 is −2.81% [−5.43%, −0.19%] on five pools, and 28 Oct 2025 is +2.70% [+1.35%, +4.34%] on eight pools. The day list is in `report.sol_below.by_day` inside `lp-real.json`.

Pool age at the open, which is known for every row:

| Age at open | Positions | Pools | Pool-weighted | 90% interval |
| --- | --- | --- | --- | --- |
| under 6h | 48 | 8 | +0.33% | [0.00%, +0.74%] |
| 6h–1d | 47 | 11 | +0.52% | [−1.72%, +2.25%] |
| 1–3d | 121 | 25 | +0.25% | [−1.73%, +1.97%] |
| 3–10d | 502 | 57 | +0.70% | [+0.30%, +1.11%] |
| 10–30d | 1,036 | 94 | +0.07% | [−0.36%, +0.42%] |
| over 30d | 4,208 | 142 | +0.35% | [+0.21%, +0.48%] |

Most of these entries are in pools older than 30 days. That bucket is +0.35% with a tight interval. Pools 3–10 days old are +0.70% on 57 pools. Anything younger than three days is too wide to call.

Mcap at the open is the constant-supply estimate, and 3,382 SOL-below positions still have none because their pool never received candles:

| Mcap at open | Positions | Pools | Pool-weighted | 90% interval |
| --- | --- | --- | --- | --- |
| under $200k | 184 | 16 | −0.84% | [−2.69%, +0.18%] |
| $200k–$1M | 378 | 26 | +0.28% | [+0.10%, +0.49%] |
| $1M–$5M | 793 | 48 | −0.06% | [−0.36%, +0.21%] |
| over $5M | 1,225 | 51 | +0.35% | [+0.14%, +0.55%] |
| unknown | 3,382 | 175 | +0.16% | [−0.17%, +0.43%] |

Over $5M is +0.35% on 51 pools. $200k–$1M is +0.28% on 26 pools. The other two known bands include zero. Fee/TVL at the open has no band: the value does not exist in the API, and the live pool's fee/TVL was left unused.

## Loophole Tape rule and the stables trigger

The full Loophole Tape rule (pool age 1–10 days, 24h fee/TVL at least 10%, 6h return not worse than −10%) is unscored. The fee/TVL leg is missing at the open. The partial rule that can be scored, age in that band and 6h return at least −10%, is +0.55% [+0.24%, +0.87%] on 213 positions and 25 pools. Positions outside that partial are +0.11% [−0.16%, +0.32%] on 94 pools. 3,375 SOL-below positions have no 6h return, so they sit in neither cell. These holds are whatever the wallet actually held, and the wallets were already filtered for green days. That partial cell is not the published rule.

The stables trigger that can be scored is a 50% drawdown from the high of the prior 72 hourly candles, plus a 2h range of at most 15% and a 6h range of at most 25%. It matches 2 positions in 1 pool, at −0.26%. 42 positions in 28 pools had the inputs and missed it. 5,918 positions have no drawdown, because the candle budget did not reach them. Two-way flow is absent from pool candles, which are aggregate volume. The drawdown is from a three-day high, not a lifetime ATH. The trigger is not tested.

## Fee capture and the 2.2× question

The 2.2× figure is a multiple of the pool's own fee/TVL: fees the position earned, divided by the fee yield the pool paid on the same capital over the same hours. Volume history returns fees and volume and no TVL. The multiple is unidentified. Lifetime `/wallets/{wallet}/pools/{pool}/total_claims` is the wrong numerator too, because it is not the position's window, so the backfill does not use it.

What is measured is the fee the position actually claimed, divided by what it deposited, and the position's share of the pool's fees during the hold.

| Hold | Median fee/deposit | Pool-weighted PnL/deposit | Median share of pool fees, 1h window |
| --- | --- | --- | --- |
| under 1h | 0.00% | −0.15% | 0.005% (450 positions) |
| 1–6h | 0.01% | +0.04% | 0.13% (324) |
| 6–24h | 0.11% | +0.14% | 0.42% (366) |
| 1–3d | 0.59% | +0.57% | 1.36% (174) |
| over 3d | 1.93% | +0.06% | 1.33% (26, thin) |

A 24h fee bucket attributes fees from outside a short hold, so the share above uses only positions whose pool fees were summed on 1h bars. Over 6–24h the median claimed fee is 0.11% of the SOL deposited. On the 1–3 day holds the pool-weighted PnL (+0.57%) lines up with that fee median (+0.59%): the gain is the fees. Past three days the fee median is 1.93% and the pool-weighted PnL is +0.06%, so inventory loss has caught up with the fees and the pools disagree with each other.

The simulated 6h SOL-below book on hot fee/TVL pools was losing about 3% on inventory against a modeled fee of about 1.5% of capital, which is where the 2.2× break-even came from. The claimed fees in this file, 0.11% of capital over a 6–24h hold, are a long way below that modeled 1.5% fee. These wallets are not showing a 2.2× capture of the pool average. They are earning a small fee on capital that, in the 1–3 day bucket, is not taking the sim's inventory loss.

## Consistent wallets

A wallet counts as consistent when its SOL-below PnL, summed in SOL by the open day, is positive on at least five distinct days. All twelve input wallets pass, which is what the source list was built to do. Green days and the equal-position yield are different: `GZvC` is green on 167 of 206 days and its equal-position PnL/deposit is −0.06%.

| Prefix | Green days | Days | Positions | PnL/deposit |
| --- | --- | --- | --- | --- |
| 9Vz1 | 217 | 245 | 633 | +0.25% |
| Eted | 204 | 223 | 709 | +0.12% |
| 9nmm | 200 | 233 | 552 | +0.91% |
| 8Rxd | 175 | 223 | 666 | +0.30% |
| GZvC | 167 | 206 | 720 | −0.06% |
| CbNK | 165 | 190 | 471 | +0.45% |
| 83jG | 165 | 172 | 330 | +0.29% |
| 7q4V | 138 | 166 | 692 | +0.20% |
| 36FQ | 131 | 138 | 292 | +0.87% |
| HLp2 | 125 | 151 | 451 | +0.22% |
| C7mq | 74 | 85 | 200 | +0.10% |
| 4cyf | 69 | 73 | 246 | +0.31% |

## Files

- `src/dexter/feeds/meteora.ts` paces at about 12 requests a second, retries 429 and 5xx, caches under `data/quant/cache/meteora`, and redacts wallet addresses in errors. It exposes pools, candles, volume history, portfolio, portfolio totals, position PnL, position history, and lifetime total claims.
- `src/dexter/quant/lpbackfill.ts` is the `lpbackfill` command.
- `docs/lp-real.sample.json` is eight SOL-below rows, one per hold bucket and then a second pool, with prefixes only.
- `data/quant/lp-real.json` is the full run and is gitignored.

The run that produced these numbers made 1,200 live requests and 1,229 cache reads, with no retries. Caps are `LPBACKFILL_PER_MONTH`, `LPBACKFILL_MAX_POOLS`, `LPBACKFILL_PAGE_SIZE`, `LPBACKFILL_MAX_POSITIONS`, and `LPBACKFILL_FEATURE_CALLS`.
