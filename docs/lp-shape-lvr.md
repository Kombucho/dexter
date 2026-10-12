# Net LVR, wide ranges, 10% exit

The gate is trailing 6h fees minus realized LVR on an equal-weight ±15% range, deployed only when that net is above 0. Widths are 10%, 15%, 25%, and twice the prior 6h quadratic variation clipped to 5–50%. The exit is the first close outside the range, or the first mark under 0.90. The fee-sort median is taken from the earlier days only.

Reads: 226. With a trailing net: 221. Gate open: 17. Earlier-day fee/TVL median: 27.60%. Skipped: {'no trail': 5, 'no 1m': 1, 'no bar': 1}.

## Days after three earlier days

| Book | Reads | Days | %/day | 90% interval | Positive days | Max drawdown | Worst day | Clears |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |
| below hold | 120 | 4 | -0.00% | -0.02% to +0.02% | 50% | -0.05% | -0.03% | False |
| below hold, net>0 | 7 | 4 | +0.01% | +0.00% to +0.02% | 75% | +0.00% | +0.00% | True |
| below hold, fee above earlier median | 39 | 4 | +0.01% | -0.00% to +0.02% | 50% | -0.01% | -0.01% | False |
| ±10% hold | 120 | 4 | -0.92% | -1.80% to -0.08% | 25% | -3.63% | -2.36% | False |
| ±10% hold, net>0 | 7 | 4 | +0.00% | -0.05% to +0.05% | 25% | -0.10% | -0.06% | False |
| ±15% hold | 120 | 4 | -0.54% | -1.30% to +0.23% | 50% | -2.15% | -1.79% | False |
| ±15% hold, net>0 | 7 | 4 | +0.02% | -0.03% to +0.07% | 25% | -0.05% | -0.03% | False |
| ±25% hold | 120 | 4 | -0.15% | -0.67% to +0.40% | 50% | -1.00% | -1.00% | False |
| ±25% hold, net>0 | 7 | 4 | +0.04% | -0.02% to +0.10% | 25% | -0.04% | -0.02% | False |
| vol-scaled hold | 120 | 4 | +0.15% | -0.17% to +0.44% | 50% | -0.21% | -0.21% | False |
| vol-scaled hold, net>0 | 7 | 4 | +0.06% | -0.03% to +0.14% | 25% | -0.05% | -0.03% | False |
| below, out of range | 120 | 4 | +0.00% | -0.01% to +0.03% | 25% | -0.01% | -0.01% | False |
| below, down 10% | 120 | 4 | -0.00% | -0.02% to +0.02% | 50% | -0.05% | -0.03% | False |
| ±10%, out of range | 120 | 4 | -1.30% | -2.05% to -0.56% | 25% | -5.13% | -2.83% | False |
| ±10%, down 10% | 120 | 4 | -2.02% | -3.09% to -0.94% | 0% | -7.87% | -4.33% | False |
| ±15%, out of range | 120 | 4 | -1.02% | -2.17% to +0.07% | 25% | -4.04% | -3.27% | False |
| ±15%, down 10% | 120 | 4 | -1.56% | -2.55% to -0.56% | 25% | -6.12% | -3.50% | False |

## Later 40% of calendar days

| Book | Reads | Days | %/day | 90% interval | Positive days | Max drawdown | Worst day | Clears |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |
| below hold | 74 | 3 | -0.01% | -0.03% to +0.01% | 33% | -0.05% | -0.03% | False |
| below hold, net>0 | 4 | 3 | +0.01% | +0.00% to +0.03% | 67% | +0.00% | +0.00% | False |
| below hold, fee above earlier median | 10 | 3 | +0.01% | -0.01% to +0.02% | 33% | -0.01% | -0.01% | False |
| ±10% hold | 74 | 3 | -0.43% | -0.90% to +0.03% | 33% | -1.30% | -1.28% | False |
| ±10% hold, net>0 | 4 | 3 | -0.05% | -0.06% to -0.03% | 0% | -0.10% | -0.06% | False |
| ±15% hold | 74 | 3 | -0.12% | -0.56% to +0.32% | 67% | -0.92% | -0.92% | False |
| ±15% hold, net>0 | 4 | 3 | -0.03% | -0.03% to -0.02% | 0% | -0.05% | -0.03% | False |
| ±25% hold | 74 | 3 | +0.14% | -0.25% to +0.53% | 67% | -0.54% | -0.54% | False |
| ±25% hold, net>0 | 4 | 3 | -0.02% | -0.02% to -0.02% | 0% | -0.04% | -0.02% | False |
| vol-scaled hold | 74 | 3 | +0.28% | +0.01% to +0.54% | 67% | -0.16% | -0.16% | False |
| vol-scaled hold, net>0 | 4 | 3 | -0.02% | -0.03% to -0.01% | 0% | -0.05% | -0.03% | False |
| below, out of range | 74 | 3 | +0.01% | -0.01% to +0.02% | 33% | -0.01% | -0.01% | False |
| below, down 10% | 74 | 3 | -0.01% | -0.03% to +0.01% | 33% | -0.05% | -0.03% | False |
| ±10%, out of range | 74 | 3 | -0.79% | -1.23% to -0.36% | 33% | -2.37% | -1.27% | False |
| ±10%, down 10% | 74 | 3 | -1.25% | -1.79% to -0.70% | 0% | -3.70% | -1.86% | False |
| ±15%, out of range | 74 | 3 | -0.27% | -0.78% to +0.25% | 33% | -1.08% | -1.08% | False |
| ±15%, down 10% | 74 | 3 | -0.91% | -1.47% to -0.35% | 33% | -2.71% | -1.61% | False |

Proposed: none. Sit in SOL.

