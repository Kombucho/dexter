import { execFile } from "node:child_process";
import { cache } from "../rpc";

/**
 * GMGN OpenAPI through `gmgn-cli` (read-only key in ~/.config/gmgn/.env). The CLI signs requests, so we
 * shell out to it rather than re-implementing the auth.
 *
 * Budget: free plan is a leaky bucket of 5 weight/s; routes weigh 1-5 (token info 1, kline 2, holders 5).
 * Bursting got this IP banned within a few calls (27 Sep 2026), and every request during a ban extends it,
 * so calls are serialised, spaced by weight, and a ban pauses the whole queue until `reset_at`.
 *
 * Look-ahead rule: GMGN's ratios (rat traders, bundlers, snipers, smart money) describe the coin NOW. They are
 * fair features only when captured at decision time (Dexter's live read). Never backfill them into the lab.
 * Candles are different: a candle is history, so the lab may use them for outcomes.
 */
// the bucket says 5/s, but 4/s still drew bans on 4 Oct, and a ban costs minutes; 1.5/s since 26 Oct: Dexter is the
// slower reader on a key and IP Karma shares
const RATE_PER_S = 1.5;
let nextFree = 0;
let bannedUntil = 0;
let chain: Promise<unknown> = Promise.resolve();

// Only the START of each call is serialised (spaced by weight); up to MAX_IN_FLIGHT calls overlap, because
// spawning gmgn-cli (~2s) was the bottleneck, not the rate budget.
// one at a time and at least MIN_GAP_MS apart since 26 Oct: GMGN's limit follows the KEY, shared with Karma's production
// and its re-grade batch (one call per 5 s until ~27 Oct 19:00 UTC); karma-c3 asked for 6 s after the key was banned at
// 14:13 UTC on 26 Oct. Production comes first: without GMGN its coin pages lose their pump.fun fallback.
const MAX_IN_FLIGHT = 1;
const MIN_GAP_MS = Number(process.env.DEXTER_GMGN_GAP_MS) || 6_000;
let inFlight = 0;
/** A call that hits a ban waits it out and goes again (5 Oct: a ban failed the call outright, and one sweep lost its
 *  1m/5m trending discovery and a deep dive); only a ban longer than MAX_BAN_WAIT_MS fails. */
const MAX_BAN_WAIT_MS = 6 * 60_000;
class Banned extends Error {}
function run(args: string[], weight: number, retries = 2): Promise<unknown> {
  return attempt(args, weight).catch((e) => {
    if (!(e instanceof Banned) || retries <= 0 || bannedUntil - Date.now() > MAX_BAN_WAIT_MS) throw e;
    return run(args, weight, retries - 1); // the gate holds every caller until bannedUntil
  });
}
/** GMGN on the holder side and for candles by default (Pedro, 26 Oct: first "leave GMGN for Karma only", then "bring gmgn
 *  in again" for the bundler, sniper and insider tags): token info, holders (with tags and cohorts), security, and kline.
 *  Kline because Ichimoku needs 120+ 4h bars and a pump coin's Gecko pool starts at migration: GMGN's candles reach back
 *  to the launch (the 26 Oct test sweep read "no span B (under 120 bars)" on most cards without them). Discovery boards,
 *  tapes, signals and traders stay off it (Gecko, DexScreener and the chain do those), so Karma keeps most of the shared
 *  key and IP. DEXTER_GMGN=on opens everything, =off closes everything. */
const GMGN_MODE = process.env.DEXTER_GMGN ?? "holders";
// DEXTER_GMGN_ALSO adds endpoints to the holder side: the young hunter opens "market trending" (Pedro, 29 Oct: "monitor
// GMGN trends with your API key"), 2 calls every 3 min
const HOLDER_SIDE = new Set(["token info", "token holders", "token security", "market kline", ...(process.env.DEXTER_GMGN_ALSO ?? "").split(",").map((x) => x.trim()).filter(Boolean)]);
/** Karma's GMGN breakers (wallet_facts gmgn:breaker for production, gmgn:breaker:batch for its re-grade batch): while one
 *  is open the shared key is at its limit, so Dexter stands back too. Dexter's own refusals go under gmgn:breaker:dexter
 *  (read back here too), never production's key (karma-c3, 26 Oct). Read at most every 30 s. */
let breakersAt = 0, breakersUntil = 0;
async function karmaBreakerOpen(): Promise<boolean> {
  if (Date.now() - breakersAt > 30_000) {
    breakersAt = Date.now();
    const { db } = await import("../../karma/db");
    const { data } = (await db()?.from("wallet_facts").select("v").in("key", ["gmgn:breaker", "gmgn:breaker:batch", "gmgn:breaker:dexter"])) ?? { data: null };
    breakersUntil = Math.max(0, ...((data ?? []) as { v: { until?: number } }[]).map((r) => Number(r.v?.until ?? 0)));
  }
  return breakersUntil > Date.now();
}
async function markDexterBreaker(until: number, why: string) {
  const { db } = await import("../../karma/db");
  await db()?.from("wallet_facts").upsert({ key: "gmgn:breaker:dexter", v: { until, why }, exp: null, updated_at: new Date().toISOString() }, { onConflict: "key" });
}
function attempt(args: string[], weight: number): Promise<unknown> {
  if (GMGN_MODE === "off" || (GMGN_MODE !== "on" && !HOLDER_SIDE.has(`${args[0]} ${args[1]}`)))
    return Promise.reject(new Error(`gmgn off for ${args[0]} ${args[1]} (holder side only; DEXTER_GMGN=on to use it)`));
  return karmaBreakerOpen().catch(() => false).then((open) => open
    ? Promise.reject(new Error(`gmgn off: Karma's breaker is open until ${new Date(breakersUntil).toISOString()}`))
    : attemptNow(args, weight));
}
function attemptNow(args: string[], weight: number): Promise<unknown> {
  const gate = chain.then(async () => {
    while (inFlight >= MAX_IN_FLIGHT) await new Promise((r) => setTimeout(r, 50));
    const wait = Math.max(nextFree, bannedUntil) - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    nextFree = Date.now() + Math.max(MIN_GAP_MS, (weight / RATE_PER_S) * 1000);
    inFlight++;
  });
  chain = gate;
  return gate.then(() =>
    new Promise<unknown>((resolve, reject) => {
      execFile("gmgn-cli", [...args, "--raw"], { timeout: 20_000, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
        const text = `${stdout}\n${stderr}`;
        const ban = text.match(/"reset_at"\s*:\s*(\d{10})/) ?? text.match(/RATE_LIMIT_(?:BANNED|EXCEEDED)/);
        if (ban) {
          const remaining = text.match(/~(\d+)s remaining/);
          const resetAt = ban[1] ? Number(ban[1]) * 1000 : Date.now() + (remaining ? Number(remaining[1]) + 5 : 60) * 1000;
          // BANNED comes after repeated breaches: stand back 30 minutes at least; EXCEEDED keeps GMGN's own reset
          const banned = /RATE_LIMIT_BANNED/.test(text);
          bannedUntil = Math.max(bannedUntil, resetAt + 2000, banned ? Date.now() + 30 * 60_000 : 0);
          breakersUntil = Math.max(breakersUntil, bannedUntil);
          void markDexterBreaker(bannedUntil, banned ? "RATE_LIMIT_BANNED" : text.match(/RATE_LIMIT_\w+/)?.[0] ?? "429").catch(() => undefined);
          return reject(new Banned(`gmgn rate limited until ${new Date(bannedUntil).toISOString()}`));
        }
        if (err) return reject(new Error(`gmgn ${args.slice(0, 2).join(" ")}: ${text.trim().slice(0, 200)}`));
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error(`gmgn ${args.slice(0, 2).join(" ")}: unparseable output`));
        }
      });
    }).finally(() => inFlight--),
  );
}

async function cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  const hit = await cache.get<T>(key);
  if (hit !== undefined) return hit;
  const v = await load();
  await cache.set(key, v, ttl);
  return v;
}

export interface GmgnTokenInfo {
  circulating_supply?: string;
  total_supply?: string;
  ath_price?: number;
  launchpad_platform?: string;
  creation_timestamp?: number;
  migrated_timestamp?: number;
  holder_count?: number;
  stat?: Record<string, string | number>;
  wallet_tags_stat?: Record<string, number>;
  dev?: Record<string, unknown>;
  link?: Record<string, unknown>;
  price?: Record<string, unknown>;
}

export const tokenInfo = (mint: string, chainId = "sol", ttl = 120) =>
  cached(`gmgn:info:${chainId}:${mint}`, ttl, () => run(["token", "info", "--chain", chainId, "--address", mint], 1) as Promise<GmgnTokenInfo>);

export interface Candle {
  /** Unix MILLISECONDS in practice (the docs say seconds; verified 27 Sep 2026). */
  time: number;
  open: string;
  close: string;
  high: string;
  low: string;
  /** USD traded in the candle. Verified 27 Sep 2026: close × amount ≈ volume, so the kline docs (which say the
   *  opposite) are wrong here. */
  volume: string;
  /** Token units traded in the candle. */
  amount: string;
}

/** Candles are history, so they cache for a day once the window has closed. At most 100 candles per call,
 *  and GMGN keeps the LATEST 100 of a longer range: size resolution × 100 to cover the window. */
export const kline = (mint: string, resolution: string, from: number, to: number, chainId = "sol") =>
  cached(`gmgn:kline:${chainId}:${mint}:${resolution}:${from}:${to}`, to < Date.now() / 1000 - 600 ? 86_400 : 60, async () => {
    const j = (await run(["market", "kline", "--chain", chainId, "--address", mint, "--resolution", resolution, "--from", String(from), "--to", String(to)], 2)) as { list?: Candle[] };
    return j.list ?? [];
  });

/** Pedro, 20 Oct: "can't you use GMGN for Ichimoku history?" GMGN's candles start at the launch (the bonding curve
 *  included), where GeckoTerminal's start at the pool: WEFT had 10 4h bars on Gecko, 19 on GMGN; 74 1h bars vs too few.
 *  Pages back 100 bars at a time (GMGN keeps the latest 100 of a window) up to `want` bars, gaps forward-filled, as the
 *  {t (s), o, h, l, c, v} bars Ichimoku reads. */
export async function gmgnBars(mint: string, resolution: "15m" | "1h" | "4h", want = 240, chainId = "sol") {
  const step = { "15m": 900, "1h": 3600, "4h": 4 * 3600 }[resolution];
  const now = Math.floor(Date.now() / 1000), byT = new Map<number, Candle>();
  for (let to = now, i = 0; i < Math.ceil(want / 100) + 1 && byT.size < want; i++) {
    const page = await kline(mint, resolution, to - step * 100, to, chainId).catch(() => [] as Candle[]);
    const fresh = page.filter((c) => !byT.has(Math.floor(c.time / 1000)));
    for (const c of page) byT.set(Math.floor(c.time / 1000), c);
    if (!fresh.length) break; // past the launch
    to = Math.min(...page.map((c) => Math.floor(c.time / 1000))) - 1;
  }
  const raw = [...byT.entries()].sort((a, b) => a[0] - b[0]).map(([t, c]) => ({ t, o: +c.open, h: +c.high, l: +c.low, c: +c.close, v: +c.volume }));
  const out: typeof raw = [];
  for (const b of raw) {
    // an hour with no trade has no candle: carry the close flat so the windows count time, not trades
    for (let prev = out[out.length - 1]; prev && b.t - prev.t > step; prev = out[out.length - 1]) out.push({ t: prev.t + step, o: prev.c, h: prev.c, l: prev.c, c: prev.c, v: 0 });
    out.push(b);
  }
  return out.slice(-want);
}

/** GMGN trending (95 fields per token: price changes 1m/5m/1h, volume, liquidity, mcap, holders, top-10 share,
 *  renounce flags, smart-money / KOL / sniper / bundler / bot counts, rug ratio, hot level, socials). Degen scanner. */
export type Trending = Record<string, string | number | boolean | null> & { address: string; symbol: string; price: number };
export const trending = (interval: "1m" | "5m" | "1h" | "6h" | "24h", limit = 100, extra: string[] = []) =>
  cached(`gmgn:trending:${interval}:${limit}:${extra.join(" ")}`, 20, async () => {
    const j = (await run(["market", "trending", "--chain", "sol", "--interval", interval, "--limit", String(limit), ...extra], 1)) as { data?: { rank?: Trending[] } };
    return j.data?.rank ?? [];
  });

/** GMGN token signals (smart-money buys, large buys, price spikes, KOL buys...), newest first, per signal group. */
export const signals = (extra: string[] = []) =>
  cached(`gmgn:signal:${extra.join(" ")}`, 30, async () => (await run(["market", "signal", "--chain", "sol", ...extra], 1)) as unknown);

/** GMGN hot searches: what traders are looking up right now (buzz). */
export const hotSearches = () => cached(`gmgn:hot`, 60, async () => (await run(["market", "hot-searches", "--chain", "sol"], 1)) as unknown);

/**
 * Decision-time snapshot for Dexter's live read: GMGN's own read of who holds the coin. Flattened to
 * numbers with a gmgn_ prefix so they sit beside Dexter's features and get graded with them.
 */
export async function gmgnSnapshot(mint: string): Promise<Record<string, number | boolean | null>> {
  const i = await tokenInfo(mint, "sol", 60);
  const s = i.stat ?? {};
  const w = i.wallet_tags_stat ?? {};
  const d = i.dev ?? {};
  const n = (v: unknown) => (v === undefined || v === null || v === "" ? null : Number(v));
  return {
    gmgn_top10_rate: n(s.top_10_holder_rate),
    gmgn_rat_trader_pct: n(s.top_rat_trader_percentage),
    gmgn_bundler_pct: n(s.top_bundler_trader_percentage),
    gmgn_entrapment_pct: n(s.top_entrapment_trader_percentage),
    gmgn_bot_degen_rate: n(s.bot_degen_rate),
    gmgn_fresh_wallet_rate: n(s.fresh_wallet_rate),
    gmgn_sniper_hold_rate: n(s.top70_sniper_hold_rate),
    gmgn_dev_team_hold_rate: n(s.dev_team_hold_rate),
    gmgn_creator_hold_rate: n(s.creator_hold_rate),
    gmgn_creator_launches: n(s.creator_created_count),
    gmgn_holders: n(i.holder_count),
    gmgn_smart_wallets: n(w.smart_wallets),
    gmgn_kol_wallets: n(w.renowned_wallets),
    gmgn_sniper_wallets: n(w.sniper_wallets),
    gmgn_rat_trader_wallets: n(w.rat_trader_wallets),
    gmgn_whale_wallets: n(w.whale_wallets),
    gmgn_bundler_wallets: n(w.bundler_wallets),
    gmgn_dexscreener_boost_fee: n(d.dexscr_boost_fee),
    gmgn_cto: d.cto_flag === undefined ? null : d.cto_flag === 1,
    gmgn_twitter_renames: Array.isArray(d.twitter_name_change_history) ? d.twitter_name_change_history.length : null,
  };
}

/**
 * GMGN COHORTS (Pedro, 28 Sep: "we have multiple data sources, it's Jev deciding based on all of them"): who among
 * the holders GMGN tags as smart money, bundlers and KOLs, how much of the supply they hold now, how much they
 * bought/sold (USD, current holding period), and how many already sold out. Independent of our RPC/Gecko reads:
 * this is GMGN's own wallet labelling. 2 holder calls, paced as weight 12 and cached 15 min: 3 calls × 4 positions
 * per tick got the bot's IP rate-banned (28 Sep). KOLs are left out for the same reason.
 */
export type Cohort = { wallets: number; holding_pct: number; exited: number; bought_usd: number; sold_usd: number; sold_last_15m: number };
export async function gmgnCohorts(mint: string, ttl = 900): Promise<Record<"smart" | "bundlers" | "kols", Cohort | null>> {
  const one = async (tag: string): Promise<Cohort | null> => {
    try {
      const j = (await cached(`gmgn:cohort:${tag}:${mint}`, ttl, () => run(["token", "holders", "--chain", "sol", "--address", mint, "--tag", tag, "--limit", "100"], 12))) as { list?: Record<string, number>[] };
      const L = j.list ?? [];
      const now = Date.now() / 1000;
      return {
        wallets: L.length,
        holding_pct: +(L.reduce((a, h) => a + (Number(h.amount_percentage) || 0), 0) * 100).toFixed(3),
        exited: L.filter((h) => !Number(h.amount_percentage) && Number(h.sell_volume_cur) > 0).length,
        bought_usd: Math.round(L.reduce((a, h) => a + (Number(h.buy_volume_cur) || 0), 0)),
        sold_usd: Math.round(L.reduce((a, h) => a + (Number(h.sell_volume_cur) || 0), 0)),
        sold_last_15m: L.filter((h) => Number(h.sell_volume_cur) > 0 && now - Number(h.last_active_timestamp) < 900).length,
      };
    } catch {
      return null;
    }
  };
  return { smart: await one("smart_degen"), bundlers: await one("bundler"), kols: null };
}

// ---------- the rug read (Pedro, 3 Oct: 1h-old coins, "will this rug in 1 hour?"; "use GMGN API as well") ----------

/** Trenches: pump-style launches by stage (new_creation / near_completion / completed), with GMGN's rug fields per row.
 *  Fresh graduates show up here before they trend. */
export const trenches = (extra: string[] = []) =>
  cached(`gmgn:trenches:${extra.join(" ")}`, 20, async () => (await run(["market", "trenches", "--chain", "sol", ...extra], 3)) as Record<string, Record<string, unknown>[]>);

/** Contract-level security: renounced mint/freeze, taxes, can't-sell, LP lock/burn. */
export const security = (mint: string) =>
  cached(`gmgn:security:${mint}`, 300, async () => (await run(["token", "security", "--chain", "sol", "--address", mint], 1)) as Record<string, unknown>);

/** Top holders WITH their tags, cost, sells and funding source: the input for "who can empty the pool". */
export const holders = (mint: string, limit = 100, ttl = 60) =>
  cached(`gmgn:holders:${mint}:${limit}`, ttl, async () => (((await run(["token", "holders", "--chain", "sol", "--address", mint, "--limit", String(limit)], 8)) as { list?: Record<string, unknown>[] }).list ?? []));

/** The last trades of GMGN's KOL and smart-money wallets across ALL coins (one call each per sweep, filtered per coin). */
export const tape = (who: "kol" | "smartmoney", limit = 200) =>
  cached(`gmgn:tape:${who}:${limit}`, 30, async () => (((await run(["track", who, "--chain", "sol", "--limit", String(limit)], 3)) as { list?: Record<string, unknown>[] }).list ?? []));

/** A coin's top 100 traders by profit across every venue (pump, PumpSwap, Meteora, Raydium…), each with its first-hold
 *  time, profit and tags. History barely moves once a coin is days old, so it caches for 12h. */
export const traders = (mint: string, orderBy = "profit", ttl = 43_200) =>
  cached(`gmgn:traders:${mint}:${orderBy}`, ttl, async () => (((await run(["token", "traders", "--chain", "sol", "--address", mint, "--limit", "100", "--order-by", orderBy], 8)) as { list?: Record<string, unknown>[] }).list ?? []));
