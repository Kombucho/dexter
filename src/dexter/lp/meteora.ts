import { getBase58Decoder } from "@solana/kit";
import { cache, rpc } from "../rpc";

/**
 * Meteora DLMM, read side. Data API: https://dlmm.datapi.meteora.ag (free, 30 req/s; spec at /api-docs/openapi.json).
 * The old dlmm-api.meteora.ag/pair/* routes are gone (404, 28 Sep 2026).
 *
 *   pools()          every DLMM pool with volume / fees / fee÷TVL over 5m..24h windows, bin step, base fee, launchpad
 *   ohlcv()          per-pool candles (5m..24h)
 *   positionsPnl()   one wallet's positions in one pool: open/close time, price range, deposits, fees, PnL in SOL.
 *                    This is the LP ground truth Dexter calibrates on.
 *   lpOwners()       who holds positions in a pool right now (on-chain: position accounts of the lb_clmm program,
 *                    lb_pair at byte 8, owner at bytes 40..72)
 */
export const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const API = "https://dlmm.datapi.meteora.ag";
export const WSOL = "So11111111111111111111111111111111111111112";

let last = 0;
const PACE_MS = 60; // ~16 req/s, half the published limit
async function get<T>(p: string, ttl = 0): Promise<T> {
  const key = `meteora:${p}`;
  if (ttl) {
    const hit = await cache.get<T>(key);
    if (hit !== undefined) return hit;
  }
  for (let a = 0; a < 5; a++) {
    const wait = last + PACE_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    const r = await fetch(API + p, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (r?.status === 429 || (r && r.status >= 500)) {
      await new Promise((res) => setTimeout(res, 2_000 * (a + 1)));
      continue;
    }
    if (!r?.ok) throw new Error(`meteora ${r?.status ?? "network"} ${p.slice(0, 80)}`);
    const j = (await r.json()) as T;
    if (ttl) await cache.set(key, j, ttl);
    return j;
  }
  throw new Error(`meteora retries exhausted ${p.slice(0, 80)}`);
}

type Win = { "5m"?: number; "30m": number; "1h": number; "2h": number; "4h": number; "12h": number; "24h": number };
export interface Pool {
  address: string;
  name: string;
  token_x: { address: string; symbol: string; market_cap?: number; holders?: number; price?: number };
  token_y: { address: string; symbol: string };
  created_at: number;
  pool_config: { bin_step: number; base_fee_pct: number; max_fee_pct: number; collect_fee_mode: number };
  dynamic_fee_pct: number;
  tvl: number;
  current_price: number;
  volume: Win;
  fees: Win;
  fee_tvl_ratio: Win; // PERCENT (0.32 = 0.32%), unlike fees/tvl
  is_blacklisted: boolean;
  launchpad: string;
}

export async function pools(opts: { sortBy?: string; filterBy?: string; pageSize?: number; page?: number } = {}) {
  const q = new URLSearchParams({ page: String(opts.page ?? 1), page_size: String(opts.pageSize ?? 100), sort_by: opts.sortBy ?? "volume_24h:desc" });
  if (opts.filterBy) q.set("filter_by", opts.filterBy);
  return get<{ total: number; data: Pool[] }>(`/pools?${q}`);
}

export const pool = (address: string) => get<Pool>(`/pools/${address}`);

export interface Candle { timestamp: number; open: number; high: number; low: number; close: number; volume: number }
/** 5m candles are refused for long ranges ("time range too large"), so they're fetched in 6h chunks. */
export async function ohlcv(address: string, timeframe: "5m" | "30m" | "1h" | "4h", from: number, to?: number): Promise<Candle[]> {
  const end = to ?? Math.floor(Date.now() / 1000);
  if (timeframe === "5m" && end - from > 6 * 3600) {
    const out: Candle[] = [];
    for (let a = from; a < end; a += 6 * 3600) out.push(...(await ohlcvOnce(address, "5m", a, Math.min(end, a + 6 * 3600 - 1))));
    const seen = new Set<number>();
    return out.filter((c) => !seen.has(c.timestamp) && (seen.add(c.timestamp), true));
  }
  return ohlcvOnce(address, timeframe, from, to);
}
async function ohlcvOnce(address: string, timeframe: "5m" | "30m" | "1h" | "4h", from: number, to?: number) {
  // end_time must be explicit: without it the API returns a truncated window (10 of 26 hourly candles).
  const q = new URLSearchParams({ timeframe, start_time: String(from), end_time: String(to ?? Math.floor(Date.now() / 1000)) });
  return (await get<{ data: Candle[] }>(`/pools/${address}/ohlcv?${q}`, to && to < Date.now() / 1000 - 3600 ? 86_400 : 0)).data ?? [];
}

export interface PositionPnl {
  positionAddress: string;
  createdAt: number;
  closedAt: number | null;
  isClosed: boolean;
  lowerBinId: number;
  upperBinId: number;
  minPrice: string | number;
  maxPrice: string | number;
  poolActiveBinId: number;
  pnlSol: string | number;
  pnlSolPctChange: string | number;
  pnlUsd: string | number;
  allTimeDeposits: unknown;
  allTimeWithdrawals: unknown;
  allTimeFees: unknown;
  feePerTvl24h: string | number;
}
/** `fresh`: bypass the cache (the harvest refresh needs today's positions, and must not fill the disk with them). */
export async function positionsPnl(poolAddress: string, user: string, status: "closed" | "open" = "closed", fresh = false) {
  const out: PositionPnl[] = [];
  for (let page = 1; page <= 20; page++) {
    const j = await get<{ positions: PositionPnl[]; hasNext: boolean }>(`/positions/${poolAddress}/pnl?user=${user}&status=${status}&page=${page}&page_size=100`, status === "closed" && !fresh ? 7 * 86400 : 0);
    out.push(...(j.positions ?? []));
    if (!j.hasNext) break;
  }
  return out;
}

export interface PortfolioPool { poolAddress: string; tokenX: string; tokenXMint: string; tokenYMint: string; binStep: string; baseFee: string; pnlSol: string; totalDepositSol: string; totalFeeSol: string; lastClosedAt: number }
export async function portfolio(user: string, daysBack = 30, fresh = false) {
  const out: PortfolioPool[] = [];
  for (let page = 1; page <= 20; page++) {
    const j = await get<{ pools: PortfolioPool[]; hasNext: boolean }>(`/portfolio?user=${user}&days_back=${daysBack}&page=${page}&page_size=100`, fresh ? 0 : 86400);
    out.push(...(j.pools ?? []));
    if (!j.hasNext) break;
  }
  return out;
}

const b58 = getBase58Decoder();
/** Wallets holding an open position in `poolAddress` right now (count of positions each). */
export async function lpOwners(poolAddress: string): Promise<Map<string, number>> {
  const r = await rpc.call<{ account: { data: [string, string] } }[]>("getProgramAccounts", [
    DLMM_PROGRAM,
    { encoding: "base64", dataSlice: { offset: 0, length: 72 }, filters: [{ memcmp: { offset: 8, bytes: poolAddress } }] },
  ]);
  const owners = new Map<string, number>();
  for (const a of r) {
    const b = Buffer.from(a.account.data[0], "base64");
    if (b.length < 72) continue;
    const o = b58.decode(b.subarray(40, 72));
    owners.set(o, (owners.get(o) ?? 0) + 1);
  }
  return owners;
}
