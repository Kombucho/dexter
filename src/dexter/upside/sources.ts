/**
 * Price and flow reads for the upside path. pump.fun one-minute closes first
 * (they cover the curve, before a DEX pool exists). GeckoTerminal next. Helius
 * parsed swaps only when HELIUS_API_KEY is set and the other two missed.
 * A transport error is left unresolved. Nothing here throws.
 */

import { get as gecko } from "../feeds/gecko";
import type { FlowTrade, MinuteBar } from "./features";
import type { TradePrint } from "./label";
import { fetchHeliusSwaps, fetchPumpCandles, type PumpCandle } from "./pump";

export interface PathResult {
  ok: boolean;
  /** True when a source answered and the coin has no pool and no candles. A transport error is not a rug. */
  rugged: boolean;
  trades: TradePrint[];
  flow: FlowTrade[];
  /** Minute closes. Close is a last trade, not a wick. */
  bars: MinuteBar[];
  error: string | null;
  source: "pump" | "gecko" | "helius" | "none";
}

interface GeckoTrade {
  attributes?: Record<string, unknown>;
}

/** Pick the USD price that belongs to the token, using the previous minute's close as a hint. */
export function tradePriceUsd(attr: Record<string, unknown>, hint: number | null): number | null {
  const direct = [attr.price_in_usd, attr.priceUsd, attr.base_token_price_usd].map((v) => Number(v)).find((n) => n > 0 && Number.isFinite(n));
  if (direct) return direct;
  const prices = [Number(attr.price_from_in_usd), Number(attr.price_to_in_usd)].filter((n) => n > 0 && Number.isFinite(n));
  if (!prices.length) return null;
  if (hint === null || !(hint > 0)) return prices.length === 1 ? prices[0] : null;
  prices.sort((a, b) => Math.abs(Math.log(a / hint)) - Math.abs(Math.log(b / hint)));
  const best = prices[0];
  return best / hint < 3 && best / hint > 1 / 3 ? best : null;
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

async function topPool(mint: string): Promise<{ pool: string } | null | "down"> {
  const j = await gecko<{ data?: { attributes?: { address?: string } }[] }>(`/tokens/${mint}/pools?page=1`);
  if (!j) return "down";
  const pool = j.data?.[0]?.attributes?.address;
  return pool ? { pool } : null;
}

function fromPump(candles: PumpCandle[], from: number, to: number, closedBefore = false): MinuteBar[] {
  return candles
    .filter((c) => {
      const close = c.t + 60;
      return (closedBefore ? close <= to && close > from : close > from && close <= to) && c.c > 0 && c.o > 0;
    })
    .map((c) => ({ t: c.t, o: c.o, c: c.c, v: c.v }));
}

/** The minute close, stamped at the end of the minute. High and low are not used. */
function closesAsPrints(bars: MinuteBar[]): TradePrint[] {
  return bars.filter((b) => b.c > 0).map((b) => ({ t: b.t + 60, price: b.c, size: b.v > 0 ? b.v : undefined }));
}

function parseBars(list: number[][] | undefined): MinuteBar[] {
  return (list ?? [])
    .map(([t, o, , , c, v]) => ({ t, o, c, v }))
    .filter((b) => b.t > 0 && b.c > 0 && b.o > 0)
    .sort((a, b) => a.t - b.t);
}

/** Minute bars that closed at or before t0, for features. */
export async function fetchBarsBefore(mint: string, t0: number): Promise<{ ok: boolean; bars: MinuteBar[]; error: string | null }> {
  const pump = await fetchPumpCandles(mint);
  if (pump.ok) {
    const bars = fromPump(pump.candles, t0 - 3600 * 6, t0, true).slice(-80);
    if (bars.length) return { ok: true, bars, error: null };
  }
  const pool = await topPool(mint);
  if (pool === "down") return { ok: false, bars: [], error: pump.error ? `pump: ${pump.error}; gecko unreachable` : "gecko unreachable" };
  if (!pool) return { ok: true, bars: [], error: pump.ok ? null : pump.error };
  const j = await gecko<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(
    `/pools/${pool.pool}/ohlcv/minute?aggregate=1&limit=80&before_timestamp=${t0}&token=${mint}`,
  );
  if (!j) return { ok: false, bars: [], error: "gecko candles unreachable" };
  const bars = parseBars(j.data?.attributes?.ohlcv_list).filter((b) => b.t + 60 <= t0);
  return { ok: true, bars, error: null };
}

/** Trades and minute closes on (from, to]. A transport error is not a rug. */
export async function fetchPath(mint: string, from: number, to: number): Promise<PathResult> {
  const empty: PathResult = { ok: false, rugged: false, trades: [], flow: [], bars: [], error: null, source: "none" };
  const pump = await fetchPumpCandles(mint);
  if (pump.ok) {
    const bars = fromPump(pump.candles, from, to);
    if (bars.length) return { ok: true, rugged: false, trades: closesAsPrints(bars), flow: [], bars, error: null, source: "pump" };
  }
  const pool = await topPool(mint);
  if (pool === "down" && !pump.ok) return { ...empty, error: `pump: ${pump.error ?? "down"}; gecko unreachable` };
  if (pool === "down") return { ...empty, error: "gecko unreachable" };
  if (!pool) {
    const helius = await fetchHeliusSwaps(mint);
    const trades = helius.trades.filter((t) => t.t > from && t.t <= to);
    if (trades.length) return { ok: true, rugged: false, trades, flow: [], bars: [], error: null, source: "helius" };
    // Both public sources answered and neither had this coin. That is an empty hour, not a transport failure.
    if (pump.ok || helius.ok) return { ok: true, rugged: false, trades: [], flow: [], bars: [], error: null, source: "none" };
    return { ...empty, error: [pump.error, helius.error].filter(Boolean).join("; ") || "no path" };
  }
  const [candles, trades] = await Promise.all([
    gecko<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(`/pools/${pool.pool}/ohlcv/minute?aggregate=1&limit=80&before_timestamp=${to + 60}&token=${mint}`),
    gecko<{ data?: GeckoTrade[] }>(`/pools/${pool.pool}/trades`),
  ]);
  if (!candles && !trades) return { ...empty, error: "gecko path unreachable", source: "none" };
  const bars = parseBars(candles?.data?.attributes?.ohlcv_list).filter((b) => b.t > from && b.t <= to);
  const hintAt = (t: number) => {
    const prev = bars.filter((b) => b.t + 60 <= t).at(-1);
    return prev?.c ?? null;
  };
  const prints: TradePrint[] = [];
  const flow: FlowTrade[] = [];
  for (const row of trades?.data ?? []) {
    const a = row.attributes ?? {};
    const ts = Date.parse(String(a.block_timestamp ?? ""));
    if (!Number.isFinite(ts)) continue;
    const t = Math.floor(ts / 1000);
    if (t <= from || t > to) continue;
    const side = a.kind === "sell" ? "sell" : a.kind === "buy" ? "buy" : null;
    const sol = num(a.volume_in_usd);
    if (side) flow.push({ t, side, sol, wallet: String(a.tx_from_address ?? "") });
    const price = tradePriceUsd(a, hintAt(t));
    if (price) prints.push({ t, price, size: sol > 0 ? sol : undefined });
  }
  prints.sort((a, b) => a.t - b.t);
  return { ok: true, rugged: false, trades: prints, flow, bars, error: candles ? null : "candles missing", source: "gecko" };
}
