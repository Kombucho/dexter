import { drawdownFromHigh, emaSpread, higherLows, macdCross, rsi14, volumeZ, vwapDist } from "../../karma/quant/indicators";
import type { Candle as KCandle } from "../../karma/sources/ta";

/**
 * The pullback chart read shared by the Solana trader (GMGN candles) and the Robinhood paper watcher (GeckoTerminal
 * candles), so both chains are judged by the same rules. `cs` = 15m candles (5m for young coins), `m1` = 1m.
 */
const PULLBACK_LOOKBACK = 8; // candles: 2h on 15m, 40 min on 5m
const STOP_RANGE: [number, number] = [0.15, 0.25]; // Pedro, 30 Sep (MADE got -8%): "stop loss is too tight": never tighter than -15%
export function readChart(cs: KCandle[], m1: KCandle[], tf: "15m" | "5m") {
  if (cs.length < 21 || m1.length < 16) return null;
  const closes = cs.map((k) => k.c);
  const price = closes.at(-1)!;
  // Bollinger (20, 2) %B: 0 = lower band, 0.5 = midline (SMA20), 1 = upper band
  const w = closes.slice(-20);
  const mid = w.reduce((a, b) => a + b, 0) / w.length;
  const sd = Math.sqrt(w.reduce((a, b) => a + (b - mid) ** 2, 0) / w.length);
  const bb_pctb = sd > 0 ? (price - (mid - 2 * sd)) / (4 * sd) : 0.5;
  // The stop sits just under the pullback's low (Pedro: the trade is wrong when the pullback low breaks), bounded.
  const pullback_low = Math.min(...cs.slice(-PULLBACK_LOOKBACK).map((k) => k.l));
  const stop_pct = Math.min(STOP_RANGE[1], Math.max(STOP_RANGE[0], 1 - (pullback_low * 0.98) / price));
  const c1 = m1.map((k) => k.c);
  return {
    tf, candles: cs.length, bb_pctb, bb_mid_dist: mid > 0 ? price / mid - 1 : null, rsi14: rsi14(closes), drawdown_from_high: drawdownFromHigh(cs),
    pullback_low_dist: pullback_low / price - 1, stop_pct: +stop_pct.toFixed(3),
    m1: { rsi14: rsi14(c1), vwap_dist_30m: vwapDist(m1, 30), higher_lows: higherLows(m1, 3, 2), macd_cross: macdCross(c1), ema9_21_spread: emaSpread(c1, 9, 21) },
    volume_z: volumeZ(m1, 3, 30), ret_15m: c1.at(-1)! / c1.at(-16)! - 1, ret_60m: c1.length > 60 ? c1.at(-1)! / c1.at(-61)! - 1 : null,
  };
}
