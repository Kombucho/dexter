# Micro strategies

Event-driven, defined-risk trades that Kombucho places himself. This folder is a playbook and a log, not a bot: no orders, no keys, no automation. It is separate from the OKX stocks book and the Hyperliquid daily routine.

Fill the template below in full **before** the trade. After entry, copy the filled template into `micro/YYYY-MM-DD-<name>.md` and append one line to `micro/trades.jsonl`. Leave exit and review fields blank until the trade is closed.

One trade is not evidence. After 20 or more closed micro trades, review hit rate and average R honestly, and only then decide what to keep, change, or drop.

All times in this folder are Europe/Rome unless marked otherwise. Do not invent prints, prices, or fills: if a number is an estimate, say so.

## Template (fill before entry)

### (a) Thesis + sources

What is the idea, in one or two sentences, and why now?

List the sources that support it. Check the TA accounts (for example [@bull_genius](https://x.com/bull_genius), [@BidaoOfficial](https://x.com/BidaoOfficial)) and [@KobeissiLetter](https://x.com/KobeissiLetter) for macro headlines. Quote or paraphrase what they actually said, with the time you read it. Do not pad the thesis with sources you did not check.

### (b) Catalyst + time (Europe/Rome)

The event that can make the idea right or wrong (data print, open, expiry, announcement), and the exact time it is due.

### (c) Scenarios

Write the plausible paths **before** the event, and what each one means for the trade. Example shape:

- **Hot:** [what the print or event looks like]. Meaning: [entry path, or stand down].
- **In line:** [...]. Meaning: [...].
- **Soft:** [...]. Meaning: [...].

Include a "no trade" path. If the market does the opposite of the thesis, you are out nothing.

### (d) Entry trigger

Pre-set, exact, and observable. No improvising after the print. Spell out the levels and the confirmation, for example:

- Bounce to [price] or [percent] above the [time] print, then a 5-minute candle close back under [level].
- Confirmation: Nasdaq futures down [percent] from their high, or below yesterday's close.
- Alternate path, if any (for example a hot print with price already under the level, no bounce required).

Say when the window opens and when it expires (for example 14:30–18:00). If the trigger never prints, there is no trade.

### (e) Instrument + sizing

- Venue and contract (full name, expiry, strike, call or put). Confirm it in the order window before sizing.
- Hard budget, including fees.
- Sizing rule: limit = ask + $40. Size so that `size × limit + fees` stays at or under the budget. If that would exceed the budget, size down. If even the smaller size does not fit, skip the trade.
- Order type (for example Fill-or-Kill) and who clicks: Kombucho places and cancels his own orders.

### (f) Max loss

Max loss = the premium paid (plus fees). No short options, no undefined risk, no adding after a loss. Write the dollar cap here.

### (g) Exit plan

Write this before entry, then follow it:

- Take-profit levels (contract price and/or underlying price), and whether the position is scaled or sold in one ticket.
- Invalidation level: if this prints and holds, the thesis is wrong; sell what's left at the bid.
- Never hold into the last day before expiry. Set the latest exit date.
- If take-profit orders will be left resting, say so; if they will be worked by hand, say that too.

### (h) Post-trade review

Fill after close (leave blank while the trade is open):

- Fill: price, size, time, fees, total cost.
- Exit: price, size, time, fees, total proceeds.
- PnL and R (PnL divided by max loss).
- Did the pre-set trigger fire as written, or was the entry improvised?
- Lessons: what to repeat, what to change, what to ignore next time.

## File layout

- `micro/README.md` — this playbook and the template.
- `micro/YYYY-MM-DD-<name>.md` — one filled template per trade, written at or right after entry, updated at exit.
- `micro/trades.jsonl` — one JSON object per line, same trade, for later review. Schema:

```text
id, date, file, status,
thesis, sources, catalyst, catalyst_time_rome,
scenarios, trigger_planned, trigger_fired,
instrument, side, size, fill, limit, fee, cost, budget, max_loss,
exit_plan, invalidation, latest_exit,
exit (price, size, time, proceeds), realized_pnl, r_multiple,
trigger_worked, lessons
```

Numeric fields that are not yet known must be `null`, never guessed.
