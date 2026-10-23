import { address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import type { KV } from "../cache";
import { PUMP_FUN_PROGRAM } from "../constants";
import { pumpFrontFetch } from "./pump-http";

/** The pump.fun bonding curve account for a mint (PDA of ["bonding-curve", mint]). GeckoTerminal uses it as the pool id. */
export async function pumpFunCurveAddress(mint: string): Promise<string> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(PUMP_FUN_PROGRAM),
    seeds: [new TextEncoder().encode("bonding-curve"), getAddressEncoder().encode(address(mint))],
  });
  return pda;
}

export const PUMP_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
  Origin: "https://pump.fun",
  Referer: "https://pump.fun/",
};

/** The coin's core facts straight from pump.fun. `created_ms` lets us age a coin the instant it
 *  launches, before any DEX indexes a pool — the unlock for scanning sub-5-minute mints. */
export interface PumpCoin {
  creator: string | null;
  /** Launch time in unix ms (pump's `created_timestamp`). Null if absent. */
  created_ms: number | null;
  /** True once the bonding curve has graduated to a real AMM pool. */
  complete: boolean;
  market_cap_usd: number | null;
  /** pump.fun's own word on the real market: the curve before graduation, the PumpSwap pool after. */
  pool_address?: string | null;
  quote_mint?: string | null;
  liquidity_usd?: number | null;
  ath_market_cap_usd?: number | null;
  /** Whole tokens; pump prices market cap off this (1B at launch). */
  supply?: number | null;
}

/** A pump.fun mint's core facts. Immutable-ish, short-cached (mcap/complete drift). Null off pump.fun or on error. */
export async function pumpFunCoin(mint: string, cache: KV): Promise<PumpCoin | null> {
  // Any Solana mint, not only the "…pump" vanity ones: pump.fun also launches plain mints ($b, Cr8kuN…, 21 Oct: a
  // TTWO-quoted PumpSwap pool, so the SOL-only DEX read saw no pool and the scan refused a live coin).
  if (mint.startsWith("0x")) return null;
  const key = `pump_coin:${mint}`;
  const hit = await cache.get<PumpCoin | null>(key);
  if (hit !== undefined && (hit !== null || !mint.endsWith("pump"))) return hit;
  try {
    const res = await pumpFrontFetch(`https://frontend-api-v3.pump.fun/coins-v2/${mint}`, 8000);
    // Not a pump.fun coin: remembered a day, so plain mints don't pay a pump.fun round trip on every scan.
    if (res?.status === 404 && !mint.endsWith("pump")) await cache.set(key, null, 86400);
    if (!res?.ok) return null; // transient — don't cache the miss
    const c = (await res.json()) as {
      creator?: string; created_timestamp?: number; complete?: boolean; usd_market_cap?: number;
      pool_address?: string; bonding_curve?: string; quote_mint?: string; canonical_pool_liquidity_usd?: number;
      ath_market_cap?: number; total_supply?: number; base_decimals?: number; program?: string;
    };
    // pump.fun keeps a record for coins it never launched too (BONK: program "non_launchpad", its "bonding_curve" a
    // Raydium pool): a plain mint counts only when pump.fun launched it.
    if (!mint.endsWith("pump") && c.program !== "pump") {
      await cache.set(key, null, 86400);
      return null;
    }
    const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
    const coin: PumpCoin = {
      creator: c.creator ?? null,
      created_ms: num(c.created_timestamp),
      complete: c.complete ?? false,
      market_cap_usd: num(c.usd_market_cap),
      pool_address: c.pool_address ?? c.bonding_curve ?? null,
      quote_mint: c.quote_mint ?? null,
      liquidity_usd: num(c.canonical_pool_liquidity_usd),
      ath_market_cap_usd: num(c.ath_market_cap),
      supply: c.total_supply ? c.total_supply / 10 ** (c.base_decimals ?? 6) : null,
    };
    await cache.set(key, coin, 300);
    return coin;
  } catch {
    return null;
  }
}

/**
 * What pump.fun's price series needs, on either chain: launch time and whole-token supply (pump prices market cap
 * off it). Solana from coins-v2, EVM from the multichain record (18 decimals). Null off pump.fun.
 */
export async function pumpFunLaunch(mint: string, cache: KV): Promise<{ created_ms: number; supply: number; ath_usd: number | null } | null> {
  if (mint.startsWith("0x")) {
    const c = await pumpFunEvmCoin(mint, cache).catch(() => null);
    if (!c?.created_ms || !c.total_supply) return null;
    return { created_ms: c.created_ms, supply: Number(c.total_supply / 10n ** 12n) / 1e6, ath_usd: c.ath_market_cap_usd };
  }
  const c = await pumpFunCoin(mint, cache).catch(() => null);
  if (!c?.created_ms || !c.supply) return null;
  return { created_ms: c.created_ms, supply: c.supply, ath_usd: c.ath_market_cap_usd ?? null };
}

export type PumpCandle = { t: number; o: number; h: number; l: number; c: number; v: number };
export type PumpInterval = "1m" | "5m" | "15m" | "1h" | "4h" | "6h" | "12h";
/** Largest believable wick, as a multiple of the candle's body: a long candle can hold a real pump-and-dump. */
const WICK_MAX: Record<PumpInterval, number> = { "1m": 3, "5m": 3, "15m": 3, "1h": 5, "4h": 10, "6h": 10, "12h": 10 };

/**
 * pump.fun's own USD candles for a coin, bonding curve and PumpSwap pool as one series: the ground-truth price
 * whatever the coin is paired against (GeckoTerminal has none for a PUMP-quoted PumpSwap pool). Up to 1000
 * candles from launch: 1m reaches ~16h, 5m ~3.5 days, 1h ~41 days. `t` in unix seconds. Empty on error.
 */
export async function pumpFunCandles(mint: string, createdMs: number, interval: PumpInterval, cache: KV): Promise<PumpCandle[]> {
  // A plain mint has candles only if pump.fun launched it (pumpFunCoin's record, a miss cached a day).
  if (!mint.endsWith("pump") && !mint.startsWith("0x") && !(await pumpFunCoin(mint, cache).catch(() => null))) return [];
  const key = `pump_candles:${mint}:${interval}`;
  const hit = await cache.get<PumpCandle[]>(key);
  if (hit) return hit;
  try {
    const res = await pumpFrontFetch(
      `https://swap-api.pump.fun/v2/coins/${mint}/candles?interval=${interval}&limit=1000&currency=USD&createdTs=${createdMs}`,
      8000,
    );
    if (!res?.ok) return [];
    const rows = (await res.json()) as Array<{ timestamp: number; open: string; high: string; low: string; close: string; volume: string }>;
    const wick = WICK_MAX[interval];
    const out = (Array.isArray(rows) ? rows : [])
      .map((r) => ({ t: Math.floor(r.timestamp / 1000), o: Number(r.open), h: Number(r.high), l: Number(r.low), c: Number(r.close), v: Number(r.volume) }))
      .filter((r) => r.o > 0 && r.c > 0)
      // A bad print, not a price: CASHCAT's 19 Sep hour opened and closed at $0.22 with a $32.24 high (146×), and its
      // "ATH" became $988B. A wick past this multiple of the candle's body is clamped to it.
      .map((r) => ({ ...r, h: Math.min(r.h, Math.max(r.o, r.c) * wick), l: Math.max(r.l, Math.min(r.o, r.c) / wick) }))
      .sort((a, b) => a.t - b.t);
    await cache.set(key, out, 300);
    return out;
  } catch {
    return [];
  }
}

/**
 * The coin's whole holder count from pump.fun (what its page shows). Null off pump.fun or on error. `launched`: the
 * caller already knows pump.fun launched it (a plain mint with a pumpFunCoin record); a "…pump" mint always is.
 */
export async function pumpFunHolderCount(mint: string, launched = mint.endsWith("pump")): Promise<number | null> {
  if (!launched) return null;
  const res = await pumpFrontFetch(`https://frontend-api-v3.pump.fun/token-holders/${mint}/count`, 6000).catch(() => null);
  if (!res?.ok) return null;
  const j = (await res.json().catch(() => null)) as { holderCount?: number } | null;
  return typeof j?.holderCount === "number" ? j.holderCount : null;
}

/** The wallet that deployed a pump.fun mint (its "dev"). Null off pump.fun or on error. */
export async function pumpFunCreator(mint: string, cache: KV): Promise<string | null> {
  return (await pumpFunCoin(mint, cache))?.creator ?? null;
}

/** The richer facts pump.fun carries for its multichain (EVM) coins — same `/coins/{mint}` route,
 *  a different, fuller shape than the Solana one. This is the backbone of an EVM scan. */
export interface PumpEvmCoin {
  name: string | null;
  symbol: string | null;
  creator: string | null;
  created_ms: number | null;
  market_cap_usd: number | null;
  ath_market_cap_usd: number | null;
  liquidity_usd: number | null;
  protocol: string | null;
  /** CAIP-2 chain id, e.g. "eip155:56" for BNB Chain. */
  chain_id: string | null;
  pool_address: string | null;
  total_supply: bigint | null;
  is_banned: boolean;
  /** pump.fun's own token-trust call: "allow" | "block" | … with a one-word reason. */
  security_verdict: string | null;
  security_reason: string | null;
}

/** A raw-unit supply string as a bigint. pump sometimes sends "1000000000.0", a number or ""; any of
 *  those used to throw and discard the WHOLE record, making a listed coin read as "not found". */
function supplyBigInt(v: unknown): bigint | null {
  const str = typeof v === "number" ? v.toLocaleString("fullwide", { useGrouping: false }) : typeof v === "string" ? v.trim() : "";
  const int = str.split(".")[0];
  return /^\d+$/.test(int) ? BigInt(int) : null;
}

/** GET pump's `/coins/{mint}`, retrying a 429/5xx once and trying the other letter case on a 404
 *  (the address comes in checksummed or lowercase depending on where it was pasted from). */
async function fetchPumpEvm(mint: string): Promise<Record<string, unknown> | null> {
  const variants = [...new Set([mint, mint.toLowerCase()])];
  const why: string[] = [];
  for (const m of variants) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await pumpFrontFetch(`https://frontend-api-v3.pump.fun/coins-v2/${m}`, 8000).catch(
        (e: unknown) => (why.push(`${m}: ${e instanceof Error ? e.message : "fetch failed"}`), null),
      );
      if (res?.ok) {
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (body && typeof body === "object" && (body.mint || body.name || body.symbol)) return body;
        why.push(`${m}: empty body`);
        break;
      }
      if (res) why.push(`${m}: http ${res.status}`);
      if (res && res.status !== 429 && res.status < 500) break; // hard answer — try the next variant
      await new Promise((r) => setTimeout(r, 600));
    }
  }
  console.warn(`[pumpfun] EVM coin lookup failed for ${mint} — ${why.join("; ")}`);
  return null;
}

/** Core facts for a pump.fun EVM mint (0x…). Short-cached (mcap drifts). Null off pump.fun / on error. */
export async function pumpFunEvmCoin(mint: string, cache: KV): Promise<PumpEvmCoin | null> {
  if (!mint.startsWith("0x")) return null;
  const key = `pump_evm:${mint.toLowerCase()}`;
  const hit = await cache.get<PumpEvmCoin>(key);
  if (hit) return { ...hit, total_supply: hit.total_supply != null ? BigInt(hit.total_supply as unknown as string) : null };
  const c = await fetchPumpEvm(mint);
  if (!c) return null;
  const sv = (c.security_verdict ?? null) as { verdict?: string; reasons?: string[] } | null;
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  const coin: PumpEvmCoin = {
    name: str(c.name),
    symbol: str(c.symbol),
    creator: str(c.creator),
    created_ms: num(c.created_timestamp),
    market_cap_usd: num(c.market_cap_usd) ?? num(c.usd_market_cap) ?? num(c.market_cap),
    ath_market_cap_usd: num(c.ath_market_cap),
    liquidity_usd: num(c.canonical_pool_liquidity_usd),
    protocol: str(c.protocol),
    chain_id: typeof c.chain_id === "number" ? `eip155:${c.chain_id}` : str(c.chain_id),
    pool_address: str(c.pool_address),
    total_supply: supplyBigInt(c.total_supply_str ?? c.total_supply),
    is_banned: Boolean(c.is_banned),
    security_verdict: sv?.verdict ?? null,
    security_reason: sv?.reasons?.[0] ?? null,
  };
  // JSON can't hold a bigint — store the supply as a string, rehydrate on read.
  await cache.set(key, { ...coin, total_supply: coin.total_supply?.toString() ?? null } as unknown as PumpEvmCoin, 300);
  return coin;
}

/** A dev's launch record: how many coins they've shipped, and how many actually made it out. */
export interface PumpDevStats {
  /** Coins this wallet has ever created (capped at the page we fetch). */
  launches: number;
  /** True when the count hit our fetch cap — the real number is at least this. */
  capped: boolean;
  /** How many graduated the bonding curve (pump's `complete`), among the `read` coins. */
  graduated: number;
  /** How many still carry a non-trivial market cap right now, among the `read` coins. */
  alive: number;
  /** Coins actually read: the base of `graduated` and `alive` (pump.fun serves a sample of a big dev's launches). */
  read: number;
}

/**
 * Every coin a wallet created, from pump.fun's `coins-v2/user-created-coins` (the old `coins?creator=` sits behind a
 * Cloudflare challenge since 2026-10-15). 50 per page, in no particular order, with a total `count`, and it covers
 * pump.fun plus the other launchpads pump.fun indexes (Bonk/Raydium LaunchLab). Newest first after sorting.
 * pump.fun stops at 250 coins: a bigger creator gets a 250-coin sample, and `total` says how many there are.
 * Null when pump.fun can't be read (never "no coins"); an empty array means it really has none.
 */
export interface CreatedCoin {
  mint: string;
  name?: string;
  symbol?: string;
  created_timestamp: number;
  complete: boolean;
  usd_market_cap: number | null;
  ath_market_cap: number | null;
  program?: string;
}
export const CREATED_PAGE = 50;
export async function creatorCoins(
  wallet: string,
  fetcher: (url: string) => Promise<Response | null>,
  maxPages = 12,
): Promise<{ coins: CreatedCoin[]; total: number } | null> {
  const coins: CreatedCoin[] = [];
  let total = 0;
  for (let page = 0; page < maxPages; page++) {
    const res = await fetcher(`https://frontend-api-v3.pump.fun/coins-v2/user-created-coins/${wallet}?offset=${page * CREATED_PAGE}&limit=${CREATED_PAGE}`).catch(() => null);
    if (!res?.ok) {
      if (page === 0) return null;
      break;
    }
    const j = (await res.json().catch(() => null)) as { count?: number; coins?: CreatedCoin[] } | null;
    if (!j || !Array.isArray(j.coins)) return page === 0 ? null : { coins, total };
    // pump.fun serves only the first 250 (offset 250+ comes back empty with count 0): keep the real count.
    total = Math.max(total, j.count ?? 0);
    coins.push(...j.coins);
    if (j.coins.length < CREATED_PAGE || coins.length >= total) break;
  }
  coins.sort((a, b) => b.created_timestamp - a.created_timestamp);
  return { coins, total: Math.max(total, coins.length) };
}

/**
 * The single most decisive dev signal on pump.fun: the graveyard. A wallet on its 40th launch with
 * zero graduations is a serial rugger; a first-timer is merely unproven. One paginated call, cached
 * an hour (the count only grows). Null off pump.fun or on error.
 */
export async function pumpFunDevStats(dev: string, cache: KV, aliveMcapUsd = 5000): Promise<PumpDevStats | null> {
  const key = `pump_dev:${dev}`;
  const hit = await cache.get<PumpDevStats>(key);
  if (hit) return hit;
  try {
    const got = await creatorCoins(dev, (u) => pumpFrontFetch(u, 8000), 2);
    if (!got) return null;
    const coins = got.coins;
    const stats: PumpDevStats = {
      launches: got.total,
      capped: got.total > coins.length,
      graduated: coins.filter((c) => c.complete).length,
      alive: coins.filter((c) => (c.usd_market_cap ?? 0) >= aliveMcapUsd).length,
      read: coins.length,
    };
    await cache.set(key, stats, 3600);
    return stats;
  } catch {
    return null;
  }
}

/** One of a dev's recent pump.fun launches, newest first. Enough to ask each mint for a bundle read. */
export interface PumpLaunchRef {
  mint: string;
  symbol: string | null;
  name: string | null;
  /** Unix seconds. */
  created: number;
  complete: boolean;
  market_cap_usd: number | null;
}

/**
 * The dev's most recent launches. One pump.fun page, cached an hour. Null when pump.fun is unreachable —
 * callers must show an empty state, not a made-up tape.
 */
export async function pumpFunRecentLaunches(dev: string, cache: KV, limit = 10): Promise<PumpLaunchRef[] | null> {
  const key = `pump_launches:${dev}:${limit}`;
  const hit = await cache.get<PumpLaunchRef[] | null>(key);
  if (hit !== undefined) return hit;
  try {
    // Unordered pages: read them all (to a cap) so "recent" really is the newest.
    const got = await creatorCoins(dev, (u) => pumpFrontFetch(u, 8000), 5);
    if (!got) return null;
    const coins = got.coins as Array<{
      mint?: string;
      symbol?: string;
      name?: string;
      created_timestamp?: number;
      complete?: boolean;
      usd_market_cap?: number | null;
    }>;
    if (!Array.isArray(coins)) return null;
    const rows: PumpLaunchRef[] = coins
      .filter((c) => typeof c.mint === "string" && c.mint)
      .map((c) => ({
        mint: c.mint!,
        symbol: c.symbol ?? null,
        name: c.name ?? null,
        created: Math.floor((c.created_timestamp ?? 0) / 1000),
        complete: !!c.complete,
        market_cap_usd: c.usd_market_cap ?? null,
      }))
      .sort((a, b) => b.created - a.created)
      .slice(0, limit);
    await cache.set(key, rows, 3600);
    return rows;
  } catch {
    return null;
  }
}

/** Name, symbol and image from pump.fun's coin record, for a header that's up before any scan. Null off pump.fun. */
export async function pumpFunCoinRecord(mint: string, cache: KV): Promise<{ name: string | null; symbol: string | null; image: string | null } | null> {
  const key = `pump_rec:${mint}`;
  const hit = await cache.get<{ name: string | null; symbol: string | null; image: string | null } | null>(key);
  if (hit !== undefined) return hit;
  const res = await pumpFrontFetch(`https://frontend-api-v3.pump.fun/coins-v2/${mint}`, 4000).catch(() => null);
  if (!res) return null; // transient: don't cache
  const c = res.ok ? ((await res.json().catch(() => null)) as Record<string, unknown> | null) : null;
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  const rec = c && (c.mint || c.name) ? { name: str(c.name), symbol: str(c.symbol), image: str(c.image_uri) } : null;
  await cache.set(key, rec, rec ? 3600 : 300);
  return rec;
}

/** pump.fun's boards: what its own site lists. `new` is about the last 5 minutes of launches; none page past 150. */
export type PumpBoard = "new" | "graduating" | "graduated" | "movers";
const SOLANA_CHAIN = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

/**
 * A board's Solana coins. Replaces `/coins?sort=…` (behind a Cloudflare challenge since ~Oct 2026) and `/coins/latest`
 * (removed). The boards mix chains, so the chain filter matters.
 */
export async function pumpFunBoard(
  board: PumpBoard,
  fetcher: (url: string) => Promise<Response | null> = (u) => pumpFrontFetch(u, 10_000),
): Promise<Array<{ mint: string; symbol: string | null; creator: string | null; usd_market_cap: number; complete: boolean; created_timestamp: number }>> {
  const res = await fetcher(`https://frontend-api-v3.pump.fun/coins/boards/${board}?limit=150&offset=0&chains=${SOLANA_CHAIN}`).catch(() => null);
  if (!res?.ok) return [];
  const j = (await res.json().catch(() => null)) as { coins?: Array<Record<string, unknown>> } | null;
  return (j?.coins ?? []).map((c) => ({
    mint: String(c.mint),
    symbol: (c.symbol as string) ?? null,
    creator: (c.creator as string) ?? null,
    usd_market_cap: Number(c.usd_market_cap ?? 0),
    complete: !!c.complete,
    created_timestamp: Number(c.created_timestamp ?? 0),
  }));
}
