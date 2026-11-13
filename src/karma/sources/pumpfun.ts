import { address, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { MemoryCache, type KV } from "../cache";
import { PUMP_FEE_PROGRAM, PUMP_FUN_PROGRAM } from "../constants";
import type { SolanaRpc } from "./solana";
import { getCandles, gtTokenPools, type Timeframe } from "./geckoterminal";
import { gmgnCreatedTokens, gmgnKline, gmgnPumpRecord, type GmgnResolution } from "./gmgn";
import { pumpFrontFetch } from "./pump-http";

/** The pump.fun bonding curve account for a mint (PDA of ["bonding-curve", mint]). GeckoTerminal uses it as the pool id. */
export async function pumpFunCurveAddress(mint: string): Promise<string> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(PUMP_FUN_PROGRAM),
    seeds: [new TextEncoder().encode("bonding-curve"), getAddressEncoder().encode(address(mint))],
  });
  return pda;
}

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
let rpcP: Promise<SolanaRpc> | null = null;
const rpc = () => (rpcP ??= import("../registry").then((m) => m.serverRpc));

/**
 * A pump.fun coin's creator and curve state read from the chain: the bonding curve account (8-byte discriminator,
 * five u64 reserves/supply, `complete` at 48, `creator` at 49..81). pump.fun's own record went behind a Cloudflare
 * challenge on 22 Oct 2026; this is one getAccountInfo, two when the creator's fees are shared.
 *
 * Measured 23 Oct 2026 against 28 launches pump.fun had attributed: the curve's creator is the dev who signed the
 * create, except (a) a deploy service's launches, where it names the service's user rather than the service, and
 * (b) shared creator fees, where it's a config owned by pump.fun's fee program holding the mint at 11 and the dev
 * (its admin) at 43. Coins older than the creator field carry the System program there: null.
 */
export async function pumpCurveOnChain(mint: string): Promise<{ creator: string | null; complete: boolean; supply: number | null } | null> {
  const r = await rpc();
  const acct = await r.call<{ value: { data: [string, string] } | null }>("getAccountInfo", [await pumpFunCurveAddress(mint), { encoding: "base64" }]);
  if (!acct.value) return null;
  const b = Buffer.from(acct.value.data[0], "base64");
  if (b.length < 49) return null;
  const dec = getAddressDecoder();
  const complete = b[48] === 1;
  const supply = Number(b.readBigUInt64LE(40)) / 1e6 || null;
  let creator: string | null = b.length >= 81 ? dec.decode(b.subarray(49, 81)) : null;
  if (creator === SYSTEM_PROGRAM) creator = null;
  if (creator) {
    const owner = await r.call<{ value: { owner: string; data: [string, string] } | null }>("getAccountInfo", [creator, { encoding: "base64" }]).catch(() => null);
    if (owner?.value?.owner === PUMP_FEE_PROGRAM) {
      const cfg = Buffer.from(owner.value.data[0], "base64");
      creator = cfg.length >= 75 && dec.decode(cfg.subarray(11, 43)) === mint ? dec.decode(cfg.subarray(43, 75)) : null;
    }
  }
  return { creator, complete, supply };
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
    if (!res?.ok) {
      // pump.fun refusing us (403 challenge since 22 Oct 2026) or down: the creator and curve state from the chain
      // (the curve account is the proof pump.fun launched it), launch time, price, ATH and pool from GMGN's record.
      if (res?.status === 404) return null;
      const [chain, g] = await Promise.all([pumpCurveOnChain(mint).catch(() => null), gmgnPumpRecord(mint, cache).catch(() => null)]);
      if (!chain) return null;
      const supply = chain.supply ?? g?.supply ?? null;
      const coin: PumpCoin = {
        creator: chain.creator ?? g?.creator ?? null,
        // GMGN unreachable (its breaker, or no key): the curve pool's creation on GeckoTerminal, kept for good.
        created_ms: g?.created_ms ?? (((await pumpLaunchTimes([mint], cache).catch(() => null))?.get(mint)?.created ?? 0) * 1000 || null),
        complete: chain.complete,
        // GMGN prices off its own supply; pump.fun's mcap is price × whole supply, so re-price on the chain's.
        market_cap_usd: g?.price_usd != null && supply ? g.price_usd * supply : (g?.market_cap_usd ?? null),
        pool_address: chain.complete ? (g?.pool_address ?? null) : await pumpFunCurveAddress(mint),
        quote_mint: g?.quote_mint ?? null,
        liquidity_usd: g?.liquidity_usd ?? null,
        ath_market_cap_usd: g?.ath_market_cap_usd != null && g.supply && supply ? (g.ath_market_cap_usd / g.supply) * supply : null,
        supply,
      };
      await cache.set(key, coin, 300);
      return coin;
    }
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
    if (!res?.ok) return candlesElsewhere(mint, createdMs, interval, cache);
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
 * The pools a pump.fun coin's price lives in, for GeckoTerminal: the deepest DEX pool and the bonding curve (any quote:
 * a paired-asset curve isn't at the SOL curve's address, so it's taken from GeckoTerminal's list, the SOL curve PDA
 * when GeckoTerminal lists none).
 */
export async function candlePools(mint: string, cache: KV): Promise<string[]> {
  const all = await gtTokenPools(mint, cache).catch(() => []);
  let dex = all.find((p) => p.dex !== "pump-fun")?.address;
  if (!all.length) {
    // GeckoTerminal refused (its keyless limit, shared by Vercel's IPs): DexScreener's SOL pools instead.
    const { getTokenMeta } = await import("./dexscreener");
    const meta = await getTokenMeta(mint, cache).catch(() => null);
    dex = [...(meta?.pools ?? [])].filter((p) => p.dexId !== "pumpfun").sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0]?.address;
  }
  const curve = all.find((p) => p.dex === "pump-fun")?.address ?? (mint.endsWith("pump") ? await pumpFunCurveAddress(mint) : null);
  return [...new Set([dex, curve].filter((x): x is string => !!x))];
}

/** GMGN's resolutions, finest first, and the seconds each spans. */
const GMGN_STEPS: Array<{ res: GmgnResolution; s: number }> = [
  { res: "1m", s: 60 }, { res: "5m", s: 300 }, { res: "15m", s: 900 }, { res: "1h", s: 3600 }, { res: "4h", s: 14_400 }, { res: "1d", s: 86_400 },
];
/** GMGN serves the newest 100 candles of a window per call. */
const GMGN_PER_CALL = 100;

/**
 * A coin's whole life in ONE GMGN call: the finest resolution whose 100 candles reach back to launch, opened on the
 * launch's bucket boundary (GMGN only returns buckets that start inside the window). Every interval asked for is
 * built from it, so a scan and its page cost one call per coin, not one per interval and page: on 26 Oct six to eight
 * calls a coin, from several Vercel instances each pacing on its own, tripped GMGN's limit within minutes.
 */
async function gmgnLife(mint: string, createdMs: number, cache: KV): Promise<{ s: number; rows: PumpCandle[] } | null> {
  const now = Math.floor(Date.now() / 1000);
  const launch = Math.floor(createdMs / 1000);
  const step = GMGN_STEPS.find((x) => now - (launch - (launch % x.s)) <= GMGN_PER_CALL * x.s) ?? GMGN_STEPS.at(-1)!;
  const key = `gmgn_life:${mint}:${step.res}`;
  const hit = await cache.get<PumpCandle[]>(key);
  if (hit) return { s: step.s, rows: hit };
  const cs = await gmgnKline(mint, launch - (launch % step.s), now, step.res, cache).catch(() => []);
  if (!cs.length) return null;
  const rows = cs.map((c) => ({ t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v }));
  await cache.set(key, rows, 300);
  return { s: step.s, rows };
}

/** Candles rolled up into `s`-second buckets (open first, close last, high max, low min, volume summed). */
function rollUp(rows: PumpCandle[], s: number): PumpCandle[] {
  const out = new Map<number, PumpCandle>();
  for (const r of rows) {
    const t = r.t - (r.t % s);
    const b = out.get(t);
    if (!b) out.set(t, { ...r, t });
    else { b.h = Math.max(b.h, r.h); b.l = Math.min(b.l, r.l); b.c = r.c; b.v += r.v; }
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}

const GT_TF: Record<PumpInterval, Timeframe> = {
  "1m": { timeframe: "minute", aggregate: 1, seconds: 60 },
  "5m": { timeframe: "minute", aggregate: 5, seconds: 300 },
  "15m": { timeframe: "minute", aggregate: 15, seconds: 900 },
  "1h": { timeframe: "hour", aggregate: 1, seconds: 3600 },
  "4h": { timeframe: "hour", aggregate: 4, seconds: 14_400 },
  // GeckoTerminal has no 6h: 4h candles stand in (more of them, same span).
  "6h": { timeframe: "hour", aggregate: 4, seconds: 14_400 },
  "12h": { timeframe: "hour", aggregate: 12, seconds: 43_200 },
};

/**
 * The same series when pump.fun's candles can't be read: GeckoTerminal's USD candles for the bonding curve (it indexes
 * every pump.fun curve, dex "pump-fun") and the coin's SOL pools after graduation, one call per pool, merged by time
 * (the busier pool's candle wins a shared slot): two keyless calls a series. Up to 1000 candles from launch, like pump.fun's. Cached 5 minutes.
 */
async function candlesElsewhere(mint: string, createdMs: number, interval: PumpInterval, cache: KV): Promise<PumpCandle[]> {
  if (mint.startsWith("0x")) return [];
  const key = `alt_candles:${mint}:${interval}`;
  const hit = await cache.get<PumpCandle[]>(key);
  if (hit) return hit;
  const tf = GT_TF[interval];
  const now = Math.floor(Date.now() / 1000);
  // Callers that don't know the launch (the scan's market read passes 0) get it from the coin record.
  if (!(createdMs > 0)) createdMs = (await pumpFunCoin(mint, cache).catch(() => null))?.created_ms ?? 0;
  const from = createdMs > 0 ? Math.floor(createdMs / 1000) : now - 1000 * tf.seconds;
  const to = Math.min(now, from + 1000 * tf.seconds);
  // A coin with a known launch reads GMGN first: one keyed call for its whole life, every interval built from it
  // (coarser than asked when the coin is older than 100 of the interval). GeckoTerminal's keyless limit on Vercel's
  // shared IPs refused most calls and its retries held fresh scans up 35-40 s (measured 26 Oct 2026); it stays the
  // read for coins of unknown age, with one retry.
  let rows: PumpCandle[] = [];
  const life = createdMs > 0 ? await gmgnLife(mint, createdMs, cache) : null;
  if (life) rows = rollUp(life.rows, Math.max(life.s, tf.seconds));
  if (!rows.length) {
    const pools = await candlePools(mint, cache);
    const series = await Promise.all(pools.map((p) => getCandles(p, mint, tf, from, to, cache, 1, "usd", 1).catch(() => [])));
    const slot = new Map<number, PumpCandle>();
    for (const s of series) for (const c of s) {
      const prev = slot.get(c.t);
      if (!prev || c.v > prev.v) slot.set(c.t, { t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
    }
    rows = [...slot.values()];
  }
  const wick = WICK_MAX[interval];
  const out = rows
    .filter((r) => r.o > 0 && r.c > 0)
    .map((r) => ({ ...r, h: Math.min(r.h, Math.max(r.o, r.c) * wick), l: Math.max(r.l, Math.min(r.o, r.c) / wick) }))
    .sort((a, b) => a.t - b.t);
  if (out.length) await cache.set(key, out, 300);
  return out;
}

/**
 * The coin's whole holder count from pump.fun (what its page shows). Null off pump.fun or on error. `launched`: the
 * caller already knows pump.fun launched it (a plain mint with a pumpFunCoin record); a "…pump" mint always is.
 */
export async function pumpFunHolderCount(mint: string, launched = mint.endsWith("pump"), cache: KV = new MemoryCache()): Promise<number | null> {
  if (!launched) return null;
  const res = await pumpFrontFetch(`https://frontend-api-v3.pump.fun/token-holders/${mint}/count`, 6000).catch(() => null);
  // Refused (Cloudflare since 22 Oct 2026): GMGN's holder count, the same whole-coin number.
  if (!res?.ok) return res?.status === 404 ? null : ((await gmgnPumpRecord(mint, cache, false).catch(() => null))?.holders ?? null);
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
  cache: KV = new MemoryCache(),
): Promise<{ coins: CreatedCoin[]; total: number; graduated?: number } | null> {
  const coins: CreatedCoin[] = [];
  let total = 0;
  for (let page = 0; page < maxPages; page++) {
    const res = await fetcher(`https://frontend-api-v3.pump.fun/coins-v2/user-created-coins/${wallet}?offset=${page * CREATED_PAGE}&limit=${CREATED_PAGE}`).catch(() => null);
    if (!res?.ok) {
      // pump.fun refusing (Cloudflare since 22 Oct 2026): GMGN's list of the wallet's launches, ~100 newest, with the
      // whole count and graduations beside it.
      if (page === 0) {
        // GMGN files launches under the wallet that signed the create; a coin a deploy service launched for this
        // wallet (the curve's creator) is filed under the service (DwKr8s…, 23 Oct: curve creator 2BgbhH, GMGN 0 coins,
        // deployer HfuZ4E with 1,846). So none there is "unknown", never "no launches".
        const g = await gmgnCreatedTokens(wallet, cache).catch(() => null);
        if (!g?.total) return null;
        return { coins: [...g.coins].sort((a, b) => b.created_timestamp - a.created_timestamp).map((c) => ({ ...c, program: c.program ?? undefined, symbol: c.symbol ?? undefined })), total: g.total, graduated: g.graduated };
      }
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
    const got = await creatorCoins(dev, (u) => pumpFrontFetch(u, 8000), 2, cache);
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
    const got = await creatorCoins(dev, (u) => pumpFrontFetch(u, 8000), 5, cache);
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
  if (res?.status === 403) {
    // Refused (Cloudflare since 22 Oct 2026): GMGN's name, symbol and logo, cached like a miss so it's retried soon.
    const g = await gmgnPumpRecord(mint, cache).catch(() => null);
    const rec = g && (g.name || g.symbol) ? { name: g.name, symbol: g.symbol, image: g.image } : null;
    if (rec) await cache.set(key, rec, 300);
    return rec;
  }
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

/**
 * Launch times (unix s) and creators for pump.fun coins without pump.fun: GeckoTerminal indexes each bonding curve as a
 * pool, and the curve pool's creation is the launch; up to 30 curves a call. The creator from the curve account.
 * Neither ever changes, so each is kept for good (`launcht:`, durable). A coin GeckoTerminal doesn't know is left out.
 */
export async function pumpLaunchTimes(mints: string[], cache: KV, opts: { budgetMs?: number } = {}): Promise<Map<string, { created: number; creator: string | null }>> {
  const out = new Map<string, { created: number; creator: string | null }>();
  // With a budget, hand back whatever was found when it runs out; the lookup carries on filling the cache.
  if (opts.budgetMs != null) {
    const work = launchTimesInto(out, mints, cache).catch(() => {});
    await Promise.race([work, new Promise((r) => setTimeout(r, opts.budgetMs))]);
    return new Map(out);
  }
  await launchTimesInto(out, mints, cache);
  return out;
}

async function launchTimesInto(out: Map<string, { created: number; creator: string | null }>, mints: string[], cache: KV): Promise<void> {
  const todo: string[] = [];
  for (const m of mints) {
    const hit = await cache.get<{ created: number; creator: string | null }>(`launcht:${m}`);
    if (hit) out.set(m, hit);
    else if (!m.startsWith("0x")) todo.push(m);
  }
  const curves = new Map<string, string>();
  for (const m of todo) curves.set(await pumpFunCurveAddress(m), m);
  const { gtJson } = await import("./geckoterminal");
  const list = [...curves.keys()];
  for (let i = 0; i < list.length; i += 30) {
    const j = await gtJson<{ data?: Array<{ attributes?: { address?: string; pool_created_at?: string } }> }>(`/networks/solana/pools/multi/${list.slice(i, i + 30).join(",")}`).catch(() => null);
    await Promise.all((j?.data ?? []).map(async (p) => {
      const mint = curves.get(p.attributes?.address ?? "");
      const t = p.attributes?.pool_created_at ? Math.floor(Date.parse(p.attributes.pool_created_at) / 1000) : NaN;
      if (!mint || !Number.isFinite(t)) return;
      const chain = await pumpCurveOnChain(mint).catch(() => null);
      const v = { created: t, creator: chain?.creator ?? null };
      out.set(mint, v);
      if (chain) await cache.set(`launcht:${mint}`, v);
    }));
  }
}
