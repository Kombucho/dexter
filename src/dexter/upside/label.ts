/**
 * UPSIDE LABEL. Will the coin print +30% before -20% within 60 minutes of t0?
 *
 * The path is trade prices, or a 1-minute trade-weighted price built from those trades.
 * Wick highs are not a hit. If both barriers print inside the same minute, that minute
 * is a loss: the minute does not order which print a seller could have had.
 * One t0 per coin per trigger — `oneSignalPerTrigger` keeps the earliest.
 */

export const UPSIDE_UP = 0.3;
export const UPSIDE_DOWN = 0.2;
export const UPSIDE_HORIZON_S = 60 * 60;

export interface TradePrint {
  t: number;
  price: number;
  /** Quote size. Omitted prints count as weight 1 when building a minute VWAP. */
  size?: number;
}

export type PricedFrom = "trades" | "minute_vwap" | "minute_close" | "rugged" | "no_prints";

export interface UpsideLabel {
  /** 1 only when +30% prints before -20%. Same-minute both, a stop, a flat hour, and a rug are 0. */
  y: 0 | 1;
  outcome: "up" | "down" | "flat";
  time_to_hit_s: number | null;
  /** Max trade-price return in the hour (not a candle high). */
  mfe: number;
  /** Min trade-price return in the hour. */
  mae: number;
  /** Last in-window trade-weighted price divided by the entry print. 0 when nothing was sellable. */
  end_multiple: number;
  entry: number;
  priced_from: PricedFrom;
}

export function signalKey(mint: string, trigger: string): string {
  return `${mint}\0${trigger}`;
}

/** Earliest t0 for each (mint, trigger). Later signals on the same trigger are dropped. */
export function oneSignalPerTrigger<T extends { mint: string; trigger: string; t0: number }>(rows: T[]): T[] {
  const best = new Map<string, T>();
  for (const r of rows) {
    const k = signalKey(r.mint, r.trigger);
    const prev = best.get(k);
    if (!prev || r.t0 < prev.t0) best.set(k, r);
  }
  return [...best.values()];
}

interface MinuteBucket {
  /** Time of the first in-window print. Time-to-hit is measured from t0 to this. */
  t: number;
  price: number;
  both: boolean;
  prints: number[];
}

/** In-window prints only (t0, t0+horizon]. Grouped by minute. Pre-t0 and post-horizon prints are ignored. */
export function minutesFromTrades(trades: TradePrint[], t0: number, entry: number, horizonS = UPSIDE_HORIZON_S): MinuteBucket[] {
  const end = t0 + horizonS;
  const up = entry * (1 + UPSIDE_UP);
  const down = entry * (1 - UPSIDE_DOWN);
  const groups = new Map<number, TradePrint[]>();
  for (const tr of trades) {
    if (!(tr.t > t0 && tr.t <= end) || !(tr.price > 0)) continue;
    const minute = Math.floor(tr.t / 60) * 60;
    const g = groups.get(minute);
    if (g) g.push(tr);
    else groups.set(minute, [tr]);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, xs]) => {
      xs.sort((a, b) => a.t - b.t || a.price - b.price);
      const w = xs.reduce((s, x) => s + (x.size && x.size > 0 ? x.size : 1), 0);
      const vwap = xs.reduce((s, x) => s + x.price * (x.size && x.size > 0 ? x.size : 1), 0) / w;
      const both = xs.some((x) => x.price + 1e-12 >= up) && xs.some((x) => x.price <= down + 1e-12);
      return { t: xs[0].t, price: vwap, both, prints: xs.map((x) => x.price) };
    });
}

export function labelMinutes(minutes: MinuteBucket[], entry: number, t0: number, pricedFrom: PricedFrom): UpsideLabel {
  const upPx = entry * (1 + UPSIDE_UP);
  const downPx = entry * (1 - UPSIDE_DOWN);
  const prints = minutes.flatMap((m) => (m.prints.length ? m.prints : [m.price]));
  const mfe = prints.length ? Math.max(...prints.map((p) => p / entry - 1)) : 0;
  const mae = prints.length ? Math.min(...prints.map((p) => p / entry - 1)) : 0;
  const endMultiple = prints.length ? minutes[minutes.length - 1].price / entry : 1;
  let outcome: UpsideLabel["outcome"] = "flat";
  let timeToHit: number | null = null;
  for (const m of minutes) {
    const hitUp = m.both || m.prints.some((p) => p + 1e-12 >= upPx) || m.price + 1e-12 >= upPx;
    const hitDown = m.both || m.prints.some((p) => p <= downPx + 1e-12) || m.price <= downPx + 1e-12;
    if (m.both || (hitUp && hitDown)) {
      outcome = "down";
      timeToHit = m.t - t0;
      break;
    }
    if (hitUp) {
      outcome = "up";
      timeToHit = m.t - t0;
      break;
    }
    if (hitDown) {
      outcome = "down";
      timeToHit = m.t - t0;
      break;
    }
  }
  return { y: outcome === "up" ? 1 : 0, outcome, time_to_hit_s: timeToHit, mfe, mae, end_multiple: endMultiple, entry, priced_from: pricedFrom };
}

/** Label from raw trades. Null when nothing printed in the window — the caller decides rug vs retry. */
export function labelTrades(trades: TradePrint[], t0: number, entry: number, horizonS = UPSIDE_HORIZON_S): UpsideLabel | null {
  if (!(entry > 0)) return null;
  const minutes = minutesFromTrades(trades, t0, entry, horizonS);
  if (!minutes.length) return null;
  return labelMinutes(minutes, entry, t0, "trades");
}

/**
 * A 1-minute series that is already trade-weighted (one price per minute).
 * `both` marks a minute whose underlying trades printed both barriers; a close alone never does.
 */
export function labelMinuteSeries(
  points: { t: number; price: number; both?: boolean }[],
  t0: number,
  entry: number,
  pricedFrom: "minute_vwap" | "minute_close" = "minute_vwap",
  horizonS = UPSIDE_HORIZON_S,
): UpsideLabel | null {
  if (!(entry > 0)) return null;
  const end = t0 + horizonS;
  const minutes: MinuteBucket[] = points
    .filter((p) => p.t > t0 && p.t <= end && p.price > 0)
    .sort((a, b) => a.t - b.t)
    .map((p) => ({ t: p.t, price: p.price, both: !!p.both, prints: [p.price] }));
  if (!minutes.length) return null;
  return labelMinutes(minutes, entry, t0, pricedFrom);
}

/** Hour elapsed, nothing sellable. A rug and a silent hour are both losses, and both stay in the set. */
export function labelUnsellable(entry: number | null, why: "rugged" | "no_prints"): UpsideLabel {
  const e = entry && entry > 0 ? entry : 1;
  return { y: 0, outcome: "down", time_to_hit_s: null, mfe: 0, mae: -1, end_multiple: 0, entry: e, priced_from: why };
}

/** Gross exit multiple of a labeled path. A barrier exit leaves at the barrier, not at the hour-end print. */
export function exitMultiple(label: UpsideLabel): number {
  if (label.priced_from === "rugged" || label.priced_from === "no_prints") return 0;
  if (label.outcome === "up") return 1 + UPSIDE_UP;
  if (label.outcome === "down") return 1 - UPSIDE_DOWN;
  return label.end_multiple;
}

/** Net return after entry costs. Costs sit in the denominator: you paid fill × (1 + cost). */
export function takeReturn(label: UpsideLabel, costFrac: number): number {
  const cost = Number.isFinite(costFrac) && costFrac > -0.99 ? costFrac : 0;
  return exitMultiple(label) / (1 + cost) - 1;
}
