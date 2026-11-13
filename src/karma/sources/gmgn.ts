import { randomUUID } from "node:crypto";
import type { KV } from "../cache";
import { db } from "../db";
import { rememberLabels } from "../wallet-labels";

/**
 * GMGN's OpenAPI (openapi.gmgn.ai, key from gmgn.ai/ai): tagged holders, wallet ages, named first funders, P&L per
 * holder. Two uses in a coin scan:
 *   · the read itself: smart money and fresh wallets accumulating or exiting, wallet tags, the dev's funder
 *   · cheaper scans: every top holder's birth time and first funder come back in one call, so the scan's per-holder
 *     RPC reads (origin:/funder:/clfunder:) are filled before it starts and only the misses go to the chain
 *
 * GMGN allows ~5 calls in a short window and bans the IP after repeated hits (20 Oct 2026: "RATE_LIMIT_BANNED").
 * So: one call at a time per process, LIVE_GAP_MS apart; the first refusal opens a breaker shared through
 * wallet_facts (gmgn:breaker) that the background harvest also obeys; live use writes gmgn:live so the background
 * Dreamer jobs pause while a person is scanning. Never throws: no data is an answer.
 */

const HOST = "https://openapi.gmgn.ai";
const KEY = () => process.env.GMGN_API_KEY ?? "";
// 20 Oct 2026: 2 calls 0.6 s apart drew RATE_LIMIT_EXCEEDED; calls 3 s apart never did.
// A bulk job can slow itself down (GMGN_GAP_MS) and trip its own breaker (GMGN_BREAKER_KEY) instead of production's:
// the breaker row is shared through the database, and a batch's 429 shouldn't switch GMGN off for live pages.
const LIVE_GAP_MS = Number(process.env.GMGN_GAP_MS ?? 2500);
const BREAKER_KEY = process.env.GMGN_BREAKER_KEY ?? "gmgn:breaker";
const BREAKER_MS = 10 * 60_000;

let chain: Promise<unknown> = Promise.resolve();
let lastAt = 0;
let breakerUntil = 0;
let liveMarkedAt = 0;

async function breakerOpen(): Promise<boolean> {
  if (Date.now() < breakerUntil) return true;
  const c = db();
  if (!c) return false;
  const { data } = await c.from("wallet_facts").select("v").eq("key", BREAKER_KEY).maybeSingle();
  const until = Number((data?.v as { until?: number } | undefined)?.until ?? 0);
  if (until > Date.now()) breakerUntil = until;
  return until > Date.now();
}

async function tripBreaker(resetAt: number | null, why: string) {
  breakerUntil = Math.max(Date.now() + BREAKER_MS, resetAt ? resetAt * 1000 + 60_000 : 0);
  await db()?.from("wallet_facts").upsert({ key: BREAKER_KEY, v: { until: breakerUntil, why }, exp: null, updated_at: new Date().toISOString() }, { onConflict: "key" });
}

/** A person is scanning: background GMGN jobs check this and stand back for a minute. Written at most every 30 s. */
async function markLive() {
  // A bulk job is background work itself: it must not make the other background jobs stand back.
  if (process.env.KARMA_BATCH === "1" || Date.now() - liveMarkedAt < 30_000) return;
  liveMarkedAt = Date.now();
  await db()?.from("wallet_facts").upsert({ key: "gmgn:live", v: { at: Date.now() }, exp: null, updated_at: new Date().toISOString() }, { onConflict: "key" });
}

/** For background jobs: wait while the breaker is open (true = give up this run) or a live scan used GMGN in the last minute. */
export async function backgroundMayCall(): Promise<"go" | "stop"> {
  for (;;) {
    if (await breakerOpen()) return "stop";
    const { data } = (await db()?.from("wallet_facts").select("v").eq("key", "gmgn:live").maybeSingle()) ?? { data: null };
    const at = Number((data?.v as { at?: number } | undefined)?.at ?? 0);
    if (Date.now() - at > 60_000) return "go";
    await new Promise((r) => setTimeout(r, 15_000));
  }
}

/** One GMGN GET, serialized and paced in this process. Null when unconfigured, refused, or failed. */
export function gmgnGet<T>(path: string, query: Record<string, string>, live = true): Promise<T | null> {
  const run = async (): Promise<T | null> => {
    if (!KEY() || (await breakerOpen())) return null;
    const wait = lastAt + LIVE_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
    if (live) await markLive().catch(() => undefined);
    const q = new URLSearchParams({ ...query, timestamp: String(Math.floor(Date.now() / 1000)), client_id: randomUUID() });
    const res = await fetch(`${HOST}${path}?${q}`, { headers: { "X-APIKEY": KEY(), "User-Agent": "karma/1" }, signal: AbortSignal.timeout(12_000) }).catch(() => null);
    if (!res) return null;
    const j = (await res.json().catch(() => null)) as { code?: number; message?: string; error?: string; reset_at?: number; data?: T } | null;
    if (res.status === 429 || j?.code === 429) {
      await tripBreaker(j?.reset_at ?? null, j?.error ?? j?.message ?? "429");
      return null;
    }
    return res.ok && j?.code === 0 ? (j.data ?? null) : null;
  };
  const p = chain.then(run, run);
  chain = p.catch(() => undefined);
  return p;
}

// ─── The coin read ──────────────────────────────────────────────────────────────────────────────

export interface GmgnHolderRow {
  address: string;
  addr_type: number;
  amount_percentage: number;
  balance: number;
  buy_volume_cur: number;
  sell_volume_cur: number;
  netflow_usd: number;
  current_buy_amount: number;
  current_sell_amount: number;
  profit: number;
  start_holding_at: number | null;
  created_at: number;
  is_new?: boolean;
  tags?: string[];
  maker_token_tags?: string[];
  twitter_username?: string | null;
  native_transfer?: { name?: string | null; from_address?: string; amount?: string; timestamp?: number; tx_hash?: string } | null;
}

/** A tagged group of holders (smart money, fresh wallets): who's in, how much they hold, and which way they lean. */
export interface GmgnGroup {
  wallets: number;
  holding: number;
  pct_supply: number;
  bought_usd: number;
  sold_usd: number;
  net_usd: number;
  /** Wallets that have only bought, never sold: accumulating. */
  only_buying: number;
  /** Named first funders (exchanges, labelled wallets) and how many of the group each funded. */
  funders: Array<{ name: string; n: number }>;
  /** Fresh wallets: how many bought within a day of being born. */
  born_to_buy?: number;
}

export interface GmgnCoinRead {
  read_at: number;
  counts: { smart: number; kol: number; fresh: number; bundler: number; sniper: number; rat_trader: number; whale: number };
  rates: { bot_degen: number | null; fresh_wallet: number | null; top70_sniper_hold: number | null; dev_team_hold: number | null; insider_hold: number | null; bundler_trader: number | null; entrapment_trader: number | null };
  smart: GmgnGroup | null;
  fresh: GmgnGroup | null;
  dev: { fund_from: string | null; x_tokens_launched: number | null; status: string | null } | null;
  locked_pct: number | null;
  /** GMGN's tags on the top holders, by wallet (sniper, bundler, rat_trader, smart_degen, renowned, dex_bot…). */
  tags: Record<string, string[]>;
  /** Per top holder: wallet birth (unix s) and first funder, for the scan's caches. */
  origins: Record<string, { born: number | null; funder: string | null; funder_name: string | null; funded_sol: number; sig: string | null }>;
}

const rowsOf = (d: unknown): GmgnHolderRow[] => (Array.isArray(d) ? d : ((d as { list?: GmgnHolderRow[] } | null)?.list ?? [])) as GmgnHolderRow[];

function group(rows: GmgnHolderRow[], fresh = false): GmgnGroup | null {
  const ws = rows.filter((r) => r.addr_type === 0);
  if (!ws.length) return null;
  const names = new Map<string, number>();
  for (const r of ws) {
    const n = r.native_transfer?.name;
    if (n) names.set(n, (names.get(n) ?? 0) + 1);
  }
  return {
    wallets: ws.length,
    holding: ws.filter((r) => r.balance > 0).length,
    pct_supply: ws.reduce((a, r) => a + (r.amount_percentage ?? 0), 0) * 100,
    bought_usd: ws.reduce((a, r) => a + (r.buy_volume_cur ?? 0), 0),
    sold_usd: ws.reduce((a, r) => a + (r.sell_volume_cur ?? 0), 0),
    net_usd: ws.reduce((a, r) => a + (r.netflow_usd ?? 0), 0),
    only_buying: ws.filter((r) => (r.current_buy_amount ?? 0) > 0 && (r.current_sell_amount ?? 0) === 0).length,
    funders: [...names].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name, n]) => ({ name, n })),
    ...(fresh ? { born_to_buy: ws.filter((r) => r.created_at && r.start_holding_at && r.start_holding_at - r.created_at < 86400).length } : {}),
  };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Three calls, in the order a scan needs them: the top 100 holders first (`gmgnTopHolders`, which fills the scan's
 * caches before it starts), then the coin's stats and its smart-money holders (`gmgnCoinRead`, which can run while
 * the scan does). Fresh wallets are read off the top 100, where GMGN tags them. Cached 5 minutes. Null without a key,
 * with the breaker open, or when GMGN doesn't know the coin.
 */
const topInFlight = new Map<string, Promise<GmgnHolderRow[] | null>>();

export async function gmgnTopHolders(mint: string, cache: KV): Promise<GmgnHolderRow[] | null> {
  if (!KEY() || mint.startsWith("0x")) return null;
  const key = `gmgn_top:${mint}`;
  const hit = await cache.get<GmgnHolderRow[] | null>(key);
  if (hit !== undefined) return hit;
  // The scan and the page's "now" prewarm ask at once: one paced call serves both.
  const running = topInFlight.get(mint);
  if (running) return running;
  const p = gmgnGet("/v1/market/token_top_holders", { chain: "sol", address: mint, limit: "100" }).then(async (d) => {
    const rows = d ? rowsOf(d) : null;
    if (rows) await cache.set(key, rows, 300);
    return rows;
  });
  topInFlight.set(mint, p);
  return p.finally(() => topInFlight.delete(mint));
}

/** Each top holder's birth and first funder, for the scan's caches. */
export function originsOf(rows: GmgnHolderRow[]): GmgnCoinRead["origins"] {
  const origins: GmgnCoinRead["origins"] = {};
  for (const r of rows) {
    if (r.addr_type !== 0) continue;
    const nt = r.native_transfer;
    origins[r.address] = {
      born: r.created_at > 0 ? r.created_at : null,
      funder: nt?.from_address || null,
      funder_name: nt?.name ?? null,
      funded_sol: Number(nt?.amount ?? 0) || 0,
      sig: nt?.tx_hash || null,
    };
  }
  return origins;
}

/**
 * GMGN's whole coin record (`/v1/token/info`), raw, cached 5 minutes: the scan's GMGN read and every pump.fun
 * fallback (launch time, supply, price, ATH, holder count, name and logo, the dev and their launch count) share one call.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function gmgnTokenInfo(mint: string, cache: KV, live = true): Promise<any | null> {
  if (!KEY() || mint.startsWith("0x")) return null;
  const key = `gmgn_info:${mint}`;
  const hit = await cache.get<unknown>(key);
  if (hit !== undefined) return hit;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const info = await gmgnGet<any>("/v1/token/info", { chain: "sol", address: mint }, live);
  if (info) await cache.set(key, info, 300);
  return info;
}

/** What GMGN gives for pump.fun's coins-v2 record, in its shape. Null without GMGN or when it doesn't know the coin. */
export async function gmgnPumpRecord(mint: string, cache: KV, live = true): Promise<{
  name: string | null; symbol: string | null; image: string | null; creator: string | null; created_ms: number | null;
  supply: number | null; price_usd: number | null; market_cap_usd: number | null; ath_market_cap_usd: number | null;
  pool_address: string | null; quote_mint: string | null; liquidity_usd: number | null; holders: number | null; complete: boolean | null;
  launchpad: string | null; dev_launches: number | null;
} | null> {
  const i = await gmgnTokenInfo(mint, cache, live);
  if (!i) return null;
  const n = (v: unknown) => { const x = Number(v); return v != null && v !== "" && Number.isFinite(x) ? x : null; };
  const supply = n(i.total_supply);
  const price = n(i.price?.price);
  const ath = n(i.ath_price);
  return {
    name: i.name || null,
    symbol: i.symbol || null,
    image: i.logo || null,
    creator: i.dev?.creator_address || null,
    created_ms: n(i.creation_timestamp) ? n(i.creation_timestamp)! * 1000 : null,
    supply,
    price_usd: price,
    market_cap_usd: price != null && supply ? price * supply : null,
    ath_market_cap_usd: ath != null && supply ? ath * supply : null,
    pool_address: i.pool?.pool_address || i.biggest_pool_address || null,
    quote_mint: i.pool?.quote_address || null,
    liquidity_usd: n(i.liquidity),
    holders: n(i.holder_count ?? i.stat?.holder_count),
    // launchpad_status 1 = migrated off the curve (scribes: migrated_timestamp set, launchpad_progress 1).
    complete: i.launchpad_status == null ? null : Number(i.launchpad_status) === 1,
    launchpad: i.launchpad || null,
    dev_launches: n(i.stat?.creator_created_count),
  };
}

/**
 * A wallet's created coins from GMGN (`/v1/user/created_tokens`): every launchpad GMGN indexes, up to ~100 coins
 * listed, with the full counts beside them (inner = still on the curve, open = graduated). Measured 23 Oct 2026
 * against pump.fun's own counts: 18 vs 16 and 321 vs 302 launches (GMGN is a little fuller). Null when unreadable.
 */
export async function gmgnCreatedTokens(wallet: string, cache: KV, live = true): Promise<{
  total: number; graduated: number;
  coins: Array<{ mint: string; symbol: string | null; created_timestamp: number; complete: boolean; usd_market_cap: number | null; ath_market_cap: number | null; program: string | null }>;
} | null> {
  if (!KEY()) return null;
  const key = `gmgn_created:${wallet}`;
  const hit = await cache.get<Awaited<ReturnType<typeof gmgnCreatedTokens>>>(key);
  if (hit !== undefined) return hit;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const d = await gmgnGet<any>("/v1/user/created_tokens", { chain: "sol", wallet_address: wallet }, live);
  if (!d) return null;
  const n = (v: unknown) => { const x = Number(v); return v != null && v !== "" && Number.isFinite(x) ? x : null; };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const coins = (Array.isArray(d.tokens) ? d.tokens : []).map((t: any) => ({
    mint: String(t.token_address),
    symbol: t.symbol || null,
    created_timestamp: (n(t.create_timestamp) ?? 0) * 1000,
    complete: !!t.is_open,
    usd_market_cap: n(t.market_cap),
    ath_market_cap: n(t.token_ath_mc),
    program: t.is_pump ? "pump" : (t.launchpad_platform || null),
  }));
  const out = { total: Math.max((n(d.inner_count) ?? 0) + (n(d.open_count) ?? 0), coins.length), graduated: n(d.open_count) ?? coins.filter((c: { complete: boolean }) => c.complete).length, coins };
  await cache.set(key, out, 3600);
  return out;
}

export async function gmgnCoinRead(mint: string, cache: KV, top: GmgnHolderRow[] | null = null): Promise<GmgnCoinRead | null> {
  if (!KEY() || mint.startsWith("0x")) return null;
  const key = `gmgn_coin:${mint}`;
  const hit = await cache.get<GmgnCoinRead | null>(key);
  if (hit !== undefined) return hit;
  const holders = top ?? (await gmgnTopHolders(mint, cache)) ?? [];
  const info = await gmgnTokenInfo(mint, cache);
  if (!info) return null;
  const smart = rowsOf(await gmgnGet("/v1/market/token_top_holders", { chain: "sol", address: mint, limit: "100", tag: "smart_degen" }));
  const tagsOf = (r: GmgnHolderRow) => [...new Set([...(r.tags ?? []), ...(r.maker_token_tags ?? [])])].filter((x) => x !== "top_holder");
  const fresh = holders.filter((r) => tagsOf(r).includes("fresh_wallet") || r.is_new);
  const t = info.wallet_tags_stat ?? {};
  const s = info.stat ?? {};
  const tags: Record<string, string[]> = {};
  for (const r of [...holders, ...smart]) {
    if (r.addr_type !== 0) continue;
    const tg = tagsOf(r);
    if (tg.length) tags[r.address] = tg;
  }
  const read: GmgnCoinRead = {
    read_at: Math.floor(Date.now() / 1000),
    counts: {
      smart: t.smart_wallets ?? 0, kol: t.renowned_wallets ?? 0, fresh: t.fresh_wallets ?? 0, bundler: t.bundler_wallets ?? 0,
      sniper: t.sniper_wallets ?? 0, rat_trader: t.rat_trader_wallets ?? 0, whale: t.whale_wallets ?? 0,
    },
    rates: {
      bot_degen: num(s.bot_degen_rate), fresh_wallet: num(s.fresh_wallet_rate), top70_sniper_hold: num(s.top70_sniper_hold_rate),
      dev_team_hold: num(s.dev_team_hold_rate), insider_hold: num(s.suspected_insider_hold_rate ?? s.insider_hold_rate),
      bundler_trader: num(s.top_bundler_trader_percentage), entrapment_trader: num(s.top_entrapment_trader_percentage),
    },
    smart: group(smart),
    fresh: group(fresh, true),
    dev: info.dev ? { fund_from: info.dev.fund_from || null, x_tokens_launched: num(info.dev.twitter_create_token_count), status: info.dev.creator_token_status ?? null } : null,
    locked_pct: num(info.locked_ratio) === null ? null : info.locked_ratio * 100,
    tags,
    origins: originsOf([...holders, ...smart]),
  };
  await cache.set(key, read, 300);
  // Every label read is kept per wallet and coin, so the next coin they turn up in can say so (wallet-labels.ts).
  await rememberLabels(mint, [...holders, ...smart]).catch(() => undefined);
  return read;
}

/** Exchange and bridge names GMGN puts on funders: a holder funded by one is a stranger on an on-ramp, not a cluster. */
export const SERVICE_NAME = /binance|coinbase|okx|bybit|kraken|kucoin|gate\.io|bitget|mexc|htx|huobi|crypto\.com|bitfinex|bitstamp|upbit|relay|changenow|fixedfloat|hot wallet|exchange/i;

/**
 * Fill the scan's per-holder caches from GMGN where they're empty, never over what Karma read itself: wallet birth
 * (origin:), first funder (funder:, clfunder:). Checked against Karma's own read on 20 EVOLVE holders (20 Oct 2026):
 * 14 identical to the lamport; the 6 others were wallets whose first transaction only had its fee paid by a relayer
 * or exchange (Karma read 0 SOL from that "funder"), where GMGN names who actually sent SOL in. Returns the named
 * exchange/bridge funders, for the scan's excluded set.
 */
export async function seedScanCaches(origins: GmgnCoinRead["origins"], cache: KV): Promise<{ seeded: number; services: Set<string> }> {
  let seeded = 0;
  const services = new Set<string>();
  // Every wallet at once: the fact cache folds the reads and the writes into a few queries each. One wallet at a
  // time was ~600 round trips in a row, the scan's first ~70 s (measured 23 Oct 2026).
  await Promise.all(
    Object.entries(origins).map(async ([w, o]) => {
      if (o.funder && o.funder_name && SERVICE_NAME.test(o.funder_name)) services.add(o.funder);
      const [origin, funder, clfunder] = await Promise.all([
        o.born ? cache.get(`origin:${w}`) : null,
        o.funder ? cache.get(`funder:${w}`) : null,
        o.funder ? cache.get(`clfunder:${w}`) : null,
      ]);
      const writes: Promise<void>[] = [];
      if (o.born && origin === undefined) {
        writes.push(cache.set(`origin:${w}`, { t: o.born, sig: o.sig }));
        seeded++;
      }
      if (o.funder && funder === undefined) writes.push(cache.set(`funder:${w}`, { funder: o.funder, funded_sol: o.funded_sol }));
      if (o.funder && clfunder === undefined) writes.push(cache.set(`clfunder:${w}`, { funder: o.funder }));
      await Promise.all(writes);
    }),
  );
  return { seeded, services };
}

// ─── Candles ─────────────────────────────────────────────────────────────────────────────────────

export type GmgnResolution = "1m" | "5m" | "15m" | "1h" | "4h" | "1d";

/**
 * USD candles for any coin GMGN tracks, over [from, to] (unix seconds; the API takes ms). `t` in seconds, ascending.
 * One paced call, so callers cap how many they make per request. Empty when GMGN has nothing or refuses.
 */
export async function gmgnKline(mint: string, from: number, to: number, resolution: GmgnResolution, cache: KV): Promise<Array<{ t: number; o: number; h: number; l: number; c: number; v: number }>> {
  // The window's end is part of the key (to the minute): a second page ends where the first began.
  // A window that closed over an hour ago never changes: kept for good (gkline:, durable), so a re-grade or a later
  // look at the same call costs no call at all.
  const settled = to < Date.now() / 1000 - 3600;
  const key = `${settled ? "gkline" : "gmgn_kline"}:${mint}:${resolution}:${from}:${Math.floor(to / 60)}`;
  const hit = await cache.get<Array<{ t: number; o: number; h: number; l: number; c: number; v: number }>>(key);
  if (hit) return hit;
  // Dexter's copy only: Karma's own key isn't in Dexter's env (and its refusals would trip production's gmgn:breaker),
  // so candles go through Dexter's GMGN client: its key, its 6 s gap, its own breaker (29 Oct: 8FDW got no chart).
  const d = KEY()
    ? await gmgnGet<{ list?: Array<{ time: number; open: string; high: string; low: string; close: string; volume: string }> }>(
        "/v1/market/token_kline", { chain: "sol", address: mint, resolution, from: String(from * 1000), to: String(to * 1000) },
      )
    : await import("../../dexter/feeds/gmgn").then((g) => g.kline(mint, resolution, from, to)).then((list) => ({ list })).catch(() => null);
  const out = (d?.list ?? [])
    .map((r) => ({ t: Math.floor(r.time / 1000), o: Number(r.open), h: Number(r.high), l: Number(r.low), c: Number(r.close), v: Number(r.volume) }))
    .filter((r) => r.o > 0 && r.c > 0)
    .sort((a, b) => a.t - b.t);
  if (d) await cache.set(key, out, settled ? undefined : 300);
  return out;
}
