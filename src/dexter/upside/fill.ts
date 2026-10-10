/**
 * HONEST FILL. The entry is the first trade at or after signal time plus a delay.
 * No trade inside the window means unpriceable — the price is not invented.
 * Costs are the pool fee, a priority fee, and constant-product slippage on the
 * reserves captured at the signal. Missing reserves leave the print priceable and
 * the cost unknown; a take requires both.
 *
 * Reimplemented from the fill idea in trenchnet. No source from that project is copied.
 */

import type { TradePrint } from "./label";

export const FILL_DELAYS_S = [0, 30, 60, 120] as const;
/** No trade in this many seconds after the delayed signal → unpriceable. */
export const FILL_WINDOW_S = 30;
/** pump.fun curve fee, 1%. Graduated pools should pass their own fee. */
export const DEFAULT_FEE_BPS = 100;
export const DEFAULT_PRIORITY_FEE_SOL = 0.001;
export const DEFAULT_TRADE_SOL = 0.5;

export interface Depth {
  sol: number;
  tokens: number;
}

export interface FillQuote {
  delay_s: number;
  priceable: boolean;
  fill_t: number | null;
  /** The trade print. Not adjusted for fees. */
  fill_price: number | null;
  fee_frac: number;
  priority_fee_frac: number | null;
  /** Price impact beyond the explicit fee. Null without reserves. */
  slippage_frac: number | null;
  /** Fee drag plus impact plus priority, as a fraction of notional. Null when reserves or size are missing. */
  cost_frac: number | null;
  effective_price: number | null;
}

export function constantProductCost(depth: Depth, sizeSol: number, feeBps: number): { slippage_frac: number; fee_frac: number; total_frac: number } | null {
  if (!(depth.sol > 0) || !(depth.tokens > 0) || !(sizeSol > 0) || !Number.isFinite(feeBps)) return null;
  const fee = feeBps / 10_000;
  const solIn = sizeSol * (1 - fee);
  if (!(solIn > 0)) return null;
  const k = depth.sol * depth.tokens;
  const tokensOut = depth.tokens - k / (depth.sol + solIn);
  if (!(tokensOut > 0) || !Number.isFinite(tokensOut)) return null;
  const spot = depth.sol / depth.tokens;
  const exec = sizeSol / tokensOut;
  const total = exec / spot - 1;
  if (!Number.isFinite(total)) return null;
  return { slippage_frac: total - fee, fee_frac: fee, total_frac: total };
}

export function quoteFill(opts: {
  signalT: number;
  delayS: number;
  trades: TradePrint[];
  windowS?: number;
  tradeSizeSol?: number;
  depth: Depth | null;
  feeBps?: number;
  priorityFeeSol?: number;
}): FillQuote {
  const windowS = opts.windowS ?? FILL_WINDOW_S;
  const feeBps = opts.feeBps ?? DEFAULT_FEE_BPS;
  const size = opts.tradeSizeSol ?? DEFAULT_TRADE_SOL;
  const prioritySol = opts.priorityFeeSol ?? DEFAULT_PRIORITY_FEE_SOL;
  const ready = opts.signalT + opts.delayS;
  const hit = opts.trades
    .map((tr, i) => ({ tr, i }))
    .filter(({ tr }) => tr.t >= ready && tr.t <= ready + windowS && tr.price > 0)
    .sort((a, b) => a.tr.t - b.tr.t || a.i - b.i)[0];
  const fee = feeBps / 10_000;
  if (!hit) {
    return { delay_s: opts.delayS, priceable: false, fill_t: null, fill_price: null, fee_frac: fee, priority_fee_frac: null, slippage_frac: null, cost_frac: null, effective_price: null };
  }
  const priority = size > 0 ? prioritySol / size : null;
  const impact = opts.depth ? constantProductCost(opts.depth, size, feeBps) : null;
  const cost = impact && priority !== null ? impact.total_frac + priority : null;
  return {
    delay_s: opts.delayS,
    priceable: true,
    fill_t: hit.tr.t,
    fill_price: hit.tr.price,
    fee_frac: fee,
    priority_fee_frac: priority,
    slippage_frac: impact ? impact.slippage_frac : null,
    cost_frac: cost,
    effective_price: cost !== null ? hit.tr.price * (1 + cost) : null,
  };
}

export function quoteSweep(
  opts: Omit<Parameters<typeof quoteFill>[0], "delayS"> & { delays?: readonly number[] },
): FillQuote[] {
  const delays = opts.delays ?? FILL_DELAYS_S;
  return delays.map((delayS) => quoteFill({ ...opts, delayS }));
}

export function priceableShare(quotes: { priceable: boolean }[]): number {
  if (!quotes.length) return 0;
  return quotes.filter((q) => q.priceable).length / quotes.length;
}

/** A take needs a print and a cost built from real reserves. */
export function fillIsTakeable(q: FillQuote): boolean {
  return q.priceable && q.cost_frac !== null && q.fill_price !== null && q.fill_price > 0;
}
