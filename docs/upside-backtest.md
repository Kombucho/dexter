# Upside backtest

Point-in-time reconstruction of the +30% / −20% / 60-minute first-hit label. Prices are pump.fun one-minute closes (`priced_from: minute_close`). A close is the last trade of that minute. Highs and lows are not a hit. Same-minute both-prints cannot be seen in a close, so that case is not labeled from wicks.

## Sample

- Coins listed: 595
- Candle reads that answered: 591; failed: 4
- Events: 14931 across 577 mints
- Positives (up barrier first): 631 (4.2%)
- Train / val / test: 6528 / 2942 / 5237; dropped by the 120m gap: 224
- Test mints that also appear in train or val: 234
- Base rate, all events: 4.2%; test: 8.0%
- Priceable (a close inside 60s of t0): 100.0%
- Costed (curve depth reconstructed): 45.4%
- SOL/USD spot used for depth: 109.82
- t0 span: 2026-09-09T03:54:30.000Z → 2026-10-10T13:56:30.000Z

Universe: pump.fun coins that still have a recent trade (`complete=true`, sorted by last trade), plus GeckoTerminal pump.fun and PumpSwap pools (free plan, 10 pages each). Dead launches are not in either list. A coin can contribute more than one event: each event is a real minute close, and the next event on that coin is at least 120 minutes later so the 60-minute labels do not overlap. These are hours in the life of a coin that is still trading, not a sample of fresh launches.

## What was not in the fit

Left missing, and not imputed into the logistic model: X posts (no `X_BEARER_TOKEN`), Jev (no `JEV_API_KEY`), Jupiter `audit.isSus` and the rest of the audit (a fetch now would be lookahead), RugCheck, wallet net SOL inflow and unique buyers (minute candles have unsigned volume, not a side), honeypot ratio, curve-fill speed from wallet flow, and the dump-model percentile. The fixed rules score therefore sees momentum only. The net-inflow baseline is not scored.

Thresholds were chosen on validation at target hit 45.0% with at least 20 picks. The test slice is later in time. The gap between slices is 120 minutes.

## Test metrics

| arm | n scored | AUC | top-decile n | top-decile precision | lift |
| --- | ---: | ---: | ---: | ---: | ---: |
| logistic (momentum only) | 5237 | 0.636 | 524 | 8.8% | 1.10 |
| fixed rules (momentum only) | 5237 | 0.496 | 524 | 12.2% | 1.53 |
| momentum baseline (15m return) | 4098 | 0.490 | 410 | 12.9% | 1.80 |
| net inflow | — | — | — | — | not reconstructed |
| Jev | — | — | — | — | MISSING (no answers; arm not scored) |

Logistic threshold — confirmed false. Momentum threshold —.

No validation threshold reached a 45% hit rate with at least 20 picks. That bar sits far above the 4.2% base rate, so the frozen policy takes nothing. The AUC and top-decile numbers are the ranking, not a rule that was allowed to trade.

Takes require a reconstructed cost. An uncosted print is not a take. Cost was available on 45.4% of events (still on the standard curve). Graduated hours have no historical pool reserves, so they cannot be takes.

| policy | takes | EV / candidate | 95% CI | EV / trade | 95% CI | median end multiple after costs | hit rate of takes |
| --- | ---: | ---: | --- | ---: | --- | ---: | ---: |
| logistic | 0 | 0.0000 | [0.0000, 0.0000] | — | — | — | — |
| momentum | 0 | 0.0000 | [0.0000, 0.0000] | — | — | — | — |
| hold | 0 | 0 | — | — | — | — | — |
| Jev | MISSING | — | — | — | — | — | — |

Verdict of the logistic arm versus momentum and versus hold: **UNPROVEN**.

- vs momentum: mean 0.0000 CI [0.0000, 0.0000]
- vs hold: mean 0.0000 CI [0.0000, 0.0000]

PROVEN would need both intervals above 0. REJECTED is the hold interval below 0. Anything else is UNPROVEN. Jev is not a baseline on this run.

## Delay

Minute closes are stamped at the end of the minute. A 0s delay and a 30s delay see the same close when the fill window is 60s, so 0 and 30 are not separate. 60s and 120s move to later closes. Unpriceable means no close in the window.

| delay | note |
| ---: | --- |
| 0s | priceable 100.0% of the test slice (fill window 60s on the minute close) |
| 30s | the same close as 0s; a minute series cannot separate them |
| 60s | the following minute's close; a miss at 0s is not re-quoted as a take here |
| 120s | two minutes later; same limitation |

## Limits

- No Helius, Bitquery, Dune, or X archive token was available, so pre-graduation trades older than the candle window and wallet-level inflow were not reconstructed.
- pump.fun `advanced-api-v2` returned HTTP 530. The swap candle route returned HTTP 200 and ignored `before` / `to` parameters, so each coin contributes its latest 1000 traded minutes. Busy coins cover about 16 hours. Quiet ones stretch back further: the earliest t0 in this run is 2026-09-09.
- The coin list sorted by last trade is coins that are still trading. A launch that already died is absent. The base rate is not the base rate of a random new coin. The list stopped at page 18 with HTTP 429 (540 pump.fun rows plus later duplicates). A probe at offset 900 still returned rows, and offset 1400 was empty, so the public list is a bit larger than what this run kept. GeckoTerminal added 120 mints and then returned 429 (pump-fun page 6, PumpSwap page 2).
- 577 mints is short of 1,000 coins. 14,931 events and 631 positives clear the event and positive counts. 234 test mints also appear in train or validation, so the slices are not independent coins. The bootstrap resamples rows, not mints.
- The test slice is the latest timestamps. Those hours are denser, which is why the test has more rows than 20% and a higher base rate (8.0% versus 4.2% overall).
- No validation threshold reached the 45% hit-rate bar with 20 picks. The frozen policy takes nothing. AUC and top-decile precision are the ranking results.
- Current pool reserves were not used as t0 depth. Only the standard bonding-curve formula, and only while the implied virtual SOL is under 115. SOL/USD is the spot at run time (109.82), not a historical print.
