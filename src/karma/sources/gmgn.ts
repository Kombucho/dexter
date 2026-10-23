import { randomUUID } from "node:crypto";
import type { KV } from "../cache";
import { db } from "../db";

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
const LIVE_GAP_MS = 2500;
const BREAKER_MS = 10 * 60_000;

let chain: Promise<unknown> = Promise.resolve();
let lastAt = 0;
let breakerUntil = 0;
let liveMarkedAt = 0;

async function breakerOpen(): Promise<boolean> {
  if (Date.now() < breakerUntil) return true;
  const c = db();
  if (!c) return false;
  const { data } = await c.from("wallet_facts").select("v").eq("key", "gmgn:breaker").maybeSingle();
  const until = Number((data?.v as { until?: number } | undefined)?.until ?? 0);
  if (until > Date.now()) breakerUntil = until;
  return until > Date.now();
}

async function tripBreaker(resetAt: number | null, why: string) {
  breakerUntil = Math.max(Date.now() + BREAKER_MS, resetAt ? resetAt * 1000 + 60_000 : 0);
  await db()?.from("wallet_facts").upsert({ key: "gmgn:breaker", v: { until: breakerUntil, why }, exp: null, updated_at: new Date().toISOString() }, { onConflict: "key" });
}

/** A person is scanning: background GMGN jobs check this and stand back for a minute. Written at most every 30 s. */
async function markLive() {
  if (Date.now() - liveMarkedAt < 30_000) return;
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
export async function gmgnTopHolders(mint: string, cache: KV): Promise<GmgnHolderRow[] | null> {
  if (!KEY() || mint.startsWith("0x")) return null;
  const key = `gmgn_top:${mint}`;
  const hit = await cache.get<GmgnHolderRow[] | null>(key);
  if (hit !== undefined) return hit;
  const d = await gmgnGet("/v1/market/token_top_holders", { chain: "sol", address: mint, limit: "100" });
  const rows = d ? rowsOf(d) : null;
  if (rows) await cache.set(key, rows, 300);
  return rows;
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

export async function gmgnCoinRead(mint: string, cache: KV, top: GmgnHolderRow[] | null = null): Promise<GmgnCoinRead | null> {
  if (!KEY() || mint.startsWith("0x")) return null;
  const key = `gmgn_coin:${mint}`;
  const hit = await cache.get<GmgnCoinRead | null>(key);
  if (hit !== undefined) return hit;
  const holders = top ?? (await gmgnTopHolders(mint, cache)) ?? [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const info = await gmgnGet<any>("/v1/token/info", { chain: "sol", address: mint });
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
  for (const [w, o] of Object.entries(origins)) {
    if (o.funder && o.funder_name && SERVICE_NAME.test(o.funder_name)) services.add(o.funder);
    if (o.born && (await cache.get(`origin:${w}`)) === undefined) {
      await cache.set(`origin:${w}`, { t: o.born, sig: o.sig });
      seeded++;
    }
    if (o.funder && (await cache.get(`funder:${w}`)) === undefined) await cache.set(`funder:${w}`, { funder: o.funder, funded_sol: o.funded_sol });
    if (o.funder && (await cache.get(`clfunder:${w}`)) === undefined) await cache.set(`clfunder:${w}`, { funder: o.funder });
  }
  return { seeded, services };
}

// ─── Candles ─────────────────────────────────────────────────────────────────────────────────────

export type GmgnResolution = "1m" | "5m" | "15m" | "1h" | "4h" | "1d";

/**
 * USD candles for any coin GMGN tracks, over [from, to] (unix seconds; the API takes ms). `t` in seconds, ascending.
 * One paced call, so callers cap how many they make per request. Empty when GMGN has nothing or refuses.
 */
export async function gmgnKline(mint: string, from: number, to: number, resolution: GmgnResolution, cache: KV): Promise<Array<{ t: number; o: number; h: number; l: number; c: number; v: number }>> {
  const key = `gmgn_kline:${mint}:${resolution}:${from}`;
  const hit = await cache.get<Array<{ t: number; o: number; h: number; l: number; c: number; v: number }>>(key);
  if (hit) return hit;
  const d = await gmgnGet<{ list?: Array<{ time: number; open: string; high: string; low: string; close: string; volume: string }> }>(
    "/v1/market/token_kline", { chain: "sol", address: mint, resolution, from: String(from * 1000), to: String(to * 1000) },
  );
  const out = (d?.list ?? [])
    .map((r) => ({ t: Math.floor(r.time / 1000), o: Number(r.open), h: Number(r.high), l: Number(r.low), c: Number(r.close), v: Number(r.volume) }))
    .filter((r) => r.o > 0 && r.c > 0)
    .sort((a, b) => a.t - b.t);
  if (d) await cache.set(key, out, 300);
  return out;
}
