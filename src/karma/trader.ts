import type { PumpInterval } from "./sources/pumpfun";

/** One USD candle from any source (pump.fun, GeckoTerminal, GMGN). `t` in unix seconds. */
export type Candle = { t: number; o: number; h: number; l: number; c: number };

/**
 * A plain human trade on a coin you checked: $STAKE in at the price when Karma checked it, then
 *   · it doubles      → sell half (your $100 back), let the rest ride
 *   · after that      → sell the rest once it falls TRAIL below its high
 *   · it halves first → sell everything (stop loss)
 *   · neither yet     → still holding, valued at the last price
 * Every sell and the buy pay FEE (pump.fun's fee plus slippage). A candle that touches both the double and the stop is
 * read as the stop: when the order inside a candle is unknown, the worse fill.
 *
 * Example: $100 in at $1 buys 98 tokens (2% fee). A candle reaches $3 → 49 sold at $2 ($96 back), high $3. A later
 * candle dips to $1.80 (40% off the high) → the other 49 sold there ($86). $182 out of $100 in: +$82.
 */

export const STAKE = 100;
export const TP = 2;
export const STOP = 0.5;
export const TRAIL = 0.4;
export const FEE = 0.02;
const WICK = 5;

export type TradeState = "holding" | "stopped" | "took profit" | "rode out";

export interface Trade {
  /** Dollars out (sold) plus dollars still held, after fees. */
  value: number;
  pnl: number;
  state: TradeState;
  /** Highest price since the check, as a multiple of the entry. Null without a price path. */
  peak: number | null;
  /** Latest price as a multiple of the entry. */
  now: number;
}

/**
 * The finest interval whose last 1000 candles reach back to `since` (pump.fun serves the newest 1000), for a coin that
 * trades every candle. A quiet coin skips empty candles, so its 1000 reach further back.
 */
export function intervalFor(since: number, now: number): PumpInterval {
  const span = now - since;
  if (span < 15 * 3600) return "1m";
  if (span < 3.3 * 86400) return "5m";
  if (span < 10 * 86400) return "15m";
  if (span < 40 * 86400) return "1h";
  return "4h";
}

/** The trade from `at` (unix seconds) through `candles` (ascending). Null when the series doesn't reach back to `at`. */
export function simulate(raw: Candle[], at: number): Trade | null {
  if (!raw.length || raw[0].t > at) return null;
  // A wick past WICK× the candle's body is a bad print, not a fill anyone got (pumpFunCandles does the same).
  const candles = raw.map((k) => ({ ...k, h: Math.min(k.h, Math.max(k.o, k.c) * WICK), l: Math.max(k.l, Math.min(k.o, k.c) / WICK) }));
  // Entry: the last price at or before the check.
  let i = 0;
  while (i + 1 < candles.length && candles[i + 1].t <= at) i++;
  const entry = candles[i].c;
  if (!(entry > 0)) return null;
  const rest = candles.slice(i + 1);
  const peak = Math.max(entry, ...rest.map((k) => k.h)) / entry;
  const now = candles.at(-1)!.c / entry;
  const out = (value: number, state: TradeState): Trade => ({ value, pnl: value - STAKE, state, peak, now });
  let tokens = (STAKE * (1 - FEE)) / entry;
  let cash = 0;
  let took = false;
  let high = entry;
  for (const k of rest) {
    if (!took) {
      if (k.l <= entry * STOP) return out(cash + tokens * entry * STOP * (1 - FEE), "stopped");
      if (k.h >= entry * TP) {
        const half = tokens / 2;
        cash += half * entry * TP * (1 - FEE);
        tokens -= half;
        took = true;
        high = Math.max(entry * TP, k.h);
        continue;
      }
    } else {
      if (k.l <= high * (1 - TRAIL)) return out(cash + tokens * high * (1 - TRAIL) * (1 - FEE), "rode out");
      high = Math.max(high, k.h);
    }
  }
  return out(cash + tokens * candles.at(-1)!.c * (1 - FEE), took ? "took profit" : "holding");
}
