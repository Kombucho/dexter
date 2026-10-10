/**
 * Delay sweep. Each delay is priced from the first trade at or after t0+delay.
 * The path after that fill is labeled inside the original 60-minute window.
 */

import { fillIsTakeable, quoteFill, priceableShare, FILL_DELAYS_S, type Depth } from "./fill";
import { labelTrades, takeReturn, UPSIDE_HORIZON_S, type TradePrint } from "./label";

export interface SweepRow {
  t0: number;
  trades: TradePrint[];
  depth: Depth | null;
  /** Policy wanted the coin, before the fill check. */
  selected: boolean;
  tradeSizeSol?: number;
  feeBps?: number;
  priorityFeeSol?: number;
}

export interface SweepPoint {
  delay_s: number;
  priceable_share: number;
  costed_share: number;
  per_candidate_mean: number;
  per_trade_mean: number | null;
  takes: number;
}

export function sweepDelays(rows: SweepRow[], delays: readonly number[] = FILL_DELAYS_S): SweepPoint[] {
  return delays.map((delayS) => {
    const quotes = rows.map((r) => quoteFill({ signalT: r.t0, delayS, trades: r.trades, depth: r.depth, tradeSizeSol: r.tradeSizeSol, feeBps: r.feeBps, priorityFeeSol: r.priorityFeeSol }));
    const pnls: number[] = [];
    const taken: number[] = [];
    rows.forEach((r, i) => {
      const q = quotes[i];
      if (!r.selected || !fillIsTakeable(q) || q.fill_t === null || q.fill_price === null || q.cost_frac === null) {
        pnls.push(0);
        return;
      }
      const label = labelTrades(r.trades, q.fill_t, q.fill_price, r.t0 + UPSIDE_HORIZON_S - q.fill_t);
      if (!label) {
        pnls.push(0);
        return;
      }
      const ret = takeReturn(label, q.cost_frac);
      pnls.push(ret);
      taken.push(ret);
    });
    return {
      delay_s: delayS,
      priceable_share: priceableShare(quotes),
      costed_share: quotes.length ? quotes.filter((q) => fillIsTakeable(q)).length / quotes.length : 0,
      per_candidate_mean: pnls.length ? pnls.reduce((s, x) => s + x, 0) / pnls.length : 0,
      per_trade_mean: taken.length ? taken.reduce((s, x) => s + x, 0) / taken.length : null,
      takes: taken.length,
    };
  });
}
