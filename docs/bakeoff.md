# Model-form bake-off

A false yes costs 3× the loss. A false no costs the missed gain. True decisions cost nothing.
Walk-forward by day, one row per coin or pool inside the day, then each day counts once.
The winner is the simplest form whose mean daily cost is inside the 90% interval of the lowest cost.
Intervals resample days (1,000 draws, seed 7).

## Coin yes/no (24h end, universe age ≥ 1h and mcap ≥ $200k)

Winner: **always-no**. Lowest raw cost: always-no. Rows: 289. Test days: 3 (2026-10-06 → 2026-10-10). Refit every 1 day(s).
The simplest form tied with the raw leader is the raw leader itself.

| Form | Cost / day | 90% cost | Margin vs best (90%) | Brier | Positive days | Max DD | Worst decile | Mean / deployed day |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
|  **always-no** | 0.1336 | 0.1278 to 0.1395 | 0.0000 (0.0000 to 0.0000) | 0.246 | 0% of 3 | +0.00% | +0.00% | n/a |
| always-yes | 0.8442 | 0.8085 to 0.8798 | 0.7105 (0.6808 to 0.7403) | 0.754 | 0% of 3 | -38.11% | -15.47% | -14.77% |
| base-rate | 0.1336 | 0.1278 to 0.1395 | 0.0000 (0.0000 to 0.0000) | 0.188 | 0% of 3 | +0.00% | +0.00% | n/a |
| base-rate-abstain | 0.1336 | 0.1278 to 0.1395 | 0.0000 (0.0000 to 0.0000) | 0.188 | 0% of 3 | +0.00% | +0.00% | n/a |
| single-feature | 0.2351 | 0.1960 to 0.2743 | 0.1015 (0.0633 to 0.1397) | 0.352 | 0% of 3 | -8.75% | -4.59% | -2.98% |
| rule-pair | 0.1954 | 0.1788 to 0.2119 | 0.0617 (0.0491 to 0.0744) | 0.301 | 0% of 3 | -5.85% | -2.48% | -1.99% |
| logit3 | 0.1336 | 0.1278 to 0.1395 | 0.0000 (0.0000 to 0.0000) | 0.188 | 0% of 3 | +0.00% | +0.00% | n/a |
| logit3-abstain | 0.1336 | 0.1278 to 0.1395 | 0.0000 (0.0000 to 0.0000) | 0.188 | 0% of 3 | +0.00% | +0.00% | n/a |
| logit-l2 | 0.1466 | 0.1278 to 0.1654 | 0.0129 (0.0000 to 0.0259) | 0.191 | 0% of 3 | -1.29% | -1.29% | -1.29% |
| logit-l2-abstain | 0.1466 | 0.1278 to 0.1654 | 0.0129 (0.0000 to 0.0259) | 0.191 | 0% of 3 | -1.29% | -1.29% | -1.29% |
| tree | 0.1336 | 0.1278 to 0.1395 | 0.0000 (0.0000 to 0.0000) | 0.188 | 0% of 3 | +0.00% | +0.00% | n/a |
| tree-abstain | 0.1336 | 0.1278 to 0.1395 | 0.0000 (0.0000 to 0.0000) | 0.188 | 0% of 3 | +0.00% | +0.00% | n/a |
| gbm | 0.1550 | 0.1278 to 0.1821 | 0.0213 (0.0000 to 0.0426) | 0.231 | 0% of 3 | -1.12% | -1.12% | -1.12% |
| gbm-abstain | 0.1336 | 0.1278 to 0.1395 | 0.0000 (0.0000 to 0.0000) | 0.231 | 0% of 3 | +0.00% | +0.00% | n/a |

Winner minus always-no: +0.0000 cost per day, 90% interval +0.0000 to +0.0000.

Calibration of P(return > 0), one row per coin or pool, five equal bins. Empty bins are omitted.

| Form | Bin | n | Mean p | Share positive |
| --- | --- | --- | --- | --- |
| base-rate | 0.2–0.4 | 179 | 0.242 | 0.251 |
| logit3 | 0.0–0.2 | 13 | 0.180 | 0.385 |
| logit3 | 0.2–0.4 | 166 | 0.254 | 0.241 |
| logit-l2 | 0.0–0.2 | 48 | 0.153 | 0.292 |
| logit-l2 | 0.2–0.4 | 129 | 0.266 | 0.233 |
| logit-l2 | 0.4–0.6 | 2 | 0.463 | 0.500 |
| tree | 0.2–0.4 | 179 | 0.242 | 0.251 |
| gbm | 0.4–0.6 | 179 | 0.462 | 0.251 |

## LP yes/no on Dexter's own pools (24h SOL-below, fees scaled to 0.1×)

Winner: **always-no**. Lowest raw cost: always-no. Rows: 136. Test days: 4 (2026-10-05 → 2026-10-10). Refit every 1 day(s).
The simplest form tied with the raw leader is the raw leader itself.

| Form | Cost / day | 90% cost | Margin vs best (90%) | Brier | Positive days | Max DD | Worst decile | Mean / deployed day |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
|  **always-no** | 0.0008 | 0.0004 to 0.0011 | 0.0000 (0.0000 to 0.0000) | 0.426 | 0% of 4 | +0.00% | +0.00% | n/a |
| always-yes | 0.2201 | 0.1778 to 0.2577 | 0.2193 (0.1774 to 0.2567) | 0.574 | 0% of 4 | -26.09% | -9.05% | -7.26% |
| base-rate | 0.1314 | 0.0005 to 0.2069 | 0.1306 (0.0000 to 0.2057) | 0.254 | 0% of 4 | -16.53% | -9.05% | -8.64% |
| base-rate-abstain | 0.0008 | 0.0004 to 0.0011 | 0.0000 (0.0000 to 0.0000) | 0.254 | 0% of 4 | +0.00% | +0.00% | n/a |
| single-feature | 0.0158 | 0.0086 to 0.0277 | 0.0150 (0.0075 to 0.0272) | 0.333 | 0% of 4 | -1.95% | -0.91% | -0.49% |
| rule-pair | 0.0123 | 0.0027 to 0.0227 | 0.0115 (0.0024 to 0.0217) | 0.317 | 25% of 4 | -1.47% | -0.94% | -0.37% |
| logit3 | 0.0874 | 0.0640 to 0.1160 | 0.0866 (0.0635 to 0.1154) | 0.287 | 0% of 4 | -11.01% | -4.38% | -2.87% |
| logit3-abstain | 0.0008 | 0.0004 to 0.0011 | 0.0000 (0.0000 to 0.0000) | 0.287 | 0% of 4 | +0.00% | +0.00% | n/a |
| logit-l2 | 0.0402 | 0.0261 to 0.0543 | 0.0395 (0.0256 to 0.0534) | 0.293 | 0% of 4 | -5.13% | -2.35% | -1.31% |
| logit-l2-abstain | 0.0085 | 0.0029 to 0.0160 | 0.0078 (0.0021 to 0.0156) | 0.293 | 0% of 4 | -1.03% | -0.75% | -0.51% |
| tree | 0.0008 | 0.0004 to 0.0011 | 0.0000 (0.0000 to 0.0000) | 0.254 | 0% of 4 | +0.00% | +0.00% | n/a |
| tree-abstain | 0.0008 | 0.0004 to 0.0011 | 0.0000 (0.0000 to 0.0000) | 0.254 | 0% of 4 | +0.00% | +0.00% | n/a |
| gbm | 0.0644 | 0.0027 to 0.1306 | 0.0637 (0.0024 to 0.1298) | 0.247 | 25% of 4 | -8.25% | -5.72% | -2.10% |
| gbm-abstain | 0.0008 | 0.0004 to 0.0011 | 0.0000 (0.0000 to 0.0000) | 0.247 | 0% of 4 | +0.00% | +0.00% | n/a |

Winner minus always-no: +0.0000 cost per day, 90% interval +0.0000 to +0.0000.

Calibration of P(return > 0), one row per coin or pool, five equal bins. Empty bins are omitted.

| Form | Bin | n | Mean p | Share positive |
| --- | --- | --- | --- | --- |
| base-rate | 0.4–0.6 | 77 | 0.505 | 0.429 |
| logit3 | 0.0–0.2 | 7 | 0.067 | 0.571 |
| logit3 | 0.2–0.4 | 9 | 0.338 | 0.667 |
| logit3 | 0.4–0.6 | 45 | 0.524 | 0.333 |
| logit3 | 0.6–0.8 | 16 | 0.676 | 0.500 |
| logit-l2 | 0.0–0.2 | 11 | 0.077 | 0.545 |
| logit-l2 | 0.2–0.4 | 20 | 0.336 | 0.350 |
| logit-l2 | 0.4–0.6 | 26 | 0.501 | 0.500 |
| logit-l2 | 0.6–0.8 | 14 | 0.679 | 0.143 |
| logit-l2 | 0.8–1.0 | 6 | 0.971 | 0.833 |
| tree | 0.4–0.6 | 77 | 0.505 | 0.429 |
| gbm | 0.4–0.6 | 77 | 0.497 | 0.429 |

## LP yes/no on the SOL-only harvest (median pnl/deposit, deposit ≥ 0.05 SOL)

Winner: **always-no**. Lowest raw cost: tree-abstain. Rows: 15065. Test days: 546 (2024-07-09 → 2026-09-28). Refit every 7 day(s).
The raw leader is more complex. This form's cost minus that leader averages 0.0014 per day, 90% interval -0.0010 to 0.0038, which includes zero.

| Form | Cost / day | 90% cost | Margin vs best (90%) | Brier | Positive days | Max DD | Worst decile | Mean / deployed day |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
|  **always-no** | 0.0184 | 0.0138 to 0.0238 | 0.0014 (-0.0010 to 0.0038) | 0.776 | 0% of 546 | +0.00% | +0.00% | n/a |
| always-yes | 0.0201 | 0.0147 to 0.0265 | 0.0031 (-0.0042 to 0.0112) | 0.224 | 79% of 546 | -54.24% | -0.54% | +1.19% |
| base-rate | 0.0202 | 0.0147 to 0.0265 | 0.0032 (-0.0041 to 0.0112) | 0.184 | 78% of 546 | -54.24% | -0.54% | +1.20% |
| base-rate-abstain | 0.0191 | 0.0143 to 0.0247 | 0.0021 (0.0003 to 0.0041) | 0.184 | 1% of 546 | -15.96% | -15.96% | -0.92% |
| single-feature | 0.0186 | 0.0137 to 0.0246 | 0.0016 (-0.0050 to 0.0088) | 0.505 | 74% of 546 | -54.82% | -0.11% | +0.63% |
| rule-pair | 0.0181 | 0.0130 to 0.0241 | 0.0011 (-0.0055 to 0.0083) | 0.577 | 73% of 546 | -51.77% | -0.02% | +0.67% |
| logit3 | 0.0199 | 0.0147 to 0.0261 | 0.0030 (-0.0045 to 0.0111) | 0.195 | 77% of 546 | -49.47% | -0.47% | +1.17% |
| logit3-abstain | 0.0208 | 0.0156 to 0.0271 | 0.0038 (0.0006 to 0.0079) | 0.195 | 15% of 546 | -30.39% | -0.09% | -0.05% |
| logit-l2 | 0.0199 | 0.0146 to 0.0261 | 0.0029 (-0.0046 to 0.0111) | 0.191 | 77% of 546 | -50.44% | -0.54% | +1.19% |
| logit-l2-abstain | 0.0202 | 0.0150 to 0.0264 | 0.0032 (-0.0001 to 0.0072) | 0.191 | 57% of 546 | -28.75% | -0.03% | +0.20% |
| tree | 0.0199 | 0.0137 to 0.0265 | 0.0029 (-0.0004 to 0.0077) | 0.179 | 65% of 546 | -46.08% | -0.08% | +0.40% |
| tree-abstain | 0.0170 | 0.0124 to 0.0226 | 0.0000 (0.0000 to 0.0000) | 0.179 | 64% of 546 | -16.42% | -0.07% | +0.50% |
| gbm | 0.0203 | 0.0148 to 0.0266 | 0.0033 (-0.0040 to 0.0114) | 0.233 | 78% of 546 | -54.24% | -0.54% | +1.19% |
| gbm-abstain | 0.0191 | 0.0143 to 0.0247 | 0.0021 (0.0003 to 0.0041) | 0.233 | 1% of 546 | -15.96% | -15.96% | -0.92% |

Winner minus always-no: +0.0000 cost per day, 90% interval +0.0000 to +0.0000.
The raw leader, `tree-abstain`, is 0.0014 per day cheaper, and that gap's 90% interval is -0.0010 to +0.0038.

Calibration of P(return > 0), one row per coin or pool, five equal bins. Empty bins are omitted.

| Form | Bin | n | Mean p | Share positive |
| --- | --- | --- | --- | --- |
| base-rate | 0.2–0.4 | 7 | 0.250 | 0.714 |
| base-rate | 0.4–0.6 | 7 | 0.550 | 0.714 |
| base-rate | 0.6–0.8 | 15048 | 0.712 | 0.778 |
| logit3 | 0.0–0.2 | 13 | 0.054 | 0.846 |
| logit3 | 0.2–0.4 | 4 | 0.330 | 0.750 |
| logit3 | 0.4–0.6 | 306 | 0.536 | 0.627 |
| logit3 | 0.6–0.8 | 14460 | 0.716 | 0.781 |
| logit3 | 0.8–1.0 | 279 | 0.844 | 0.778 |
| logit-l2 | 0.0–0.2 | 10 | 0.067 | 0.800 |
| logit-l2 | 0.2–0.4 | 1 | 0.267 | 1.000 |
| logit-l2 | 0.4–0.6 | 315 | 0.554 | 0.657 |
| logit-l2 | 0.6–0.8 | 11880 | 0.741 | 0.771 |
| logit-l2 | 0.8–1.0 | 2856 | 0.817 | 0.818 |
| tree | 0.2–0.4 | 7 | 0.250 | 0.714 |
| tree | 0.4–0.6 | 58 | 0.559 | 0.759 |
| tree | 0.6–0.8 | 11331 | 0.709 | 0.750 |
| tree | 0.8–1.0 | 3666 | 0.851 | 0.863 |
| gbm | 0.4–0.6 | 15062 | 0.535 | 0.778 |

## What the intervals say

On **Coin yes/no (24h end, universe age ≥ 1h and mcap ≥ $200k)** the winner is `always-no` at 0.1336 cost per day (90% 0.1278 to 0.1395). Test days: 3 (2026-10-06 → 2026-10-10). Rows: 289.
The cheapest form whose cost gap over the raw leader sits entirely above zero is `rule-pair`: margin +0.0617 per day (90% +0.0491 to +0.0744). Its book is positive on 0% of 3 days, max drawdown -5.85%, worst decile -2.48%, mean -1.99% per deployed day.
`base-rate` matches sitting out on cost and has a better Brier (0.188 against 0.246). The yes/no did not change. Brier is not the selection metric.

On **LP yes/no on Dexter's own pools (24h SOL-below, fees scaled to 0.1×)** the winner is `always-no` at 0.0008 cost per day (90% 0.0004 to 0.0011). Test days: 4 (2026-10-05 → 2026-10-10). Rows: 136.
The cheapest form whose cost gap over the raw leader sits entirely above zero is `logit-l2-abstain`: margin +0.0078 per day (90% +0.0021 to +0.0156). Its book is positive on 0% of 4 days, max drawdown -1.03%, worst decile -0.75%, mean -0.51% per deployed day.
Inside the cost-interval tie, these forms still draw down past 10%: `base-rate` -16.53%. The preservation card is what shows that drawdown.
`gbm-abstain` matches sitting out on cost and has a better Brier (0.247 against 0.426). The yes/no did not change. Brier is not the selection metric.

On **LP yes/no on the SOL-only harvest (median pnl/deposit, deposit ≥ 0.05 SOL)** the winner is `always-no` at 0.0184 cost per day (90% 0.0138 to 0.0238). Test days: 546 (2024-07-09 → 2026-09-28). Rows: 15065.
The cheapest form whose cost gap over the raw leader sits entirely above zero is `base-rate-abstain`: margin +0.0021 per day (90% +0.0003 to +0.0041). Its book is positive on 1% of 546 days, max drawdown -15.96%, worst decile -15.96%, mean -0.92% per deployed day.
`tree-abstain` has the lowest average cost (0.0170/day) but the gap versus `always-no` is +0.0014 (90% -0.0010 to +0.0038), which includes zero. That form's drawdown is -16.42%, worst decile -0.07%, mean +0.50% per deployed day.
Inside the cost-interval tie, these forms still draw down past 10%: `always-yes` -54.24%, `base-rate` -54.24%, `single-feature` -54.82%, `rule-pair` -51.77%, `logit3` -49.47%, `logit-l2` -50.44%, `logit-l2-abstain` -28.75%, `tree` -46.08%, `tree-abstain` -16.42%, `gbm` -54.24%. The preservation card is what shows that drawdown.

No form is adopted. The simplest form inside the noise of the lowest cost is sitting in SOL on every question.

Daily book returns are in `docs/bakeoff-days.json`.
