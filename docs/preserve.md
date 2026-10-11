# Preservation book

The objective is a small, repeatable gain with the loss bounded. A day sitting in SOL is a zero. A rule is allowed to say yes only when the later days, which it did not see, are green on average, the compounded drawdown stays inside 10%, and the worst decile of deployed days is inside 5%. The same bound has to hold on the earlier days too. Otherwise the answer is no.

Primary numbers are the share of positive days, max drawdown, the worst decile of deployed days, and the mean return per deployed day. AUC and hit rate are not the decision.

`npm run quant -- preserve` refits that book from `data/quant` and writes `data/quant/policy.json` plus `src/dexter/quant/policy.default.json`. `coin` and `lookout` print the saved answers. A lookout filter that would have said yes is logged as a skip (`rule:legacy-lookout` or `rule:legacy-sol-below`) until the book adopts it. Nothing here signs, sends, or reads a wallet.

The snapshot below is the 2–10 Oct 2026 reads (407 universe reads with a 24h path after `e0e865b`, 228 SOL-below sims on 73 pools). Each day is the mean of the per-coin or per-pool means, so one name does not dominate its day, and each day then counts once. Replay of the hold matched the stored sim on 228/228 reads (mean absolute error 0.00pp).

## Before and after

| Book | Positive days | Max drawdown | Worst decile | Mean per deployed day | Compounded |
| --- | --- | --- | --- | --- | --- |
| Before: buy every universe read, 6 days, 407 reads | 17% (1/6) | −43.75% | −15.47% | −8.91% | −43.75% |
| After: coin sits in SOL | 0 deployed days | 0 | 0 | not deployed | 0 |
| Before: hold SOL-below to 24h, sim fees, 7 days | 0% (0/7) | −42.66% | −13.86% | −7.54% | −42.66% |
| Shadow: same book, stop at 75% or take profit above the open | 43% (3/7) | −3.21% | −1.71% | −0.45% | −3.13% |
| Before: hold, fees scaled to 0.1× | 0% (0/7) | −55.77% | −18.05% | −10.87% | −55.77% |
| After: LP sits in SOL | 0 deployed days | 0 | 0 | not deployed | 0 |

The previously published SOL-below number, a pool-weighted mean of every read rather than an equal weight per day, is −9.8% at 24h. The day book above is the one the gate and the adoption test use.

Out of sample is the last 40% of days (3 days in each sleeve). Buying anyway: positive days 0%, max drawdown −34.15%, worst decile −15.47%, mean −12.97%. Holding SOL-below anyway: 0%, −11.86%, −5.72%, −4.11%. The hard exit on those same 3 days: positive days 67%, max drawdown −0.61%, worst decile −0.61%, mean −0.05%. With the fee haircut that mean is −0.22%. None of those clear a positive expectancy.

## Answers

- **Coin: no.** Buying every read, and buying only coins at least 72h old, both lose out of sample (the 72h cut: max drawdown −32.23%, worst decile −14.86%, mean −12.13%, no green day in the test window). Age still describes the 1h drop. It does not pay for a 24h hold.
- **LP: no.** No haircut rule cleared the bound. The simulator's hard exit is armed anyway: if a position is ever open it stops when SOL-below value is 75% of entry, or takes profit when a candle trades back above the open, and it does not reopen. The stop is checked before the take-profit on the same candle. That exit cuts the full-sample drawdown from −42.66% to −3.21% and still loses money, so it is not an LP-yes.
- **Regime: closed.** The trailing 7 days of the SOL-below 24h hold sum to −52.81%. A short history (fewer than 5 days) stays open. Five or more days that sum to a loss turn the coin book and the LP book off.

Daily SOL-below hold (pool-equal inside the day): 2 Oct −13.86%, 3 Oct −8.37%, 4 Oct −13.21%, 5 Oct −5.04%, 6 Oct −4.39%, 9 Oct −2.22%, 10 Oct −5.72%. Every day is red. The hard-exit shadow on those days is +0.08%, −1.71%, −1.23%, −0.14%, +0.31%, +0.14%, −0.61%.

Coin days, equal-mint: 3 Oct −3.00%, 4 Oct +2.01%, 5 Oct −8.15%, 6 Oct −15.47%, 9 Oct −13.66%, 10 Oct −9.77%.

## Why the sim fee is not trusted

Real closed SOL-below positions from the public top-LP sample claimed a median 0.11% of deposits over 6–24h holds. The simulator pays about 1.5% of deposits in fees at 6h, because it credits every position with the pool-average fee. Adoption therefore scales sim fees by 0.1 before the test. Raw-fee rules are printed and cannot flip the LP answer. The 2.2× break-even multiple is still unidentified: there is no historical TVL to divide a position's fees by the pool's.

## Learning loop

`preserve` refits every rule on the first 60% of days and adopts it only when both halves beat sitting in SOL inside the bounds above, and the 90% interval of the out-of-sample mean sits above zero. A positive average whose interval includes a loss stays off. A rule retires after 20 scored calls whose mean 24h return is not positive. This snapshot has 20 calls and 0 with a 24h end, so nothing is retired. Both legacy rules stay on "keep watching".

Simulated fees are never a yes. The 1h SOL-below hold, unscaled, would have cleared the bound out of sample (3 days, mean +0.11%, interval +0.03% to +0.19%, no drawdown). Scaled to 0.1× it does not: mean −0.02%, interval −0.06% to +0.01%. The 6h hold at 0.1× is mean −1.24%, drawdown −3.68%. Holding the coin for 6h instead of 24h is still a loss out of sample: mean −4.72%, drawdown −16.29%, worst decile −9.49%.

## Harvest of 383,435 SOL-only positions, scored and not adopted

`a4b5b97` on `data-snapshot` is 1,779 wallets and 1,800 pools, 28 Apr 2024 through 28 Sep 2026. The book drops deposits under 0.05 SOL, takes the median inside each pool, and keeps days with at least 5 pools. The later 40% of those days (from 15 Apr 2026, 167 days) is positive on 87% of days, drawdown −2.14%, worst decile −0.10%, mean +0.99% per day (90% +0.82% to +1.14%). The earlier 249 days drew down −15.7%, which is past the 10% bound, so the rule is not adopted. Copy-LP stays no. The file ends 28 Sep 2026, and it has no pool TVL, so the fee-capture multiple is still open. Both are requested on PR #3.

## Ranked-wallet book, scored and not adopted

Closed SOL-below positions of the 12 public wallets ranked on 2026-09-28 (5,962 positions, pool-equal inside the day). Days before that date are how the wallets were picked, so the test is opens on or after 2026-09-28.

| Window | Positive days | Max drawdown | Worst decile | Mean per deployed day |
| --- | --- | --- | --- | --- |
| Forward of the ranking (13 days, 172 positions) | 92% | −2.29% | 0.00% | +0.10% (90% −0.29% to +0.35%) |

The point estimate is green and the loss is inside the bound. The interval includes a loss, so copy-LP stays **no**. It is a separate answer from Dexter's own screen and does not open an LP on a coin the lookout likes. What would change it is in `docs/data-needs.json`: wallets that were not picked for profit, historical pool TVL, and more sweep days.
