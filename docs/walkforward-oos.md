# Walk-forward, before any default change

No rule below is adopted. A pass would be a proposal, and the printed decision stays sit in SOL.

## LP, fees only in the bins the price traded

Reads with a stored LP outcome and a candle cache: 226 of 228 outcomes, 73 of 73 pools. The other pools have no cache and were not fetched.
On the 1h holds that completed, active-bin fees sum to 0.080 times the pool-average fee the old sim would have booked.
Out of sample is the later days, the last 40% of calendar days. The earlier days are the description.

### Later days

- no LP: mean/day +0.00% (90% +0.00% to +0.00%), positive days 0% of 3, max DD +0.00%, worst decile +0.00%, cost 0.0000 vs sitting 0.0000. sitting out is the default.
- hold_1h: mean/day -0.03% (90% -0.06% to -0.00%), positive days 33% of 3, max DD -0.10%, worst decile -0.09%, cost 0.0010 vs sitting 0.0000. mean or compounded is not positive.
- stop_1h: mean/day -0.03% (90% -0.06% to -0.00%), positive days 33% of 3, max DD -0.10%, worst decile -0.09%, cost 0.0010 vs sitting 0.0000. mean or compounded is not positive.
- oor_1h: mean/day -0.01% (90% -0.01% to +0.00%), positive days 33% of 3, max DD -0.02%, worst decile -0.02%, cost 0.0003 vs sitting 0.0000. mean or compounded is not positive.
- hold_6h: mean/day -1.27% (90% -2.16% to -0.38%), positive days 0% of 3, max DD -3.79%, worst decile -2.82%, cost 0.0384 vs sitting 0.0001. mean or compounded is not positive.
- stop_6h: mean/day -1.35% (90% -2.33% to -0.38%), positive days 0% of 3, max DD -4.03%, worst decile -3.07%, cost 0.0408 vs sitting 0.0001. mean or compounded is not positive.
- oor_6h: mean/day -0.20% (90% -0.40% to -0.00%), positive days 33% of 3, max DD -0.62%, worst decile -0.57%, cost 0.0062 vs sitting 0.0001. mean or compounded is not positive.
- voldie_6h: mean/day -1.26% (90% -2.15% to -0.36%), positive days 0% of 3, max DD -3.74%, worst decile -2.82%, cost 0.0379 vs sitting 0.0001. mean or compounded is not positive.
- hold_24h: mean/day -6.70% (90% -8.04% to -5.36%), positive days 0% of 3, max DD -18.83%, worst decile -8.21%, cost 0.2016 vs sitting 0.0002. mean or compounded is not positive.
- stop_24h: mean/day -6.52% (90% -8.35% to -4.69%), positive days 0% of 3, max DD -18.37%, worst decile -9.19%, cost 0.1961 vs sitting 0.0002. mean or compounded is not positive.
- oor_24h: mean/day -0.19% (90% -0.38% to +0.01%), positive days 67% of 3, max DD -0.57%, worst decile -0.57%, cost 0.0058 vs sitting 0.0001. mean or compounded is not positive.
- voldie_24h: mean/day -4.40% (90% -5.99% to -2.82%), positive days 0% of 3, max DD -12.71%, worst decile -6.16%, cost 0.1325 vs sitting 0.0001. mean or compounded is not positive.

Per day, pool-weighted:

  hold_1h: 10-06 +0.00%, 10-09 -0.01%, 10-10 -0.09%
  stop_1h: 10-06 +0.00%, 10-09 -0.01%, 10-10 -0.09%
  oor_1h: 10-06 +0.00%, 10-09 -0.00%, 10-10 -0.02%
  hold_6h: 10-06 -0.84%, 10-09 -0.15%, 10-10 -2.82%
  stop_6h: 10-06 -0.84%, 10-09 -0.15%, 10-10 -3.07%
  oor_6h: 10-06 +0.01%, 10-09 -0.04%, 10-10 -0.57%
  voldie_6h: 10-06 -0.81%, 10-09 -0.14%, 10-10 -2.82%
  hold_24h: 10-06 -8.21%, 10-09 -4.19%, 10-10 -7.70%
  stop_24h: 10-06 -9.19%, 10-09 -3.70%, 10-10 -6.66%
  oor_24h: 10-06 +0.01%, 10-09 +0.00%, 10-10 -0.57%
  voldie_24h: 10-06 -6.16%, 10-09 -1.40%, 10-10 -5.66%

### Earlier days

- no LP: mean/day +0.00% (90% +0.00% to +0.00%), positive days 0% of 4, max DD +0.00%, worst decile +0.00%, cost 0.0000 vs sitting 0.0000. sitting out is the default.
- hold_1h: mean/day -0.16% (90% -0.25% to -0.08%), positive days 0% of 4, max DD -0.63%, worst decile -0.30%, cost 0.0048 vs sitting 0.0000. mean or compounded is not positive.
- stop_1h: mean/day -0.16% (90% -0.25% to -0.08%), positive days 0% of 4, max DD -0.63%, worst decile -0.30%, cost 0.0048 vs sitting 0.0000. mean or compounded is not positive.
- oor_1h: mean/day -0.06% (90% -0.09% to -0.02%), positive days 0% of 4, max DD -0.22%, worst decile -0.11%, cost 0.0017 vs sitting 0.0000. mean or compounded is not positive.
- hold_6h: mean/day -3.03% (90% -4.39% to -1.40%), positive days 0% of 4, max DD -11.64%, worst decile -5.28%, cost 0.0914 vs sitting 0.0002. mean or compounded is not positive.
- stop_6h: mean/day -3.28% (90% -4.69% to -1.54%), positive days 0% of 4, max DD -12.57%, worst decile -5.41%, cost 0.0992 vs sitting 0.0002. mean or compounded is not positive.
- oor_6h: mean/day -0.95% (90% -1.41% to -0.47%), positive days 0% of 4, max DD -3.74%, worst decile -1.80%, cost 0.0287 vs sitting 0.0001. mean or compounded is not positive.
- voldie_6h: mean/day -2.80% (90% -4.35% to -1.22%), positive days 0% of 4, max DD -10.81%, worst decile -5.64%, cost 0.0843 vs sitting 0.0001. mean or compounded is not positive.
- hold_24h: mean/day -13.94% (90% -16.27% to -10.38%), positive days 0% of 4, max DD -45.34%, worst decile -17.75%, cost 0.4244 vs sitting 0.0021. mean or compounded is not positive.
- stop_24h: mean/day -11.35% (90% -12.68% to -10.23%), positive days 0% of 4, max DD -38.27%, worst decile -13.10%, cost 0.3425 vs sitting 0.0007. mean or compounded is not positive.
- oor_24h: mean/day -1.83% (90% -2.38% to -1.18%), positive days 0% of 4, max DD -7.12%, worst decile -2.89%, cost 0.0556 vs sitting 0.0003. mean or compounded is not positive.
- voldie_24h: mean/day -8.76% (90% -10.92% to -6.61%), positive days 0% of 4, max DD -30.83%, worst decile -12.74%, cost 0.2644 vs sitting 0.0005. mean or compounded is not positive.

Proposed from the LP test: none.

## Coins

One row per coin, the earliest in-universe read. The walk-forward fits only on earlier days and scores the day. `age>=72h` is not fit; its window is the later 40% of coins. Sitting is the default on every row.

- h6 sit: usable 142, mean/day +0.00% (90% +0.00% to +0.00%), positive days 0% of 6, max DD +0.00%, worst decile +0.00%. Said yes on 0% of 142 scored coins. the default. Its cost is the missed gain, reported on each rule as cost versus sitting.
- h6 age>=72h on the later coins: usable 142, mean/day -3.13% (90% -5.56% to -0.70%), positive days 0% of 2, max DD -6.22%, worst decile -5.56%. Said yes on 37% of 57 scored coins. Cost 0.1553 vs sitting 0.0435. deployed on 2 days.
- h6 age only: usable 142, mean/day -2.25% (90% -4.13% to -0.37%), positive days 0% of 5, max DD -4.48%, worst decile -4.13%. Said yes on 4% of 114 scored coins. Cost 0.1575 vs sitting 0.1292. deployed on 2 days.
- h6 age+insider_held: usable 47, mean/day -1.05% (90% -1.05% to -1.05%), positive days 0% of 1, max DD -1.05%, worst decile -1.05%. Said yes on 6% of 17 scored coins. Cost 0.0623 vs sitting 0.0307. deployed on 1 days.
- h6 age+bundler_held: usable 142, mean/day -0.11% (90% -0.53% to +0.30%), positive days 60% of 5, max DD -1.09%, worst decile -1.08%. Said yes on 11% of 114 scored coins. Cost 0.1370 vs sitting 0.1292. mean or compounded is not positive.
- h6 age+deployer_launches: usable 28, mean/day +0.00% (90% n/a to n/a), positive days 0% of 0, max DD +0.00%, worst decile +0.00%. not enough earlier days to fit (28 coins across 1 days).
- h6 age+deployer_held: usable 142, mean/day -0.03% (90% -0.40% to +0.35%), positive days 40% of 5, max DD -0.72%, worst decile -0.72%. Said yes on 4% of 114 scored coins. Cost 0.1326 vs sitting 0.1292. mean or compounded is not positive.
- h6 age+top10: usable 142, mean/day -4.49% (90% -7.13% to -1.85%), positive days 20% of 5, max DD -16.98%, worst decile -8.71%. Said yes on 25% of 114 scored coins. Cost 0.2629 vs sitting 0.1292. mean or compounded is not positive.
- h6 age+holders: usable 142, mean/day +0.13% (90% +0.04% to +0.22%), positive days 40% of 5, max DD +0.00%, worst decile +0.04%. Said yes on 4% of 114 scored coins. Cost 0.1306 vs sitting 0.1292. deployed on 2 days.
- h6 age+net_flow_1h: usable 142, mean/day -1.17% (90% -2.39% to +0.06%), positive days 40% of 5, max DD -5.77%, worst decile -3.82%. Said yes on 11% of 114 scored coins. Cost 0.1777 vs sitting 0.1292. mean or compounded is not positive.
- h24 sit: usable 141, mean/day +0.00% (90% +0.00% to +0.00%), positive days 0% of 6, max DD +0.00%, worst decile +0.00%. Said yes on 0% of 141 scored coins. the default. Its cost is the missed gain, reported on each rule as cost versus sitting.
- h24 age>=72h on the later coins: usable 141, mean/day -3.93% (90% -8.21% to +0.35%), positive days 50% of 2, max DD -8.21%, worst decile -8.21%. Said yes on 37% of 57 scored coins. Cost 0.3139 vs sitting 0.1600. deployed on 2 days.
- h24 age only: usable 141, mean/day +0.50% (90% -0.62% to +1.63%), positive days 20% of 5, max DD -0.62%, worst decile -0.62%. Said yes on 7% of 113 scored coins. Cost 0.2716 vs sitting 0.2665. deployed on 2 days.
- h24 age+insider_held: usable 46, mean/day +0.00% (90% +0.00% to +0.00%), positive days 0% of 1, max DD +0.00%, worst decile +0.00%. Said yes on 0% of 16 scored coins. Cost 0.0846 vs sitting 0.0846. deployed on 0 days.
- h24 age+bundler_held: usable 141, mean/day -0.34% (90% -3.51% to +2.82%), positive days 20% of 5, max DD -5.78%, worst decile -4.70%. Said yes on 14% of 113 scored coins. Cost 0.3082 vs sitting 0.2665. mean or compounded is not positive.
- h24 age+deployer_launches: usable 28, mean/day +0.00% (90% n/a to n/a), positive days 0% of 0, max DD +0.00%, worst decile +0.00%. not enough earlier days to fit (28 coins across 1 days).
- h24 age+deployer_held: usable 141, mean/day +0.07% (90% +0.07% to +0.07%), positive days 20% of 5, max DD +0.00%, worst decile +0.07%. Said yes on 3% of 113 scored coins. Cost 0.2669 vs sitting 0.2665. deployed on 1 days.
- h24 age+top10: usable 141, mean/day -0.63% (90% -0.63% to -0.63%), positive days 0% of 5, max DD -0.63%, worst decile -0.63%. Said yes on 4% of 113 scored coins. Cost 0.2712 vs sitting 0.2665. deployed on 1 days.
- h24 age+holders: usable 141, mean/day -3.42% (90% -3.42% to -3.42%), positive days 0% of 5, max DD -3.42%, worst decile -3.42%. Said yes on 10% of 113 scored coins. Cost 0.2969 vs sitting 0.2665. deployed on 1 days.
- h24 age+net_flow_1h: usable 141, mean/day +1.25% (90% +0.86% to +1.63%), positive days 40% of 5, max DD +0.00%, worst decile +0.86%. Said yes on 6% of 113 scored coins. Cost 0.2649 vs sitting 0.2665. deployed on 2 days.

Proposed from the coin test: none.

## Real Meteora positions

The forward TVL log's first hour is 2026-10-11 21:00 UTC, 107 pools, one point each. The harvest file closes on 2026-09-28. No closed position in that file was open during the logged hour, so the capture multiple is still blank. The hourly fee and volume history over the harvest window is not in this snapshot.

