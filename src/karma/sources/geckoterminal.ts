import { AsyncLocalStorage } from "node:async_hooks";
import type { KV } from "../cache";
import { HttpError, QuotaError, RateLimiter, fetchJson } from "../http";
import type { Candle } from "../types";

/**
 * GeckoTerminal, two ways in. With COINGECKO_API_KEY (CoinGecko paid plan, Basic: 300 req/min, 100k/month)
 * every call goes to the Pro API's onchain mirror of GeckoTerminal: same paths, same JSON. Without it, or
 * once the key is rejected or the month's credits run low, calls fall back to the keyless public API
 * (~30 req/min per IP, throttled hard in practice). Every GeckoTerminal call in the app goes through
 * gtJson / gtFetch so that switch lives in one place.
 */
// Read at call time, not import time: scripts load .env.local after their imports have run.
const apiKey = () => process.env.COINGECKO_API_KEY?.trim() || null;
const PRO = "https://pro-api.coingecko.com/api/v3";
const FREE = "https://api.geckoterminal.com/api/v2";
const proLimiter = new RateLimiter(60_000 / 250); // under the plan's 300/min, shared with the rest of the process
const freeLimiter = new RateLimiter(60_000 / 28);
/** Leave the paid API once less than this share of the month's credits is left: never run into overage. */
const CREDIT_FLOOR = 0.01;

/**
 * The paid credits are for paying users (Pedro, 20 Oct 2026: the month's 100k went to free visitors and background
 * jobs). A request runs inside withPaidGecko only when the person pays for it (credits, a $KARMA holder, an API key,
 * the owner); everything else, every script and cron included, takes the keyless API.
 */
const paidScope = new AsyncLocalStorage<boolean>();
export const withPaidGecko = <T,>(fn: () => Promise<T>): Promise<T> => paidScope.run(true, fn);
const paidRequest = () => paidScope.getStore() === true || process.env.GECKO_PAID_EVERYWHERE === "1";
const CHECK_EVERY_MS = 10 * 60_000;

let proOff = false;
let checkedAt = 0;
// CoinGecko sends sporadic 401s on endpoints that answer 200 a moment later (28 Oct 2026: 21 in one run),
// so a refusal pauses the paid API for a minute rather than for the rest of the process.
const REFUSED_PAUSE_MS = 60_000;
let pausedUntil = 0;

async function proUsable(): Promise<boolean> {
  if (proOff || Date.now() < pausedUntil || !apiKey() || !paidRequest()) return false;
  if (Date.now() - checkedAt > CHECK_EVERY_MS) {
    checkedAt = Date.now();
    try {
      const k = (await fetch(`${PRO}/key`, { headers: { "x-cg-pro-api-key": apiKey()! }, signal: AbortSignal.timeout(5000) }).then((r) => r.json())) as {
        monthly_call_credit?: number;
        current_remaining_monthly_calls?: number;
        status?: { error_code?: number; error_message?: string };
      };
      // The month's credits gone (error 10006, overage off): keyless until the next check.
      if (k.status?.error_code) {
        console.warn(`[geckoterminal] CoinGecko key unusable (${k.status.error_code}): keyless API for ${CHECK_EVERY_MS / 60_000} min`);
        pausedUntil = Date.now() + CHECK_EVERY_MS;
        return false;
      }
      // Dexter's copy only (28 Oct): GECKO_OVERAGE_OK=1 keeps the paid API past the floor, Pedro turned the overage on for
      // full-data sweeps; Karma production keeps the floor
      if (process.env.GECKO_OVERAGE_OK !== "1" && k.monthly_call_credit && (k.current_remaining_monthly_calls ?? 0) < k.monthly_call_credit * CREDIT_FLOOR) {
        console.warn("[geckoterminal] CoinGecko credits nearly spent: back on the keyless API");
        proOff = true;
      }
    } catch {
      // can't read usage right now: keep going, the next check retries
    }
  }
  return !proOff;
}

/** The paid API turned the call away for the key's sake (bad key, plan, a spent month: 10006 comes as 429), not the
 *  call's: the keyless API takes it. A spent month was a hard error until 30 Oct 2026, so every paid read failed in ~2 s
 *  and calls the keyless tier prices came out "no price data". */
const REFUSED = new Set([401, 402, 403, 429]);
const proRefused = (e: unknown) => e instanceof QuotaError || (e instanceof HttpError && REFUSED.has(e.status));

/** JSON from a GeckoTerminal path (e.g. "/networks/solana/pools/<pool>/ohlcv/minute?…"), keyed when possible. */
export async function gtJson<T>(path: string, opts: { retries?: number; timeoutMs?: number } = {}): Promise<T> {
  if (await proUsable()) {
    try {
      return await fetchJson<T>(`${PRO}/onchain${path}`, { headers: { "x-cg-pro-api-key": apiKey()! } }, { limiter: proLimiter, ...opts });
    } catch (e) {
      if (!proRefused(e)) throw e;
      console.warn(`[geckoterminal] CoinGecko key refused (${(e as Error).message.slice(0, 400)}): keyless API for ${REFUSED_PAUSE_MS / 1000}s`);
      pausedUntil = Date.now() + REFUSED_PAUSE_MS;
    }
  }
  return fetchJson<T>(`${FREE}${path}`, {}, { limiter: freeLimiter, ...opts });
}

/** Raw Response for callers that read status themselves; same routing and fallback as gtJson. */
export async function gtFetch(path: string, init: { timeoutMs?: number } = {}): Promise<Response> {
  const signal = () => AbortSignal.timeout(init.timeoutMs ?? 8000);
  if (await proUsable()) {
    await proLimiter.take();
    const res = await fetch(`${PRO}/onchain${path}`, { headers: { accept: "application/json", "x-cg-pro-api-key": apiKey()! }, signal: signal() });
    if (!REFUSED.has(res.status)) return res;
    pausedUntil = Date.now() + REFUSED_PAUSE_MS;
  }
  return fetch(`${FREE}${path}`, { headers: { accept: "application/json" }, signal: signal() });
}

/** True when calls are going to the paid API (for logs and pacing decisions). */
export const gtKeyed = () => !proOff && Date.now() >= pausedUntil && !!apiKey();

const BASE = "/networks/solana";
const PAGE = 1000;

export interface Timeframe {
  timeframe: "minute" | "hour" | "day";
  aggregate: number;
  seconds: number;
}

export const MINUTE_1: Timeframe = { timeframe: "minute", aggregate: 1, seconds: 60 };
export const MINUTE_15: Timeframe = { timeframe: "minute", aggregate: 15, seconds: 900 };

type Row = [number, number, number, number, number, number];

/**
 * Candles for `mint` priced in SOL (`currency=token` on a SOL-quoted pool) covering [from, to]. `currency=token`
 * prices in the pool's own quote, so a PUMP-quoted pool's candles are in PUMP: pass "usd" to compare across pools.
 * Pages backwards from `to`. Pages that end more than an hour ago are cached forever.
 */
export async function getCandles(
  pool: string,
  mint: string,
  tf: Timeframe,
  from: number,
  to: number,
  cache: KV,
  maxPages = 4,
  currency: "token" | "usd" = "token",
  /** Retries per page on a 429 or 5xx. A live read with another source behind it passes 1 and moves on. */
  retries?: number,
): Promise<Candle[]> {
  const now = Math.floor(Date.now() / 1000);
  const rows = new Map<number, Row>();
  let before = Math.ceil(to / tf.seconds) * tf.seconds;

  for (let page = 0; page < maxPages; page++) {
    const key = `ohlcv:${pool}:${mint}:${tf.timeframe}${tf.aggregate}:${before}${currency === "usd" ? ":usd" : ""}`;
    let list = await cache.get<Row[]>(key);
    if (!list) {
      list = await fetchOhlcv(pool, mint, tf, before, currency, retries);
      await cache.set(key, list, before < now - 3600 ? undefined : 600);
    }
    for (const r of list) rows.set(r[0], r);
    if (list.length < PAGE) break;
    const oldest = Math.min(...list.map((r) => r[0]));
    if (oldest <= from) break;
    before = oldest;
  }

  return [...rows.values()]
    .map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v, res: tf.seconds, pool }))
    .filter((c) => c.t + c.res > from && c.t < to)
    .sort((a, b) => a.t - b.t);
}

async function fetchOhlcv(pool: string, mint: string, tf: Timeframe, before: number, currency: "token" | "usd" = "token", retries?: number): Promise<Row[]> {
  const url =
    `${BASE}/pools/${pool}/ohlcv/${tf.timeframe}?aggregate=${tf.aggregate}` +
    `&before_timestamp=${before}&limit=${PAGE}&currency=${currency}&token=${mint}`;
  try {
    const json = await gtJson<{ data?: { attributes?: { ohlcv_list?: Row[] } } }>(url, retries === undefined ? {} : { retries });
    return json.data?.attributes?.ohlcv_list ?? [];
  } catch (err) {
    // 401: beyond the public 180-day window. 404: pool not indexed. Both mean "no data", not a crash.
    if (err instanceof HttpError && [400, 401, 404].includes(err.status)) return [];
    throw err;
  }
}

export interface GtPool { address: string; dex: string; reserve_usd: number; quote: string }

/**
 * Every pool GeckoTerminal has for a mint, deepest first, whatever it's paired against (SOL, USDC, PUMP, or another
 * coin on pump.fun's paired-asset curves, whose curve isn't the SOL curve's address). One call, cached 10 minutes.
 */
export async function gtTokenPools(mint: string, cache: KV): Promise<GtPool[]> {
  const key = `gt_pools:${mint}`;
  const hit = await cache.get<GtPool[]>(key);
  if (hit) return hit;
  type P = { attributes?: { address?: string; reserve_in_usd?: string }; relationships?: { dex?: { data?: { id?: string } }; quote_token?: { data?: { id?: string } } } };
  const j = await gtJson<{ data?: P[] }>(`/networks/solana/tokens/${mint}/pools?page=1`, { retries: 1, timeoutMs: 10_000 }).catch(() => null);
  if (!j) return [];
  const pools = (j.data ?? [])
    .map((p) => ({
      address: p.attributes?.address ?? "",
      dex: p.relationships?.dex?.data?.id ?? "",
      reserve_usd: Number(p.attributes?.reserve_in_usd) || 0,
      quote: (p.relationships?.quote_token?.data?.id ?? "").replace(/^solana_/, ""),
    }))
    .filter((p) => p.address)
    .sort((a, b) => b.reserve_usd - a.reserve_usd);
  await cache.set(key, pools, 600);
  return pools;
}
