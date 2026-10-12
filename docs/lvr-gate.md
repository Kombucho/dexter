# LVR fee gate

Deploy an LP arm only when the trailing 24h fee/TVL, as an hourly fraction, is above twice the prior 6h realized variance/8. Otherwise sit in SOL. The margin and the 6h lookback were locked first. The forward TVL log does not cover these reads.

Reads with a lookback and a path: 225. Gate open: 150. Skipped: {'short lookback': 1, 'no 1m file': 1, 'no bar at the read': 1}.

## Days after three earlier days

| Book | Reads deployed | Days | %/day | 90% interval | Positive days | Max drawdown | Worst day | Clears |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |
| gated 1h Bid-Ask | 77 | 4 | -0.00% | -0.01% to +0.01% | 75% | -0.03% | -0.03% | False |
| always 1h Bid-Ask | 119 | 4 | -0.01% | -0.03% to +0.02% | 50% | -0.06% | -0.04% | False |
| gated 1h Spot | 77 | 4 | -0.05% | -0.13% to +0.03% | 50% | -0.21% | -0.20% | False |
| always 1h Spot | 119 | 4 | -0.16% | -0.27% to -0.04% | 25% | -0.65% | -0.31% | False |
| gated 6h Bid-Ask, calm only | 37 | 4 | -0.21% | -0.43% to +0.00% | 50% | -0.84% | -0.83% | False |
| always 6h Bid-Ask, calm only | 59 | 4 | -0.25% | -0.48% to -0.03% | 0% | -1.01% | -0.89% | False |

- gated 1h Bid-Ask: mean or compounded is not positive.
- always 1h Bid-Ask: mean or compounded is not positive.
- gated 1h Spot: mean or compounded is not positive.
- always 1h Spot: mean or compounded is not positive.
- gated 6h Bid-Ask, calm only: mean or compounded is not positive.
- always 6h Bid-Ask, calm only: mean or compounded is not positive.

## Later 40% of calendar days

| Book | Reads deployed | Days | %/day | 90% interval | Positive days | Max drawdown | Worst day | Clears |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |
| gated 1h Bid-Ask | 44 | 3 | -0.01% | -0.02% to +0.01% | 67% | -0.03% | -0.03% | False |
| always 1h Bid-Ask | 73 | 3 | -0.01% | -0.03% to +0.01% | 33% | -0.06% | -0.04% | False |
| gated 1h Spot | 44 | 3 | -0.05% | -0.13% to +0.03% | 67% | -0.20% | -0.20% | False |
| always 1h Spot | 73 | 3 | -0.11% | -0.20% to -0.02% | 33% | -0.36% | -0.25% | False |
| gated 6h Bid-Ask, calm only | 30 | 3 | -0.27% | -0.55% to +0.01% | 67% | -0.83% | -0.83% | False |
| always 6h Bid-Ask, calm only | 47 | 3 | -0.33% | -0.62% to -0.04% | 0% | -0.99% | -0.89% | False |

- gated 1h Bid-Ask: mean or compounded is not positive.
- always 1h Bid-Ask: mean or compounded is not positive.
- gated 1h Spot: mean or compounded is not positive.
- always 1h Spot: mean or compounded is not positive.
- gated 6h Bid-Ask, calm only: mean or compounded is not positive.
- always 6h Bid-Ask, calm only: mean or compounded is not positive.

Proposed: none. Sit in SOL.

