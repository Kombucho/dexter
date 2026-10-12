# Rug screen

Ruin is a 24h end at or below −80%. The age rule is under 12h. A supply add-on uses 25%, and it fires only when that field is stored. Missing authority, lock, and shared-funder fields are counted and not used as a rule.

## All coins with a 24h path

Coins: 139.
Ruins (24h end ≤ −80%): 17. Ended positive: 40.

| Rule | Ruins caught | Recall | False rejects | False-reject rate |
| --- | ---: | ---: | ---: | ---: |
| age < 6h | 6 of 17 | 35% | 7 of 40 | 18% |
| age < 12h | 11 of 17 | 65% | 11 of 40 | 28% |
| age < 12h or top10 >= 25% | 11 of 17 | 65% | 15 of 40 | 38% |
| age < 12h or bundler >= 25% | 11 of 17 | 65% | 15 of 40 | 38% |
| age < 12h or dev >= 25% | 11 of 17 | 65% | 11 of 40 | 28% |
| age < 12h or 1h net flow < 0 | 13 of 17 | 76% | 24 of 40 | 60% |


## Earlier 60%

Coins: 83.
Ruins (24h end ≤ −80%): 10. Ended positive: 27.

| Rule | Ruins caught | Recall | False rejects | False-reject rate |
| --- | ---: | ---: | ---: | ---: |
| age < 6h | 5 of 10 | 50% | 4 of 27 | 15% |
| age < 12h | 6 of 10 | 60% | 8 of 27 | 30% |
| age < 12h or top10 >= 25% | 6 of 10 | 60% | 10 of 27 | 37% |
| age < 12h or bundler >= 25% | 6 of 10 | 60% | 11 of 27 | 41% |
| age < 12h or dev >= 25% | 6 of 10 | 60% | 8 of 27 | 30% |
| age < 12h or 1h net flow < 0 | 7 of 10 | 70% | 16 of 27 | 59% |


## Later 40%

Coins: 56.
Ruins (24h end ≤ −80%): 7. Ended positive: 13.

| Rule | Ruins caught | Recall | False rejects | False-reject rate |
| --- | ---: | ---: | ---: | ---: |
| age < 6h | 1 of 7 | 14% | 3 of 13 | 23% |
| age < 12h | 5 of 7 | 71% | 3 of 13 | 23% |
| age < 12h or top10 >= 25% | 5 of 7 | 71% | 5 of 13 | 38% |
| age < 12h or bundler >= 25% | 5 of 7 | 71% | 4 of 13 | 31% |
| age < 12h or dev >= 25% | 5 of 7 | 71% | 3 of 13 | 23% |
| age < 12h or 1h net flow < 0 | 6 of 7 | 86% | 8 of 13 | 62% |


## Fields too thin to be a rule

These are present on the coins above, and absent on the rest. A rule that treated absence as safe would be a coverage rule.

- shared_funder_clusters: 32 of 139
- renounced_mint: 32 of 139
- renounced_freeze: 32 of 139
- lp_lock: 32 of 139

Adopted screen: none. Capital stays in SOL.

