# Pool fees versus base fee times volume

Harvest-window hours from Meteora `volume/history`, one row per hour a harvested SOL-only position was open. `tvl_usd` is null on every row, so the capture multiple stays blank. Nothing is adopted.

Pools: 1800. Hours: 725306. Hours with a TVL: 0. Fees charged: $67.5M. Protocol fees: $6.5M. Volume: $11.46B.

The ratio is fees the pool charged that hour, divided by volume times `base_fee` percent. `base_fee` is the percent stored on the position, the fee the harvester saw, not a fee reconstructed for each past hour. Protocol fees are subtracted only in the LP column. An hour counts when volume is at least $100.

Hourly ratio, each hour equal: median 0.95×, 10th 0.90×, 90th 1.16×, on 430649 hours.
Volume-weighted mean of those hours: 1.20×.
One ratio per pool (volume-weighted inside the pool), then the median across 1431 pools: 1.32×.
Median base fee on the kept positions: 1.0%.

The same ratio over each position's own open-to-close, deposit at least 0.05 SOL.

| Slice | Positions with hours | Median charged / (base × volume) | Median (charged − protocol) / (base × volume) |
| --- | ---: | ---: | ---: |
| <6h | 285841 | 1.27× | 1.13× |
| 6-24h | 58296 | 1.11× | 0.99× |
| >24h | 28164 | 1.02× | 0.92× |
| earlier 60% by open | 222660 | 1.13× | 1.01× |
| later 40% by open | 149641 | 1.32× | 1.17× |

The ratio is the dynamic fee on the pool's own volume. The hourly band sits on 1: most hours charge about the base fee. The volume-weighted mean and the per-pool median sit a little above 1, so the busier hours charge more than the base. The capture multiple, the share of that fee a deposited position collects, stays blank until the hour has a TVL.

On the candle walk-forward, active-bin fees were 0.080 of base fee times volume. This file scales that fee term by the ratios above. It does not measure a new in-range share. The 1h book was −0.03%/day. These ratios are not a new test and they are not a proposal.
