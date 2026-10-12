# 201-mint candles, LP arms

Training candles are USD. Each read is scaled so the last minute at or before the read equals that read's p0, then aggregated to 5 minutes. Volume and TVL stay in USD. The inventory leg follows the USD move, so this is a sensitivity next to the SOL-quoted 5m cache, not a replacement for it.

Reads with a 1m bar at the read: 226. Mints loaded: 55. Skipped: {'no 1m file': 1, 'no bar at the read': 1}.

The published SOL-quoted book, on the days after three earlier days, was sit in SOL for every scored read. 1h Bid-Ask was −0.05%/day, 1h Spot −0.26%/day, calm 6h Bid-Ask −0.29%/day. None cleared the bar.

## Selector arms on the pinned 1m paths

Same scoring as the selector: pool-weighted day, bootstrap of days, 1,000 resamples, 5th and 95th percentile. Worst day is the lowest day, including days spent in SOL.

| Arm | Days | %/day | 90% interval | Positive days | Max drawdown | Worst decile | Worst day | Deployed-day mean | Clears |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| sit in SOL | 4 | +0.00% | +0.00% to +0.00% | 0% | +0.00% | +0.00% | +0.00% | +0.00% | False |
| always 1h Bid-Ask | 4 | -0.01% | -0.03% to +0.02% | 50% | -0.06% | -0.04% | -0.04% | -0.01% | False |
| always 1h Spot | 4 | -0.16% | -0.27% to -0.04% | 25% | -0.65% | -0.31% | -0.31% | -0.16% | False |
| always 6h Bid-Ask only when calm, else SOL | 4 | -0.25% | -0.48% to -0.03% | 0% | -1.01% | -0.89% | -0.89% | -0.25% | False |

Sitting is +0.00% on every day. An arm's %/day is already the gap versus sitting. Cost of a false yes is 3× the loss; the pass test requires that cost to beat sitting with the interval above zero.

## Walk-forward exits, Bid-Ask, SOL-below, later days

- no LP: +0.00% (90% +0.00% to +0.00%), positive days 0% of 3, max DD +0.00%, worst decile +0.00%, worst day +0.00%. sitting out is the default.
- hold_1h: -0.01% (90% -0.03% to +0.01%), positive days 33% of 3, max DD -0.05%, worst decile -0.03%, worst day -0.03%. mean or compounded is not positive.
- stop_1h: -0.01% (90% -0.03% to +0.01%), positive days 33% of 3, max DD -0.05%, worst decile -0.03%, worst day -0.03%. mean or compounded is not positive.
- oor_1h: +0.01% (90% -0.01% to +0.02%), positive days 33% of 3, max DD -0.01%, worst decile -0.01%, worst day -0.01%. under half the days positive.
- hold_6h: -1.19% (90% -2.07% to -0.32%), positive days 0% of 3, max DD -3.55%, worst decile -2.82%, worst day -2.82%. mean or compounded is not positive.
- stop_6h: -1.37% (90% -2.21% to -0.53%), positive days 0% of 3, max DD -4.07%, worst decile -3.04%, worst day -3.04%. mean or compounded is not positive.
- oor_6h: -0.15% (90% -0.36% to +0.06%), positive days 33% of 3, max DD -0.54%, worst decile -0.53%, worst day -0.53%. mean or compounded is not positive.
- voldie_6h: -1.11% (90% -1.94% to -0.28%), positive days 0% of 3, max DD -3.31%, worst decile -2.68%, worst day -2.68%. mean or compounded is not positive.
- hold_24h: -6.36% (90% -7.70% to -5.02%), positive days 0% of 3, max DD -17.93%, worst decile -7.76%, worst day -7.76%. mean or compounded is not positive.
- stop_24h: -7.54% (90% -10.12% to -4.95%), positive days 0% of 3, max DD -21.09%, worst decile -11.75%, worst day -11.75%. mean or compounded is not positive.
- oor_24h: -0.17% (90% -0.41% to +0.06%), positive days 67% of 3, max DD -0.61%, worst decile -0.61%, worst day -0.61%. mean or compounded is not positive.
- voldie_24h: -2.78% (90% -3.83% to -1.72%), positive days 0% of 3, max DD -8.13%, worst decile -4.15%, worst day -4.15%. mean or compounded is not positive.

## Earlier days

- no LP: +0.00% (90% +0.00% to +0.00%), positive days 0% of 4, max DD +0.00%, worst decile +0.00%.
- hold_1h: +0.23% (90% -0.00% to +0.37%), positive days 75% of 4, max DD -0.02%, worst decile -0.02%.
- stop_1h: +0.23% (90% -0.00% to +0.37%), positive days 75% of 4, max DD -0.02%, worst decile -0.02%.
- oor_1h: +0.11% (90% -0.00% to +0.17%), positive days 50% of 4, max DD -0.01%, worst decile -0.01%.
- hold_6h: -1.22% (90% -2.70% to -0.38%), positive days 0% of 4, max DD -4.82%, worst decile -3.51%.
- stop_6h: -3.57% (90% -4.93% to -2.21%), positive days 0% of 4, max DD -13.61%, worst decile -6.96%.
- oor_6h: -0.69% (90% -1.31% to -0.15%), positive days 25% of 4, max DD -2.85%, worst decile -1.70%.
- voldie_6h: -1.14% (90% -1.75% to -0.67%), positive days 0% of 4, max DD -4.47%, worst decile -2.22%.
- hold_24h: -9.61% (90% -12.44% to -6.04%), positive days 0% of 4, max DD -33.49%, worst decile -15.02%.
- stop_24h: -10.45% (90% -12.12% to -8.47%), positive days 0% of 4, max DD -35.79%, worst decile -13.47%.
- oor_24h: -1.24% (90% -1.92% to -0.57%), positive days 25% of 4, max DD -5.00%, worst decile -2.53%.
- voldie_24h: -6.60% (90% -8.55% to -3.45%), positive days 0% of 4, max DD -24.08%, worst decile -10.03%.

Proposed: none. Sit in SOL.

