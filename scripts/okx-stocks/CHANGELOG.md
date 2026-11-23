# OKX stock-perp paper book: rule changelog

## 2026-11-23 — rule freeze ended by user decision; futures gate + late-start fix (live from the 2026-11-24 session)

On 20 Nov 2026 Kombucho froze every strategy, exit and indicator to evaluate the book on ~100 trades. On 23 Nov 2026,
after a +4.5% S&P / +6.8% Nasdaq futures gap and a late session start, he chose to end the freeze for exactly these
changes. No other strategy rule, exit or indicator changed.

### Boundary for evaluation (split pre/post gate)
Closed paper trades in `data/okx-stocks/ledger.jsonl` at the change (23 Nov 2026, ~19:00 Europe/Rome):
**27 closed trades, -$52.13 total**

| src | session | closed | P&L |
|---|---|---|---|
| book (swing) | 2026-11-19 | 2 | -$5.28 (WDC, COHR stops) |
| orb | 2026-11-20 | 9 | -$18.54 |
| orb | 2026-11-23 | 15 | -$28.39 |
| book (swing) | 2026-11-23 | 1 | +$0.08 (MSFT RSI(2) rule exit) |

Excluded: the 19 Nov `orb-rv0 (no-edge demo)` book (18 exits) and all shadow positions/pairs.
Still open at the boundary and entered under the frozen rules (count them as PRE-gate when they close):
ARM and SAMSUNG (opened 19 Nov), SPY and QQQ (opened 20 Nov), all Downtrend EMA retest shorts.
**Split rule: a trade is pre-gate if it was entered on or before 2026-11-23, post-gate if entered on or after
2026-11-24.** (Swing book closes later on 23 Nov, if any, are still pre-gate by this rule.)

### 1. Futures gate (`scripts/okx-stocks/gate.py`)
- Input: the pre-open snapshot `futures.py` takes at 9:15 ET (15:15 Europe/Rome in winter): % change of the S&P
  futures last price vs the prior weekday 16:00 ET cash close. Source OKX `US500-USDT-SWAP`; fallback Yahoo `ES=F`.
- Rule: `|change| > 1.5%` (strictly greater) -> the session is **GATED**:
  - `paper.py` (ORB) takes no new entries that day; each would-be entry is logged `skip`, `why: futures_gate`.
  - `book.py` opens no new SHORT positions that day; the signal is logged `skipped: futures_gate` and tracked as a
    shadow (same as any other skip), so the cost/benefit of the gate is measurable.
  - Longs and all existing positions (stops, rule exits, time stops) are untouched.
- State file per session: `data/okx-stocks/gate-YYYY-MM-DD.json` (reading, source, threshold, gated, direction,
  problems) plus one `ev: gate` ledger line. The first good reading of the day is final (not overwritten).
- Fail-open: missing reading, last bar > 20 min old, prior-close bar not the 16:00 ET close, or reading taken outside
  04:00–09:35 ET -> not gated; logged in the gate file and as one `ev: gate_fail_open` ledger line per reader per day.
- `review.py` prints one gate line per session (state + skip counts).

### 2. Late-start fix (`paper.py`, scheduler)
- `paper.py` started after 9:36 ET: logs `skip`, `why: late_start_skip`, takes no ORB entries that day and exits.
  Missed minutes are no longer replayed into `replay` fills.
- A trigger bar processed more than 180 s after it closed (machine paused mid-session) is not entered:
  `skip`, `why: stale_bar_skip`. Exits of open positions are still processed normally.
- Scheduler (`/workspace/dexter-handoff/run/okx-weekday.sh`, copy in `scripts/okx-stocks/scheduler/`):
  futures at 9:15 ET and paper.py at 9:20 ET, computed from ET (correct in US/EU DST-gap weeks), wait loop polls
  every 5 s instead of 20 s, futures timeout 30 s -> 90 s. Book slots unchanged (15:20 then every 30 min, plus 22:30).
