# OKX stock-perp paper book: rule changelog

## 2026-11-24 — context snapshot + shadow rules, log-only, no rule change

Kombucho approved on 24 Nov 2026: "build it as a log first and test it later". Nothing below is read by `book.py`,
`paper.py` or `gate.py`. No strategy, exit, indicator, sizing or gate rule changed. The live gate is still S&P only.

### What is logged
- `context.py [YYYY-MM-DD]` -> `data/okx-stocks/context-<date>.json` + one line in `context.jsonl`: USD macro calendar
  for the session and the next trading day (ForexFactory weekly JSON, nfs.faireconomy.media), earnings for the book
  universe and 21 megacaps (prior day after-close, session day, next 2 trading days; api.nasdaq.com), NYSE
  holiday/half-day/OPEX/month-end flags (rules, cross-checked with Nasdaq market-info), a fixed tag set (defined in the
  `context.py` docstring before any snapshot was taken), and an `x_read` section left `pending` for a separate agent run
  (accounts in `context_x_accounts.json`). Failed sources are logged as `error` and their tags are `null`.
  `hindsight: true` marks a snapshot written after the 09:30 ET open (24 Nov was backfilled at 22:01 Rome).
- `shadow.py [YYYY-MM-DD]` (run nightly from `commit-ledger.sh`) -> `shadow-<date>.json` + `shadow.jsonl`:
  1. **Shadow Nasdaq gate**: what a gate on Nasdaq (US100, fallback NQ=F) and an "S&P or Nasdaq" gate would have decided,
     same 1.5% threshold vs the prior 16:00 ET close, same 9:15 ET snapshot, with the ORB entries and book short entries
     each would have blocked. Backfilled 23 and 24 Nov. 24 Nov: S&P -0.966% (live gate open), Nasdaq -1.928% -> the
     Nasdaq and either-gates would have gated; the 5 ORB entries that day closed -$9.80. 23 Nov (before the live gate
     existed): all three variants gated (S&P +4.478%, Nasdaq +6.828%).
  2. **Shadow adverse-open exit, X = 0.75%**: for each paper book position open at 09:30 ET, flagged when the index it is
     exposed to points against it at the 9:15 ET snapshot (long: min(S&P, Nasdaq) < -0.75%; short: max > +0.75%;
     UVXY/SQQQ/SOXS count as index shorts). X is half the live gate threshold and above the 0.5% flat-open band. Logged
     for every position: flatten at the 09:30 ET OKX 5m open (0.05% fee + 0.05% slippage) vs the actual exit that session
     or the 16:00 ET mark. Disclosure: the inverse-product flip was added after seeing the 24 Nov backfill (UVXY long
     flagged on a down morning by the unflipped rule); X was not changed.

### Pre-registered test (decided 24 Nov 2026, before any forward data)
Common to all: post-gate sessions only (entered on/after 2026-11-24); fees 0.05%/side + slippage 0.05%/side;
t >= 2 with standard errors clustered by session day; must survive dropping the best 10 trades (or best 10 days for
day-level tests); same sign in both halves of the sample; no threshold changes. Run once at the minimum sample, again
at 2x. Fail any check -> stays log-only.
- **Context tags as an ORB filter**: tags `macro_high_impact_preopen`, `macro_high_impact_intraday`,
  `earnings_in_universe_today`, `fomc_today`, `opex_week`, `half_day`. Sleeve: ORB (`paper.py`). Test: mean per-trade
  net P&L on tagged vs untagged sessions. Minimum 40 post-gate sessions AND >= 10 tagged sessions per tag; tags with
  fewer are reported but not tested. Only tested if x_read is filled on >= 30 of those sessions for the x_read check:
  ORB trades taken against the overall_tone vs with it.
- **Context tags as a swing filter**: same tags plus `macro_high_impact_next_day`, on new book entries (all money
  sleeves pooled, then per sleeve with >= 20 entries). Minimum 40 post-gate sessions.
- **Nasdaq / either gate**: trades the variant would have blocked that the live S&P gate allowed. It passes only if
  those blocked trades have negative mean net P&L meeting the common checks. Minimum: 40 post-gate sessions and >= 8
  sessions where the variant gates but the S&P gate does not (or >= 30 blocked trades), whichever comes later.
- **Adverse-open exit**: per flagged position, delta = flatten-at-open P&L minus actual/hold P&L. Passes if mean delta
  > 0 with the common checks (clustered by day). Minimum 30 flagged position-days across >= 10 sessions. Unflagged
  positions are the control (their delta should be ~0 or negative; if flattening helps everyone, it is not the futures).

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
