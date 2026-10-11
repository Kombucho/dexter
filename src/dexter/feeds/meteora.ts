import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Meteora DLMM Data API, read only. https://dlmm.datapi.meteora.ag (free, about 30 req/s, no key).
 * File cache under data/quant/cache/meteora (gitignored with the rest of data/quant).
 * No RPC, no signing, no wallet keys. Errors redact wallet addresses before they are thrown.
 *
 *   pools()                 paginated pool list
 *   pool()                  one pool
 *   ohlcv()                 candles, chunked inside the API's range limit
 *   volumeHistory()         pool volume and fees (no TVL), chunked the same way
 *   portfolio()             one wallet's pools over days_back (max 365)
 *   portfolioTotal()        that wallet's portfolio totals
 *   positionsPnl()          one wallet's positions in one pool
 *   positionHistorical()    events for one position (amounts are totals, not per-bin)
 *   totalClaims()           lifetime claimed fees for a wallet in a pool (not a window)
 */
const API = "https://dlmm.datapi.meteora.ag";
const CACHE_DIR = path.join(process.cwd(), "data", "quant", "cache", "meteora");
const PACE_MS = 80;
export const WSOL = "So11111111111111111111111111111111111111112";

export const meteoraStats = { network: 0, cache: 0, retries: 0 };

/** Drop wallet addresses from a path before it reaches a log or an error. Pool addresses stay. */
export function redactUrl(p: string): string {
  return p.replace(/([?&]user=)[^&]*/gi, "$1…").replace(/\/wallets\/[^/?]+/g, "/wallets/…");
}

let nextAt = 0;
async function pace(): Promise<void> {
  const wait = nextAt - Date.now();
  nextAt = Math.max(nextAt, Date.now()) + PACE_MS;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

function cacheFile(p: string): string {
  const h = createHash("sha256").update(p).digest("hex");
  return path.join(CACHE_DIR, h.slice(0, 2), `${h}.json`);
}

function readCache<T>(p: string, ttlSec: number): T | undefined {
  if (ttlSec <= 0) return undefined;
  const f = cacheFile(p);
  if (!existsSync(f)) return undefined;
  try {
    const j = JSON.parse(readFileSync(f, "utf8")) as { savedAt: number; body: T };
    if (Date.now() - j.savedAt > ttlSec * 1000) return undefined;
    return j.body;
  } catch {
    return undefined;
  }
}

function writeCache(p: string, body: unknown): void {
  const f = cacheFile(p);
  mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), body }));
  renameSync(tmp, f);
}

async function get<T>(pathname: string, ttlSec: number): Promise<T> {
  const hit = readCache<T>(pathname, ttlSec);
  if (hit !== undefined) {
    meteoraStats.cache++;
    return hit;
  }
  let last = "network";
  for (let a = 0; a < 5; a++) {
    await pace();
    const r = await fetch(API + pathname, {
      headers: { accept: "application/json", "user-agent": "dexter-lpbackfill" },
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    meteoraStats.network++;
    if (r?.ok) {
      const j = (await r.json()) as T;
      if (ttlSec > 0) writeCache(pathname, j);
      return j;
    }
    last = r ? String(r.status) : "network";
    if (r && r.status < 500 && r.status !== 429) break;
    meteoraStats.retries++;
    await new Promise((res) => setTimeout(res, 1_000 * 2 ** a));
  }
  throw new Error(`meteora ${last} ${redactUrl(pathname).slice(0, 140)}`);
}

type Win = { "30m"?: number; "1h"?: number; "2h"?: number; "4h"?: number; "12h"?: number; "24h"?: number };
export interface DlmmPool {
  address: string;
  name: string;
  token_x: { address: string; symbol: string; price?: number; market_cap?: number; total_supply?: number };
  token_y: { address: string; symbol: string };
  created_at: number;
  pool_config?: { bin_step?: number; base_fee_pct?: number };
  tvl?: number;
  current_price?: number;
  volume?: Win;
  fees?: Win;
  fee_tvl_ratio?: Win;
  is_blacklisted?: boolean;
}

export async function pools(opts: { sortBy?: string; filterBy?: string; pageSize?: number; page?: number; ttlSec?: number } = {}) {
  const q = new URLSearchParams({
    page: String(opts.page ?? 1),
    page_size: String(opts.pageSize ?? 100),
    sort_by: opts.sortBy ?? "pool_created_at:desc",
  });
  if (opts.filterBy) q.set("filter_by", opts.filterBy);
  return get<{ total: number; data: DlmmPool[] }>(`/pools?${q}`, opts.ttlSec ?? 6 * 3600);
}

export const pool = (address: string, ttlSec = 6 * 3600) => get<DlmmPool>(`/pools/${address}`, ttlSec);

export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** 1h candles are refused past about four days ("time range too large"), so long spans are fetched in 48h chunks. */
const CHUNK_SEC: Record<string, number> = { "5m": 6 * 3600 - 60, "1h": 48 * 3600, "24h": 60 * 86400 };

async function ranged<T extends { timestamp: number }>(
  pathname: (from: number, to: number) => string,
  timeframe: keyof typeof CHUNK_SEC,
  from: number,
  to: number,
  ttlSec: number,
): Promise<T[]> {
  const step = CHUNK_SEC[timeframe];
  const out: T[] = [];
  const end = Math.floor(to);
  for (let a = Math.floor(from); a < end; a += step) {
    const b = Math.min(end, a + step);
    const j = await get<{ data?: T[] }>(pathname(a, b), ttlSec);
    out.push(...(j.data ?? []));
  }
  const seen = new Set<number>();
  return out.filter((c) => (seen.has(c.timestamp) ? false : (seen.add(c.timestamp), true))).sort((x, y) => x.timestamp - y.timestamp);
}

export async function ohlcv(address: string, timeframe: "5m" | "1h", from: number, to: number): Promise<Candle[]> {
  const ttl = to < Date.now() / 1000 - 3600 ? 30 * 86400 : 0;
  return ranged<Candle>(
    (a, b) => `/pools/${address}/ohlcv?${new URLSearchParams({ timeframe, start_time: String(a), end_time: String(b) })}`,
    timeframe,
    from,
    to,
    ttl,
  );
}

export interface VolumeBar {
  timestamp: number;
  volume: number;
  fees: number;
  protocol_fees?: number;
}

/** Pool fees and volume. There is no TVL in this payload. 1h spans longer than about four days are refused, so those are chunked. */
export async function volumeHistory(address: string, timeframe: "1h" | "24h", from: number, to: number): Promise<VolumeBar[]> {
  const ttl = to < Date.now() / 1000 - 3600 ? 30 * 86400 : 0;
  return ranged<VolumeBar>(
    (a, b) => `/pools/${address}/volume/history?${new URLSearchParams({ timeframe, start_time: String(a), end_time: String(b) })}`,
    timeframe,
    from,
    to,
    ttl,
  );
}

export interface AmountLeg {
  amount?: string;
  usd?: string;
  amountSol?: string;
}
export interface AmountBook {
  tokenX?: AmountLeg;
  tokenY?: AmountLeg;
  total?: { usd?: string; sol?: string };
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
  poolActivePrice?: string | number;
  pnlSol: string | number;
  pnlSolPctChange?: string | number;
  pnlUsd?: string | number;
  allTimeDeposits?: AmountBook;
  allTimeWithdrawals?: AmountBook;
  allTimeFees?: AmountBook;
  feePerTvl24h?: string | number;
}

export async function positionsPnl(
  poolAddress: string,
  user: string,
  opts: { status?: "open" | "closed" | "all"; page?: number; pageSize?: number; ttlSec?: number } = {},
) {
  const status = opts.status ?? "closed";
  const q = new URLSearchParams({
    user,
    status,
    page: String(opts.page ?? 1),
    page_size: String(opts.pageSize ?? 100),
  });
  const ttl = opts.ttlSec ?? (status === "closed" ? 7 * 86400 : 0);
  return get<{ positions?: PositionPnl[]; hasNext?: boolean; totalCount?: number; solPrice?: number }>(
    `/positions/${poolAddress}/pnl?${q}`,
    ttl,
  );
}

export interface PositionEvent {
  signature?: string;
  eventType?: string;
  blockTime?: number;
  amountX?: string;
  amountY?: string;
  amountXUsd?: string;
  amountYUsd?: string;
}
/** Events carry totals per transaction, not liquidity per bin, so a Spot / Bid-Ask / Curve shape is not in here. */
export async function positionHistorical(positionAddress: string, opts: { page?: number; pageSize?: number } = {}) {
  const q = new URLSearchParams({ page: String(opts.page ?? 1), page_size: String(opts.pageSize ?? 100) });
  return get<{ events?: PositionEvent[] }>(`/positions/${positionAddress}/historical?${q}`, 7 * 86400);
}

export interface PortfolioPool {
  poolAddress: string;
  tokenX?: string;
  tokenXMint?: string;
  tokenY?: string;
  tokenYMint?: string;
  binStep?: string;
  baseFee?: string;
  pnlSol?: string;
  totalDepositSol?: string;
  totalDepositTokenXSol?: string;
  totalDepositTokenYSol?: string;
  totalFeeSol?: string;
  lastClosedAt?: number;
}

export async function portfolio(user: string, opts: { daysBack?: number; page?: number; pageSize?: number } = {}) {
  const days = Math.min(365, Math.max(1, opts.daysBack ?? 365));
  const q = new URLSearchParams({
    user,
    days_back: String(days),
    page: String(opts.page ?? 1),
    page_size: String(opts.pageSize ?? 100),
  });
  return get<{ pools?: PortfolioPool[]; hasNext?: boolean; totalCount?: number; totalPositions?: number }>(`/portfolio?${q}`, 12 * 3600);
}

export async function portfolioTotal(user: string) {
  const q = new URLSearchParams({ user });
  return get<Record<string, unknown>>(`/portfolio/total?${q}`, 3600);
}

/** Lifetime claimed fees. This is not a numerator for a hold-window capture multiple. */
export async function totalClaims(wallet: string, poolAddress: string) {
  return get<Record<string, unknown>>(`/wallets/${wallet}/pools/${poolAddress}/total_claims`, 12 * 3600);
}
