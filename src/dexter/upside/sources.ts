/**
 * Price and flow reads for the upside path. GeckoTerminal minute candles and trades
 * when they answer; a miss is reported and left unresolved rather than filled in.
 * pump.fun's API is not called (it geo-blocks this host).
 */

import { get as gecko } from "../feeds/gecko";
import type { FlowTrade, MinuteBar } from "./features";
import type { TradePrint } from "./label";

export interface PathResult {
  ok: boolean;
  /** True when the source answered and the coin has no pool. A transport error is not a rug. */
  rugged: boolean;
  trades: TradePrint[];
  flow: FlowTrade[];
  /** Minute closes at or before `to`, for the label fallback. Close is a last trade, not a wick. */
  bars: MinuteBar[];
  error: string | null;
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

function parseBars(list: number[][] | undefined): MinuteBar[] {
  return (list ?? [])
    .map(([t, o, , , c, v]) => ({ t, o, c, v }))
    .filter((b) => b.t > 0 && b.c > 0 && b.o > 0)
    .sort((a, b) => a.t - b.t);
}

/** Minute bars that closed at or before t0, for features. */
export async function fetchBarsBefore(mint: string, t0: number): Promise<{ ok: boolean; bars: MinuteBar[]; error: string | null }> {
  const pool = await topPool(mint);
  if (pool === "down") return { ok: false, bars: [], error: "gecko unreachable" };
  if (!pool) return { ok: true, bars: [], error: null };
  const j = await gecko<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(
    `/pools/${pool.pool}/ohlcv/minute?aggregate=1&limit=80&before_timestamp=${t0}&token=${mint}`,
  );
  if (!j) return { ok: false, bars: [], error: "gecko candles unreachable" };
  const bars = parseBars(j.data?.attributes?.ohlcv_list).filter((b) => b.t + 60 <= t0);
  return { ok: true, bars, error: null };
}

/** Trades and minute closes on (from, to]. `rugged` only when Gecko has no pool. */
export async function fetchPath(mint: string, from: number, to: number): Promise<PathResult> {
  const empty: PathResult = { ok: false, rugged: false, trades: [], flow: [], bars: [], error: null };
  const pool = await topPool(mint);
  if (pool === "down") return { ...empty, error: "gecko unreachable" };
  if (!pool) return { ok: true, rugged: true, trades: [], flow: [], bars: [], error: null };
  const [candles, trades] = await Promise.all([
    gecko<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(`/pools/${pool.pool}/ohlcv/minute?aggregate=1&limit=80&before_timestamp=${to + 60}&token=${mint}`),
    gecko<{ data?: GeckoTrade[] }>(`/pools/${pool.pool}/trades`),
  ]);
  if (!candles && !trades) return { ...empty, error: "gecko path unreachable" };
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
  return { ok: true, rugged: false, trades: prints, flow, bars, error: candles ? null : "candles missing" };
}
