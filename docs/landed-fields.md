# sol_usd and the rug fields

Nothing here changes the capital default. Sit in SOL.

Feature file: 167 mints. Scored, with a local 1m path and an age at that read: 139. Skipped: {'no candle': 21, 'no age': 0, 'no path': 7}.

## Capture multiple

Position fees in USD, divided by the share of the pool's hourly fees the SOL deposit would have earned. A position counts only when every hour it was open is in the forward log.

Clock hours in the log: 2026-10-11 21:00 UTC, 2026-10-11 22:00 UTC, 2026-10-12 03:00 UTC, 2026-10-12 06:00 UTC. Pools: 107. Fully covered: 23. Partial overlap: 89. Dropped because the deposit exceeded that hour's TVL: 0.
Multiples: 23. Median 0.13×, 10th 0.00×, 90th 1.24×.
23 positions, under 30, so the multiple is not judged

## Rug fields

Ruin is a 24h end at or below −80%. Missing fields do not reject. Same-sweep values fill a null only in that source, and only from a spot read at most 16 minutes later.

### as stored on the earliest read

Coverage: clusters 26, mint 26, freeze 26, lock 26, of 139.

#### All scored coins

| Rule | Ruins caught | False rejects |
| --- | ---: | ---: |
| age < 12h | 11 of 16 | 11 of 41 |
| age < 12h or clusters >= 1 | 12 of 16 | 17 of 41 |
| age < 12h or mint not renounced | 11 of 16 | 11 of 41 |
| age < 12h or freeze not renounced | 11 of 16 | 11 of 41 |
| age < 12h or lp locked < 25% | 12 of 16 | 17 of 41 |

#### Earlier 60%

| Rule | Ruins caught | False rejects |
| --- | ---: | ---: |
| age < 12h | 6 of 9 | 8 of 28 |
| age < 12h or clusters >= 1 | 7 of 9 | 14 of 28 |
| age < 12h or mint not renounced | 6 of 9 | 8 of 28 |
| age < 12h or freeze not renounced | 6 of 9 | 8 of 28 |
| age < 12h or lp locked < 25% | 7 of 9 | 14 of 28 |

#### Later 40%

| Rule | Ruins caught | False rejects |
| --- | ---: | ---: |
| age < 12h | 5 of 7 | 3 of 13 |
| age < 12h or clusters >= 1 | 5 of 7 | 3 of 13 |
| age < 12h or mint not renounced | 5 of 7 | 3 of 13 |
| age < 12h or freeze not renounced | 5 of 7 | 3 of 13 |
| age < 12h or lp locked < 25% | 5 of 7 | 3 of 13 |

### nulls filled from the same sweep

Coverage: clusters 70, mint 70, freeze 70, lock 70, of 139.

#### All scored coins

| Rule | Ruins caught | False rejects |
| --- | ---: | ---: |
| age < 12h | 11 of 16 | 11 of 41 |
| age < 12h or clusters >= 1 | 12 of 16 | 22 of 41 |
| age < 12h or mint not renounced | 11 of 16 | 11 of 41 |
| age < 12h or freeze not renounced | 11 of 16 | 11 of 41 |
| age < 12h or lp locked < 25% | 15 of 16 | 26 of 41 |

#### Earlier 60%

| Rule | Ruins caught | False rejects |
| --- | ---: | ---: |
| age < 12h | 6 of 9 | 8 of 28 |
| age < 12h or clusters >= 1 | 7 of 9 | 17 of 28 |
| age < 12h or mint not renounced | 6 of 9 | 8 of 28 |
| age < 12h or freeze not renounced | 6 of 9 | 8 of 28 |
| age < 12h or lp locked < 25% | 8 of 9 | 21 of 28 |

#### Later 40%

| Rule | Ruins caught | False rejects |
| --- | ---: | ---: |
| age < 12h | 5 of 7 | 3 of 13 |
| age < 12h or clusters >= 1 | 5 of 7 | 5 of 13 |
| age < 12h or mint not renounced | 5 of 7 | 3 of 13 |
| age < 12h or freeze not renounced | 5 of 7 | 3 of 13 |
| age < 12h or lp locked < 25% | 7 of 7 | 5 of 13 |

Adopted screen: none. Capital stays in SOL.
