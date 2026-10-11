# SOL-only fee numerator

Closed SOL-only positions, deposit at least 0.05 SOL. Fee and PnL are divided by the SOL deposited.
The capture multiple is blank: the pool's TVL during those hours is not in the file.
Nothing here is adopted.

Positions: 378683. Pools: 1781. Adopted: False.

| Hold | Positions | Pools | Median fee/deposit | Median PnL/deposit | Pool-median fee | Pool-median PnL |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| <6h | 291555 | 1603 | +0.02% | +0.01% | +0.26% | +0.03% |
| 6-24h | 58743 | 923 | +1.05% | +0.42% | +2.80% | +0.60% |
| >24h | 28385 | 867 | +2.26% | +0.79% | +5.80% | +0.80% |

Later 40% by open time: 151475 positions, 838 pools, median fee/deposit +0.08%, median PnL/deposit +0.02%.

Width is descriptive. It is not a filter that was chosen on the early positions and then adopted.

| Width | Positions | Median fee/deposit | Median PnL/deposit |
| --- | ---: | ---: | ---: |
| under_40_bins | 54632 | +0.13% | +0.01% |
| 40_to_80_bins | 185435 | +0.07% | +0.02% |
| over_80_bins | 138616 | +0.07% | +0.03% |
