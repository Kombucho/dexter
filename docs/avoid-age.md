# Age avoid on 1m candles

Thresholds are the age-card buckets. They were not chosen from this sample.

## All coins

Coins: 160.
Coins whose 24h low hit −70%: 34.

| Rule | Kept | Rejected | Ruins caught | Wrong rejects (end > 0) | Sum of rejected losses | Gain missed | %/day | 90% interval | Positive days | Max DD | Worst day | Worst end kept | Clears |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- |
| sit | 160 | 0 | 0 | 0 | +0.0 pp | +0.0 pp | +0.00% | +0.00% to +0.00% | 0% of 6 | +0.00% | +0.00% | -99.96% | False |
| hold | 160 | 0 | 0 | 0 | +0.0 pp | +0.0 pp | -3.51% | -19.62% to +12.58% | 50% of 6 | -51.38% | -34.65% | -99.96% | False |
| avoid under 6h | 144 | 16 | 9 | 7 | -743.3 pp | +872.7 pp | -5.20% | -19.17% to +11.21% | 17% of 6 | -56.10% | -26.47% | -99.96% | False |
| avoid under 12h | 125 | 35 | 19 | 11 | -1712.2 pp | +1205.7 pp | +0.37% | -10.37% to +16.01% | 17% of 6 | -35.62% | -13.46% | -99.96% | False |
| only 72h and older | 71 | 89 | 29 | 24 | -3833.2 pp | +4188.6 pp | -4.28% | -6.33% to -2.71% | 0% of 6 | -23.26% | -9.72% | -91.28% | False |

Sum of rejected losses is the sum of the 24h ends of rejected coins that finished negative, in percentage points of one coin each. It is not a portfolio return. Worst end kept is the worst 24h end among coins the rule still holds.

## Earlier 60% of coins

Coins: 96.
Coins whose 24h low hit −70%: 18.

| Rule | Kept | Rejected | Ruins caught | Wrong rejects (end > 0) | Sum of rejected losses | Gain missed | %/day | 90% interval | Positive days | Max DD | Worst day | Worst end kept | Clears |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- |
| sit | 96 | 0 | 0 | 0 | +0.0 pp | +0.0 pp | +0.00% | +0.00% to +0.00% | 0% of 3 | +0.00% | +0.00% | -99.96% | False |
| hold | 96 | 0 | 0 | 0 | +0.0 pp | +0.0 pp | +10.62% | -3.90% to +25.13% | 67% of 3 | -7.94% | -7.94% | -99.96% | False |
| avoid under 6h | 86 | 10 | 6 | 4 | -512.0 pp | +593.2 pp | +7.43% | -12.23% to +27.09% | 33% of 3 | -19.33% | -16.86% | -99.96% | False |
| avoid under 12h | 77 | 19 | 8 | 8 | -823.4 pp | +926.2 pp | +8.09% | -10.97% to +27.15% | 33% of 3 | -18.63% | -13.46% | -99.96% | False |
| only 72h and older | 47 | 49 | 14 | 15 | -2076.8 pp | +3091.8 pp | -3.96% | -4.42% to -3.51% | 0% of 3 | -11.43% | -4.76% | -91.28% | False |

Sum of rejected losses is the sum of the 24h ends of rejected coins that finished negative, in percentage points of one coin each. It is not a portfolio return. Worst end kept is the worst 24h end among coins the rule still holds.

## Later 40% of coins

Coins: 64.
Coins whose 24h low hit −70%: 16.

| Rule | Kept | Rejected | Ruins caught | Wrong rejects (end > 0) | Sum of rejected losses | Gain missed | %/day | 90% interval | Positive days | Max DD | Worst day | Worst end kept | Clears |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- |
| sit | 64 | 0 | 0 | 0 | +0.0 pp | +0.0 pp | +0.00% | +0.00% to +0.00% | 0% of 3 | +0.00% | +0.00% | -99.86% | False |
| hold | 64 | 0 | 0 | 0 | +0.0 pp | +0.0 pp | -17.64% | -30.55% to -4.74% | 33% of 3 | -47.19% | -34.65% | -99.86% | False |
| avoid under 6h | 58 | 6 | 3 | 3 | -231.3 pp | +279.5 pp | -17.83% | -25.10% to -10.57% | 0% of 3 | -45.58% | -26.47% | -99.86% | False |
| avoid under 12h | 48 | 16 | 11 | 3 | -888.8 pp | +279.5 pp | -7.36% | -11.61% to -3.10% | 0% of 3 | -20.87% | -13.20% | -92.20% | False |
| only 72h and older | 24 | 40 | 15 | 9 | -1756.4 pp | +1096.8 pp | -4.60% | -7.26% to -1.94% | 0% of 3 | -13.36% | -9.72% | -67.52% | False |

Sum of rejected losses is the sum of the 24h ends of rejected coins that finished negative, in percentage points of one coin each. It is not a portfolio return. Worst end kept is the worst 24h end among coins the rule still holds.

A rule is adopted only when both halves clear the bar, including the cost versus sitting. Adopted: none. Sit in SOL.

