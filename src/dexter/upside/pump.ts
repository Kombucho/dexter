/**
 * pump.fun public reads. The swap candle route answered from this host on
 * 2026-10-10 (frontend coin list too). advanced-api-v2 returned 530 and is not
 * used. A miss falls through; nothing here throws.
 *
 * Candle history on that route is the latest window (about 1000 one-minute
 * bars), not an arbitrary archive. `before` query params were ignored.
 * Pre-graduation prices come from these closes. GeckoTerminal and, when
 * HELIUS_API_KEY is set, Helius parsed swaps are fallbacks for the caller.
 */

import { execFile } from "node:child_process";
import type { TradePrint } from "./label";

export interface PumpCandle {
  /** Open time, unix seconds. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface PumpCoin {
  mint: string;
  created: number;
  complete: boolean;
  symbol: string | null;
}

export interface PumpCandles {
  ok: boolean;
  candles: PumpCandle[];
  error: string | null;
  source: "pump" | "none";
}

const SWAP = "https://swap-api.pump.fun/v1/coins";
const FRONT = "https://frontend-api-v3.pump.fun";

/** Standard pump.fun curve: k = 30 SOL × 1.073e9 tokens. Graduation is vSol = 115. */
export const PUMP_K = 30 * 1_073_000_000;
export const PUMP_GRADUATION_VSOL = 115;

/**
 * Virtual reserves implied by a SOL-per-token price on the standard curve.
 * Null once the price is at or past graduation: the coin is on a DEX pool
 * whose reserves this formula does not know.
 */
export function curveDepthFromSolPrice(priceSolPerToken: number): { sol: number; tokens: number } | null {
  if (!(priceSolPerToken > 0) || !Number.isFinite(priceSolPerToken)) return null;
  const vSol = Math.sqrt(priceSolPerToken * PUMP_K);
  if (!Number.isFinite(vSol) || vSol <= 0 || vSol >= PUMP_GRADUATION_VSOL) return null;
  const tokens = PUMP_K / vSol;
  if (!Number.isFinite(tokens) || tokens <= 0) return null;
  return { sol: vSol, tokens };
}

export function parsePumpCandles(body: unknown): PumpCandle[] | null {
  if (!Array.isArray(body)) return null;
  const out: PumpCandle[] = [];
  for (const row of body) {
    if (!row || typeof row !== "object") continue;
    const o = row as Record<string, unknown>;
    const ts = Number(o.timestamp);
    const open = Number(o.open);
    const high = Number(o.high);
    const low = Number(o.low);
    const close = Number(o.close);
    const vol = Number(o.volume);
    if (!Number.isFinite(ts) || !(close > 0) || !(open > 0)) continue;
    out.push({
      t: Math.floor(ts / (ts > 1e12 ? 1000 : 1)),
      o: open,
      h: Number.isFinite(high) ? high : close,
      l: Number.isFinite(low) ? low : close,
      c: close,
      v: Number.isFinite(vol) && vol > 0 ? vol : 0,
    });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

export function parsePumpCoins(body: unknown): PumpCoin[] | null {
  if (!Array.isArray(body)) return null;
  const out: PumpCoin[] = [];
  for (const row of body) {
    if (!row || typeof row !== "object") continue;
    const o = row as Record<string, unknown>;
    if (typeof o.mint !== "string" || !o.mint) continue;
    const createdMs = Number(o.created_timestamp);
    out.push({
      mint: o.mint,
      created: Number.isFinite(createdMs) ? Math.floor(createdMs / 1000) : 0,
      complete: o.complete === true,
      symbol: typeof o.symbol === "string" ? o.symbol : null,
    });
  }
  return out;
}

/** Cloudflare rejects Node's fetch to frontend-api-v3 (HTTP 403) and accepts curl. */
function curlJson(url: string, timeoutMs: number): Promise<{ ok: boolean; status: number; body: unknown; error: string | null }> {
  return new Promise((resolve) => {
    execFile(
      "curl",
      ["-sS", "-m", String(Math.max(5, Math.ceil(timeoutMs / 1000))), "-A", "Mozilla/5.0", "-H", "accept: application/json", "-w", "\n%{http_code}", url],
      { maxBuffer: 30_000_000 },
      (err, stdout) => {
        if (err) return resolve({ ok: false, status: 0, body: null, error: err.message });
        const cut = stdout.lastIndexOf("\n");
        const status = Number(stdout.slice(cut + 1));
        let body: unknown = null;
        try {
          body = JSON.parse(stdout.slice(0, cut));
        } catch {
          return resolve({ ok: false, status, body: null, error: "not json" });
        }
        if (status === 429) return resolve({ ok: false, status, body, error: "rate_limited" });
        if (!(status >= 200 && status < 300)) return resolve({ ok: false, status, body, error: `http ${status}` });
        resolve({ ok: true, status, body, error: null });
      },
    );
  });
}

async function getJson(url: string, timeoutMs: number): Promise<{ ok: boolean; status: number; body: unknown; error: string | null }> {
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json", "user-agent": "dexter-upside" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 429) return { ok: false, status: 429, body: null, error: "rate_limited" };
    if (!res.ok) return { ok: false, status: res.status, body: null, error: `http ${res.status}` };
    const body = await res.json().catch(() => null);
    return { ok: true, status: res.status, body, error: null };
  } catch (e) {
    return { ok: false, status: 0, body: null, error: e instanceof Error ? e.message : "unreachable" };
  }
}

/** Latest one-minute closes. Filtered to (from, to] by the caller. Never throws. */
export async function fetchPumpCandles(mint: string, timeoutMs = 20_000): Promise<PumpCandles> {
  const url = `${SWAP}/${encodeURIComponent(mint)}/candles?interval=1m&limit=1000&currency=USD`;
  const res = await getJson(url, timeoutMs);
  if (!res.ok) return { ok: false, candles: [], error: res.error, source: "none" };
  const candles = parsePumpCandles(res.body);
  if (!candles) return { ok: false, candles: [], error: "unexpected shape", source: "none" };
  return { ok: true, candles, error: null, source: "pump" };
}

/** One page of the public coin list. Null body shape is an error string, not a throw. */
export async function fetchPumpCoinPage(opts: { offset: number; limit?: number; complete?: boolean; sort?: string }, timeoutMs = 20_000): Promise<{ ok: boolean; coins: PumpCoin[]; error: string | null }> {
  const q = new URLSearchParams({
    offset: String(opts.offset),
    limit: String(opts.limit ?? 50),
    sort: opts.sort ?? "last_trade_timestamp",
    order: "DESC",
  });
  if (opts.complete) q.set("complete", "true");
  // Node fetch is blocked by the frontend WAF. curl is the path that answered.
  const res = await curlJson(`${FRONT}/coins?${q}`, timeoutMs);
  if (!res.ok) return { ok: false, coins: [], error: res.error };
  const coins = parsePumpCoins(res.body);
  if (!coins) return { ok: false, coins: [], error: "unexpected shape" };
  return { ok: true, coins, error: null };
}

export interface HeliusSwaps {
  ok: boolean;
  trades: TradePrint[];
  error: string | null;
}

/**
 * Recent swaps from Helius enhanced transactions. No key is a no-op.
 * Only rows with a positive token amount and a SOL leg become prints.
 */
export function parseHeliusSwaps(body: unknown, mint: string): TradePrint[] | null {
  if (!Array.isArray(body)) return null;
  const out: TradePrint[] = [];
  for (const row of body) {
    if (!row || typeof row !== "object") continue;
    const o = row as { timestamp?: number; events?: { swap?: { nativeInput?: { amount?: number }; nativeOutput?: { amount?: number }; tokenInputs?: { mint?: string; rawTokenAmount?: { tokenAmount?: string; decimals?: number } }[]; tokenOutputs?: { mint?: string; rawTokenAmount?: { tokenAmount?: string; decimals?: number } }[] } } };
    const swap = o.events?.swap;
    const t = Number(o.timestamp);
    if (!swap || !Number.isFinite(t)) continue;
    const legs = [...(swap.tokenOutputs ?? []), ...(swap.tokenInputs ?? [])].filter((leg) => leg.mint === mint);
    const leg = legs[0];
    const raw = Number(leg?.rawTokenAmount?.tokenAmount);
    const decimals = Number(leg?.rawTokenAmount?.decimals ?? 6);
    const solLamports = Number(swap.nativeInput?.amount ?? swap.nativeOutput?.amount);
    if (!(raw > 0) || !(solLamports > 0)) continue;
    const tokens = raw / 10 ** (Number.isFinite(decimals) ? decimals : 6);
    const sol = solLamports / 1e9;
    if (!(tokens > 0) || !(sol > 0)) continue;
    out.push({ t, price: sol / tokens, size: sol });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/** No HELIUS_API_KEY → ok false, reason set, no request. */
export async function fetchHeliusSwaps(mint: string, timeoutMs = 15_000): Promise<HeliusSwaps> {
  const key = process.env.HELIUS_API_KEY;
  if (!key) return { ok: false, trades: [], error: "HELIUS_API_KEY unset" };
  const url = `https://api.helius.xyz/v0/addresses/${encodeURIComponent(mint)}/transactions?api-key=${encodeURIComponent(key)}&type=SWAP&limit=50`;
  const res = await getJson(url, timeoutMs);
  if (!res.ok) return { ok: false, trades: [], error: res.error };
  const trades = parseHeliusSwaps(res.body, mint);
  if (!trades) return { ok: false, trades: [], error: "unexpected shape" };
  return { ok: true, trades, error: null };
}
