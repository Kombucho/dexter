import { db } from "./db";
import { MemoryCache, type KV } from "./cache";
import { DeadlineError, RateLimiter, HttpError, withBudget } from "./http";
import { MINUTE_15, getCandles, gtJson } from "./sources/geckoterminal";
import { getTokenMeta } from "./sources/dexscreener";
import { PriceSeries } from "./engine/prices";
import { aggregate, isTraderRecord, labelFor, scoredTrust, type TrustBreakdown } from "./engine/rules";
import { SCORING, TRUST_TRADER, TRUST_V5 } from "./scoring.config";
import { callerExit, dumpedOnYou, tradeCopy, type CallerExit, type WalletTrade } from "./engine/exit";
import { firstHourPath } from "./engine/first-hour";
import type { Candle, TokenResult } from "./types";
import { pumpFrontFetch } from "./sources/pump-http";
import { SolanaRpc } from "./sources/solana";
import { terminalOf } from "./sources/terminals";
import { trackPlatforms } from "./platform-memory";
import { fetchPumpProfile, type PumpIdentity } from "./sources/pump-profile";
import { creatorCoins } from "./sources/pumpfun";
import { onchainTrades } from "./sources/onchain-trades";
import { gmgnKline } from "./sources/gmgn";
import { linkedFor, type LinkedWallet } from "./linked-wallets";

/**
 * Callout-first scoring core, shared by the offline sweep (scripts/score-from-callouts.ts) and the live
 * route (/api/callouts/[wallet]) that scores any wallet someone looks up and keeps the result.
 *
 * A callout IS the signal: it's when followers learned about the token, so `calloutPrice` is the
 * follower's real entry with zero simulation. GeckoTerminal supplies the true 24h trajectory; pump.fun's
 * own numbers only ever produce an upside-only WIN, never a manufactured rug.
 */

// Global pacer for ALL pump.fun frontend calls (callouts + positions + sol-price). One shared
// limiter across the whole run so we don't trip Cloudflare — ~50 req/min, backing off hard on 429/530.
const pumpLimiter = new RateLimiter(1200);

export async function pumpFetch(url: string): Promise<Response | null> {
  for (let attempt = 0; attempt < 6; attempt++) {
    await pumpLimiter.take();
    const res = await pumpFrontFetch(url, 15_000);
    if (!res) continue;
    if (res.ok) return res;
    if (res.status === 429 || res.status >= 500) {
      pumpLimiter.penalize(Math.min(30_000, 2000 * 2 ** attempt)); // 2s,4s,8s… whole-limiter cooldown
      continue;
    }
    return res; // hard non-retryable (e.g. 404) — let caller inspect status
  }
  return null; // exhausted retries → signal transient failure
}

export const LOOKBACK_DAYS = SCORING.lookbackDays;
const MAX_CALLOUTS = SCORING.lookbackMaxTokens;
export const DAY = 86400;

// pump.fun's EVM callouts live on Robinhood Chain (chainId 4663 = GeckoTerminal network "robinhood")
const EVM_NETWORK = "robinhood";
const isEvm = (mint: string) => mint.startsWith("0x");

export interface PumpCallout {
  calloutId: string;
  coinMint: string;
  createdAt: number;       // ms
  calloutPrice: number;    // SOL per token (entry)
  maxMultiplier: number;   // peak price ÷ callout price (all-time since callout)
  maxMultiplierAt: number; // ms, when the peak happened
  maxPriceSol: number;
  multiple: number;        // current price ÷ callout price (live)
  thesis: string | null;
}

// TokenResult plus audit flags: which source produced the trajectory, and the
// caller-book overlay that distinguishes a dumper from a caller who got rugged too.
export type Scored = TokenResult & {
  price_source?: "geckoterminal" | "gmgn" | "pumpfun";
  caller_book?: boolean;      // did we have the wallet's own position for this token
  caller_exited?: boolean;
  caller_pnl_usd?: number | null;
  caller_likely_lost?: boolean;
  held_through_rug?: boolean; // rugged AND the caller ate it too (victim, not perpetrator)
  venue?: "fomo" | "other";   // apes only: the app that placed the buy (by fee payer)
  caller_exit?: CallerExit;   // what the caller did with their own bag around the call (engine/exit.ts)
  linked_exit?: LinkedExit;   // a wallet the caller paid that bought before the call and sold into it (linked-wallets.ts)
  path_1m?: Array<number | null>; // first hour, minute by minute, vs the call price (engine/first-hour.ts)
};

/** A linked wallet's exit that counts as the caller's: bought before the call, sold into its buyers at a profit. */
export type LinkedExit = CallerExit & { wallet: string; how: LinkedWallet["how"]; sent_sol: number; sent_tx: string | null };
/** One linked wallet with its trades on the call's coin. Undefined list = not read this time (keep what was found). */
type LinkedView = LinkedWallet & { trades: WalletTrade[] };
/** A linked wallet's buy counts only if it came before the call (a minute of skew for post and trade racing). */
const LINKED_BUY_BEFORE_S = 60;

function linkedExitOf(r: Scored, linked: LinkedView[]): LinkedExit | undefined {
  for (const l of linked) {
    if (!r.entry_time || !l.trades.length) continue;
    const ex = callerExit(l.trades, r.entry_time, r);
    if (dumpedOnYou(ex.act) && ex.first_buy_s !== null && ex.first_buy_s <= LINKED_BUY_BEFORE_S)
      return { ...ex, wallet: l.wallet, how: l.how, sent_sol: Math.round(l.sol * 100) / 100, sent_tx: l.tx };
  }
  return undefined;
}

// One position (caller book) from pump.fun's own portfolio API — no Helius needed.
export interface PumpPosition {
  coinMint: string;
  isExited: boolean;
  amountHeld: number;
  amountBought: number;
  pnlPercentage: number | null;
  realizedPnlUsd: number | null;
  likelyLost: boolean;
  updatedAt: string | null;
}

export async function fetchPositions(wallet: string, mints: string[]): Promise<Map<string, PumpPosition>> {
  const map = new Map<string, PumpPosition>();
  // Chunk mints to keep the URL sane (~30 is fine in one shot, but be safe).
  for (let i = 0; i < mints.length; i += 40) {
    const chunk = mints.slice(i, i + 40);
    const qs = chunk.map((m) => `mints=${encodeURIComponent(m)}`).join("&");
    const url = `https://frontend-api-v3.pump.fun/user-positions/${wallet}?${qs}&updatesLimit=0`;
    try {
      const res = await pumpFetch(url);
      if (!res || !res.ok) continue;
      const data = await res.json() as { positions?: PumpPosition[] };
      for (const p of data.positions ?? []) map.set(p.coinMint, p);
    } catch {
      // caller book is best-effort; price-only labels still work without it
    }
  }
  return map;
}

const WSOL = "So11111111111111111111111111111111111111112";

/**
 * SOL in USD, from GeckoTerminal. pump.fun's /sol-price went behind a Cloudflare challenge (found 20 Oct 2026); it
 * answered null quietly, so every score in between saved its realized PnL in USD as null. pump.fun stays the fallback.
 */
export async function fetchSolPrice(): Promise<number | null> {
  try {
    const j = await gtJson<{ data?: { attributes?: { token_prices?: Record<string, string> } } }>(`/simple/networks/solana/token_price/${WSOL}`, { retries: 2, timeoutMs: 6000 });
    const px = Number(j.data?.attributes?.token_prices?.[WSOL]);
    if (px > 0) return px;
  } catch {}
  try {
    const res = await pumpFetch("https://frontend-api-v3.pump.fun/sol-price");
    if (!res || !res.ok) return null;
    return (await res.json() as { solPrice?: number }).solPrice ?? null;
  } catch { return null; }
}

/**
 * Caller-book-aware label. The finesse: when a called coin collapsed, split by what
 * the caller themselves did — cashed out at a profit (DUMP, perpetrator) vs held/lost
 * alongside followers (RUG, victim). Clean profit-taking on a coin that survived is
 * never penalised. Falls back to price-only labelFor when we have no position.
 */
function labelWithCaller(r: Scored, pos: PumpPosition | undefined, cfg: typeof SCORING, trades?: WalletTrade[], linked?: LinkedView[]): void {
  // The caller's own exit, timed against the call: the integrity read whenever their trades show the coin. Trades
  // not read this time (out of reach, or the walk ran out of time) keep the exit read before: on 26 Oct a re-grade
  // that reached 189 trades erased 16 timed "sold into you" calls and lifted a C to an A.
  if (trades && r.entry_time) {
    const exit = callerExit(trades, r.entry_time, r);
    if (exit.act !== "no_position") r.caller_exit = exit;
    else delete r.caller_exit;
  }
  // A wallet the caller paid selling into the call is the caller selling into it (unread this time: keep the last read).
  if (linked) {
    const lx = linkedExitOf(r, linked);
    if (lx) r.linked_exit = lx;
    else if (r.linked_exit && linked.some((l) => l.wallet === r.linked_exit!.wallet)) delete r.linked_exit;
  }
  const timed = r.caller_exit && dumpedOnYou(r.caller_exit.act) ? r.caller_exit : r.linked_exit ?? r.caller_exit;
  if (!pos) {
    r.label = labelFor(r, cfg);
    r.caller_book = false;
    if (timed) timedLabel(r, timed, cfg);
    return;
  }

  r.caller_book = true;
  r.caller_exited = pos.isExited;
  r.caller_pnl_usd = pos.realizedPnlUsd ?? null;
  r.caller_likely_lost = pos.likelyLost;

  const drop = r.max_drop_from_peak_24h;
  const collapsed = drop !== null && drop <= cfg.rug.dropFromPeak;            // ≤ -80%
  const midCollapse = drop !== null && drop <= cfg.dump.maxDrawdownAfterExit; // ≤ -50%
  const roi = pos.pnlPercentage !== null ? pos.pnlPercentage / 100 : null;
  const exitedProfit = pos.isExited && roi !== null && roi > cfg.dump.minWalletRoi;
  const ret = r.copy_return_24h ?? 0;

  // 1. Follower ended materially up → WIN, even if the caller took profit. Taking
  //    profit while your followers are also green is NOT dumping on them.
  if (ret >= cfg.win.minCopyReturn24h) { r.label = "WIN"; return; }

  // 2. Timed: the caller's trades say when and at what price they got out (engine/exit.ts).
  if (timed) { timedLabel(r, timed, cfg); return; }

  //    Untimed fallback: the caller cashed out into a ≥50% fall → DUMP. Caller won, follower lost.
  if ((collapsed || midCollapse) && exitedProfit) { r.label = "DUMP"; return; }

  // 3. Full collapse with no profitable caller exit → RUG. Flag whether the caller
  //    ate it too (held / likelyLost / exited at a loss) — victim, not perpetrator.
  if (collapsed) {
    r.label = "RUG";
    r.held_through_rug = pos.likelyLost || !pos.isExited || (roi !== null && roi <= 0);
    return;
  }

  // 4. No collapse: could-have-doubled counts as a win, else loss/flat.
  if ((r.copy_peak_multiple ?? 0) >= cfg.win.minPeakMultiple) r.label = "WIN";
  else if (ret < cfg.loss.maxCopyReturn24h) r.label = "LOSS";
  else r.label = "NEUTRAL";
}

/**
 * Label from the caller's timed exit. A follower who ended ≥+50% was not dumped on, whatever the caller did.
 * Otherwise: sold into the call's buyers (or out before followers ever had a window) is a DUMP; a collapse the
 * caller rode down is a RUG they lost with you; the rest is read off the follower's 24h return.
 */
function timedLabel(r: Scored, exit: CallerExit, cfg: typeof SCORING): void {
  setTimedLabel(r, exit, cfg);
  // Older records carry an explicit integrity flag that readers prefer over the label: keep them in step.
  (r as { dumped?: boolean }).dumped = r.label === "DUMP";
}

/**
 * Re-label a stored call from the caller's trades (the backfill). Returns false when the trades can't time it,
 * in which case the call keeps the label it has.
 */
export function relabelFromTrades(r: Scored, trades: WalletTrade[]): boolean {
  if (r.status !== "scored" || r.price_source !== "geckoterminal" || !r.entry_time) return false;
  const exit = callerExit(trades, r.entry_time, r);
  if (exit.act === "no_position") return false;
  r.caller_exit = exit;
  timedLabel(r, exit, SCORING);
  return true;
}

function setTimedLabel(r: Scored, exit: CallerExit, cfg: typeof SCORING): void {
  const ret = r.copy_return_24h ?? 0;
  const collapsed = r.max_drop_from_peak_24h != null && r.max_drop_from_peak_24h <= cfg.rug.dropFromPeak;
  r.held_through_rug = undefined;
  if (ret >= cfg.win.minCopyReturn24h) { r.label = "WIN"; return; }
  if (dumpedOnYou(exit.act)) { r.label = "DUMP"; return; }
  if (collapsed) {
    r.label = "RUG";
    r.held_through_rug = exit.act === "rode";
    return;
  }
  if ((r.copy_peak_multiple ?? 0) >= cfg.win.minPeakMultiple) r.label = "WIN";
  else if (ret < cfg.loss.maxCopyReturn24h) r.label = "LOSS";
  else r.label = "NEUTRAL";
}

// ── pump.fun callouts ─────────────────────────────────────────────────────────

/** One page with retry/backoff on rate-limit (429) and edge/5xx (530). Throws on hard failure. */
async function fetchCalloutPage(url: string): Promise<{ callouts?: PumpCallout[]; nextPageToken?: string | null }> {
  const res = await pumpFetch(url);
  if (res === null) throw new Error("callout API rate-limited after retries");
  if (!res.ok) throw new Error(`callout API ${res.status}`);
  return await res.json() as { callouts?: PumpCallout[]; nextPageToken?: string | null };
}

/**
 * Fetch a wallet's callouts. Distinguishes a genuine empty (200 with [] → the wallet is
 * not a caller) from a transient failure (rate-limit/5xx → THROWS, so main() skips it for
 * a re-run instead of silently branding a real caller "not a caller").
 */
/**
 * Callouts imported from outside pump.fun's API (wallet_facts `calls:<wallet>`, durable): since the 22 Oct 2026
 * Cloudflare challenge the callout list only reaches Karma as exports Pedro collects in his own browser session
 * (first: pumpfun_callouts_2026-10-26.xlsx, 21,106 callouts of 567 wallets; scripts/import-callouts.ts). The call
 * price is the export's market cap at the call over pump's 1B supply, in SOL at the import day's price.
 */
export interface ImportedCalls { v: 1; source: string; collected_at: string; callouts: PumpCallout[] }
export const IMPORTED_KEY = (wallet: string) => `calls:${wallet}`;

export async function importedCallouts(wallet: string): Promise<ImportedCalls | null> {
  const c = db();
  if (!c) return null;
  const { data } = await c.from("wallet_facts").select("v").eq("key", IMPORTED_KEY(wallet)).maybeSingle().then((r) => r, () => ({ data: null }));
  const v = data?.v as ImportedCalls | undefined;
  return v?.v === 1 && Array.isArray(v.callouts) ? v : null;
}

export async function fetchCallouts(wallet: string, since: number): Promise<PumpCallout[] & { fromPump?: boolean }> {
  // pump.fun's callout API ignores `offset` (returns the same page), so dedupe by mint and
  // stop as soon as a page adds nothing new — otherwise the same calls get multiplied per page.
  const byMint = new Map<string, PumpCallout>();
  // The Developer API pages with nextPageToken (the full 90 days); the old frontend ignored offset (latest 30 only).
  let token: string | null = null;
  let fromPump = true;
  for (let offset = 0; offset < 500; offset += 100) {
    const url = `https://frontend-api-v3.pump.fun/callout/list/${wallet}?limit=100&offset=${offset}&sortBy=TIMESTAMP&sortOrder=DESC${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`;
    let data: { callouts?: PumpCallout[]; nextPageToken?: string | null };
    try {
      data = await fetchCalloutPage(url);
    } catch (e) {
      if (offset === 0) {
        // pump.fun refused: the wallet's imported callouts, when an export carried it. Otherwise propagate, never
        // fake "no calls".
        const imported = await importedCallouts(wallet).catch(() => null);
        if (!imported) throw e;
        data = { callouts: imported.callouts };
        fromPump = false;
        offset = 500;
      } else break;                      // later page failed → keep what we have
    }
    const raw = data.callouts ?? [];
    let added = 0;
    for (const c of raw) {
      if (c.createdAt / 1000 < since || !(c.calloutPrice > 0)) continue;
      const prev = byMint.get(c.coinMint);
      if (!prev) { byMint.set(c.coinMint, c); added++; }        // one entry per coin…
      else if (c.createdAt < prev.createdAt) byMint.set(c.coinMint, c); // …keep the earliest call
    }
    // No new coins this page, page wasn't full, or we've run past the window → done.
    if (added === 0 || raw.length < 100 || raw[raw.length - 1].createdAt / 1000 < since) break;
    token = data.nextPageToken ?? null;
    await new Promise((r) => setTimeout(r, 350));
  }
  return Object.assign([...byMint.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_CALLOUTS), { fromPump: fromPump && byMint.size > 0 });
}

// ── EVM (Robinhood Chain) candles via GeckoTerminal ─────────────────────────────

type Row = [number, number, number, number, number, number];

async function evmCandles(mint: string, from: number, to: number, cache: KV): Promise<Candle[]> {
  const key = `rh-pool:${mint}`;
  let pool = await cache.get<string | null>(key);
  if (pool === undefined || pool === null) {
    try {
      const j = await gtJson<{ data?: Array<{ attributes?: { address?: string } }> }>(`/networks/${EVM_NETWORK}/tokens/${mint}/pools`);
      pool = j.data?.[0]?.attributes?.address ?? null;
    } catch (e) {
      if (e instanceof HttpError && [400, 401, 404].includes(e.status)) pool = null;
      else throw e;
    }
    await cache.set(key, pool, pool ? undefined : 3600);
  }
  if (!pool) return [];

  const before = Math.ceil(to / MINUTE_15.seconds) * MINUTE_15.seconds;
  const rkey = `rh-ohlcv:${pool}:${before}`;
  let rows = await cache.get<Row[]>(rkey);
  if (!rows) {
    try {
      const path = `/networks/${EVM_NETWORK}/pools/${pool}/ohlcv/minute` +
        `?aggregate=15&before_timestamp=${before}&limit=1000&currency=token&token=${mint}`;
      const j = await gtJson<{ data?: { attributes?: { ohlcv_list?: Row[] } } }>(path);
      rows = j.data?.attributes?.ohlcv_list ?? [];
    } catch (e) {
      if (e instanceof HttpError && [400, 401, 404].includes(e.status)) rows = [];
      else throw e;
    }
    await cache.set(rkey, rows, before < Math.floor(Date.now() / 1000) - 3600 ? undefined : 600);
  }
  return rows
    .map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v, res: MINUTE_15.seconds, pool: pool! }))
    .filter((c) => c.t + c.res > from && c.t < to)
    .sort((a, b) => a.t - b.t);
}

/** The call as pump.fun recorded it, before any price work: every result starts here. */
function seedResult(callout: PumpCallout, meta: { symbol: string | null; name: string | null; logoUrl?: string | null }): Scored {
  const callTime = Math.floor(callout.createdAt / 1000);
  return {
    mint: callout.coinMint,
    symbol: meta.symbol,
    name: meta.name,
    logo_url: meta.logoUrl ?? null,
    status: "incomplete",
    label: null,
    notes: [],
    entry_time: callTime,
    exit_time: null,
    first_buy_sig: null,
    last_sell_sig: null,
    n_buys: 0,
    n_sells: 0,
    sol_spent: 0,
    tokens_bought: 0,
    sol_received: 0,
    tokens_sold: 0,
    tokens_transferred_in: 0,
    tokens_transferred_out: 0,
    fraction_sold: null,
    fully_exited: false,
    tokens_held: 0,
    position_open: false,
    last_trade_time: null,
    last_trade_side: null,
    entry_price: callout.calloutPrice,
    exit_vwap: null,
    wallet_roi: null,
    wallet_realized_pnl_sol: null,
    entry_mcap_sol: null,
    pools: [],
    market_price_at_entry: callout.calloutPrice,
    price_1h: null,
    price_6h: null,
    price_24h: null,
    price_7d: null,
    peak_price_after_entry: callout.maxPriceSol || null,
    drawdown_after_exit: null,
    drawdown_window_partial: false,
    max_drop_from_peak_24h: null,
    copy_entry_price: callout.calloutPrice,
    copy_return_24h: null,
    copy_peak_multiple: callout.maxMultiplier || null,
    copy_return_follow_out: null,
    price_source: "pumpfun",
  };
}

/** The wallet's own position on the coin, from pump.fun's portfolio API: display fields only, labels read it later. */
function overlayCallerBook(r: Scored, pos: PumpPosition | undefined, solPrice: number | null): void {
  if (!pos) return;
  r.tokens_held = pos.amountHeld ?? 0;
  r.fully_exited = pos.isExited;
  r.position_open = !pos.isExited && (pos.amountHeld ?? 0) > 0;
  r.fraction_sold = pos.amountBought > 0
    ? Math.min(1, Math.max(0, 1 - (pos.amountHeld ?? 0) / pos.amountBought))
    : pos.isExited ? 1 : null;
  r.wallet_roi = pos.pnlPercentage !== null ? pos.pnlPercentage / 100 : null;
  r.wallet_realized_pnl_sol = pos.realizedPnlUsd !== null && solPrice
    ? pos.realizedPnlUsd / solPrice
    : null;
  if (pos.updatedAt) r.last_trade_time = Math.floor(new Date(pos.updatedAt).getTime() / 1000);
}

// ── apes as calls ────────────────────────────────────────────────────────────────

/**
 * On social trading apps (Fomo and the like) every buy is pushed to followers who copy it, so for a wallet with no
 * pump.fun callouts its own buys ARE its calls. Each coin's first buy becomes one call at that moment, priced and
 * labelled exactly like a callout (the wallet's own position still tells a dump from a shared loss).
 *
 * Source: the wallet's swaps on chain (fetchWalletTrades), paged back until the lookback or the page cap.
 * A coin whose earliest trade in view is a sell was entered before the window: its entry is unknown, so it's skipped.
 */
const APE_PAGES = 8;
const APE_MAX_SETTLED = 30;
const APE_MAX_OPEN = 8;
/**
 * The caller's trades, newest first: 5 pages (1,000 trades, ~6 s at pump.fun's pace) keeps a live look fast.
 * Calls older than the trades reached keep their untimed label (see tradesFor).
 */
const CALLER_TRADE_PAGES = 5;
/** Calls priced at once in a scoring run (see scoreCallouts). */
const PRICE_CONCURRENCY = Number(process.env.KARMA_PRICE_CONCURRENCY ?? 3);
/** How long a live look keeps its round setup (caller book, trades, linked wallets) for the next round. */
const SETUP_TTL_S = 15 * 60;
type SetupRow = {
  mints: string;
  positions: Array<[string, PumpPosition]>;
  trades: PumpTrade[] | null;
  reach: number | null;
  link: { linked: LinkedWallet[]; trades: Array<[string, Array<[string, WalletTrade[]]>]> } | null;
  solPrice: number | null;
};
/** Settled calls missing a first-hour path get one per look, up to this many (one GeckoTerminal request each). */
const PATHS_PER_LOOK = 12;

type PumpTrade = WalletTrade & { tx?: string };

/**
 * The wallet's trades, newest first, read from the chain (sources/onchain-trades.ts): pump.fun's user-trades feed went
 * behind a Cloudflare challenge on 22 Oct 2026, and only ever saw pump coins. `pages` keeps its old meaning, ~200
 * trades each. Inside a live round the walk stops before the budget ends and the next round resumes it; `reach` is
 * the time the trades are complete from (`since` once the walk got there).
 */
export async function fetchWalletTrades(wallet: string, since: number, pages = APE_PAGES, cache: KV = new MemoryCache(), maxMints?: number): Promise<PumpTrade[] & { reach: number }> {
  const got = await onchainTrades(wallet, since, cache, { solUsd: await fetchSolPrice(), maxTrades: pages * 200, maxMints });
  return Object.assign(got.trades, { reach: got.reach });
}

/** Trades grouped by coin, for timing each call's exit. */
export function tradesByMint(trades: WalletTrade[]): Map<string, WalletTrade[]> {
  const m = new Map<string, WalletTrade[]>();
  for (const t of trades) m.set(t.mint, [...(m.get(t.mint) ?? []), t]);
  return m;
}

/**
 * Fomo sponsors its users' gas: every trade placed in the app is paid for by this relayer, so it is the fee payer
 * (first account) of the transaction. Measured 2026-10-13: ~8 trades/s, 14 distinct traders in a 15-tx sample,
 * routed through Jupiter, DFlow and Fomo's own program. A buy it paid for is a buy pushed to Fomo followers.
 */
export const FOMO_RELAYER = "AgmLJBMDCqWynYnQiPCuj9ewsNNsBJXyzoUhD9LJzN51";

/**
 * Which platform placed each buy (sources/terminals.ts: relayer, fee wallet, router, or an own-built bot), one cached
 * getTransaction per call. Fomo is kept as the card's venue; every platform goes into the wallet's platform memory.
 */
async function venuesOf(wallet: string, sigs: Map<string, string>, at: Map<string, number>, cache: KV): Promise<Map<string, "fomo" | "other">> {
  const out = new Map<string, "fomo" | "other">();
  if (!sigs.size) return out;
  const rpc = SolanaRpc.fromEnv(cache);
  await Promise.all(
    [...sigs].map(async ([mint, sig]) => {
      const p = await terminalOf(rpc, sig, cache, wallet).catch(() => null);
      if (p) out.set(mint, p.id === "fomo" ? "fomo" : "other");
    }),
  );
  await trackPlatforms(rpc, cache, [...sigs].map(([mint, sig]) => ({ wallet, sig, at: at.get(mint) ?? 0, context: "buy" as const }))).catch(() => 0);
  return out;
}

/**
 * The wallet's own book per coin, rebuilt from its trades: pump.fun's position API only knows pump.fun accounts,
 * and a wallet trading from another app has none. Same shape, so the dump-vs-victim labelling is unchanged.
 * Realized PnL counts the share of the bag sold: sale proceeds against that share of the cost.
 */
export function positionsFromTrades(trades: PumpTrade[]): Map<string, PumpPosition> {
  const book = new Map<string, { bought: number; sold: number; cost: number; proceeds: number; last: string }>();
  for (const t of trades) {
    const b = book.get(t.mint) ?? { bought: 0, sold: 0, cost: 0, proceeds: 0, last: t.timestamp };
    const qty = Number(t.baseAmount ?? 0);
    const usd = Number(t.amountUsd ?? 0);
    if (t.isBuy) { b.bought += qty; b.cost += usd; } else { b.sold += qty; b.proceeds += usd; }
    if (t.timestamp > b.last) b.last = t.timestamp;
    book.set(t.mint, b);
  }
  const out = new Map<string, PumpPosition>();
  for (const [mint, b] of book) {
    if (b.bought <= 0 || b.cost <= 0) continue;
    const frac = Math.min(1, b.sold / b.bought);
    const basis = b.cost * frac;
    out.set(mint, {
      coinMint: mint,
      isExited: frac >= 0.9,
      amountHeld: Math.max(0, b.bought - b.sold),
      amountBought: b.bought,
      pnlPercentage: basis > 0 ? (b.proceeds / basis - 1) * 100 : null,
      realizedPnlUsd: basis > 0 ? b.proceeds - basis : 0,
      likelyLost: false,
      updatedAt: b.last,
    });
  }
  return out;
}

/** Coins this wallet launched (pump.fun and the launchpads it indexes): a dev buying its own coin isn't an ape. */
export async function ownLaunches(wallet: string): Promise<Set<string>> {
  const got = await creatorCoins(wallet, pumpFetch, 4);
  return new Set((got?.coins ?? []).map((c) => c.mint));
}

export async function fetchApeCalls(wallet: string, since: number, now: number, cache: KV): Promise<{ calls: PumpCallout[]; positions: Map<string, PumpPosition>; venues: Map<string, "fomo" | "other">; trades: PumpTrade[] & { reach: number } }> {
  // Enough coins for the grade's 30 settled + 8 open, with room for own launches and coins first seen on a sell.
  const trades = await fetchWalletTrades(wallet, since, APE_PAGES, cache, APE_MAX_SETTLED + APE_MAX_OPEN + 12);

  // A dev buying its own launch isn't calling it to anyone: that's Dev Karma's to grade, not an ape.
  const launched = await ownLaunches(wallet);
  const first = new Map<string, PumpTrade>();
  for (const t of trades.sort((a, b) => +new Date(a.timestamp) - +new Date(b.timestamp))) {
    if (!first.has(t.mint)) first.set(t.mint, t);
  }
  const entries = [...first.values()]
    .filter((t) => t.isBuy && !launched.has(t.mint))
    .map((t) => ({ mint: t.mint, at: Math.floor(new Date(t.timestamp).getTime() / 1000), tx: t.tx }))
    .filter((e) => e.at >= since)
    .sort((a, b) => b.at - a.at);
  const settled = entries.filter((e) => e.at + DAY <= now).slice(0, APE_MAX_SETTLED);
  const open = entries.filter((e) => e.at + DAY > now).slice(0, APE_MAX_OPEN);
  // calloutPrice 0: the entry comes from the indexer's price at the buy, never a fallback.
  const calls = [...open, ...settled].map((e) => ({
    calloutId: `ape:${e.mint}`,
    coinMint: e.mint,
    createdAt: e.at * 1000,
    calloutPrice: 0,
    maxMultiplier: 0,
    maxMultiplierAt: 0,
    maxPriceSol: 0,
    multiple: 0,
    thesis: null,
  }));
  const sigs = new Map([...open, ...settled].filter((e) => e.tx).map((e) => [e.mint, e.tx!]));
  const at = new Map([...open, ...settled].map((e) => [e.mint, e.at]));
  return { calls, positions: positionsFromTrades(trades), venues: await venuesOf(wallet, sigs, at, cache), trades };
}

// ── evaluate one callout ────────────────────────────────────────────────────────

export async function evaluateCallout(
  callout: PumpCallout,
  pos: PumpPosition | undefined,
  solPrice: number | null,
  cache: KV,
  now: number,
  trades?: WalletTrade[],
  linked?: LinkedView[],
): Promise<Scored> {
  const cfg = SCORING;
  const callTime = Math.floor(callout.createdAt / 1000);
  const evm = isEvm(callout.coinMint);
  const meta = evm
    ? { symbol: null as string | null, name: null as string | null, pools: [] as Array<{ address: string }> }
    : await getTokenMeta(callout.coinMint, cache);

  const r = seedResult(callout, meta);

  // Too fresh to have a settled outcome.
  if (callTime + DAY > now) {
    r.status = "incomplete";
    r.notes.push("called < 24h ago, outcome not settled");
    return r;
  }

  // ── PRIMARY: a true 24h window from an indexer. This is the ONLY basis for a full
  //    label set (WIN/LOSS/NEUTRAL/DUMP/RUG). pump.fun's lifetime `multiple` is NOT used
  //    to manufacture rugs — an eventually-dead coin ≠ a coin that hurt the 24h follower.
  const rangeEnd = Math.min(now, callTime + DAY + 3600);
  const coverage: Array<[number, number]> = [[callTime - 900, rangeEnd]];
  let candles: Candle[] = [];

  try {
    if (evm) {
      candles = await evmCandles(callout.coinMint, callTime - 900, rangeEnd, cache);
    } else if (meta.pools.length) {
      for (const pool of meta.pools.slice(0, cfg.maxPoolsPerToken)) {
        // One retry: GMGN stands behind GeckoTerminal now, so a keyless 429 moves on rather than backing off.
        // A bulk re-grade from one IP gets nothing but 429s from the keyless tier: no retry there (GT_RETRIES).
        candles.push(...(await getCandles(pool.address, callout.coinMint, MINUTE_15, callTime - 900, rangeEnd, cache, 4, "token", Number(process.env.GT_RETRIES ?? 1))));
        r.pools.push(pool.address);
        // One pool already spanning entry → +24h settles the call; the next pool would be a wasted request
        // against GeckoTerminal's ~28/min, the floor on every scan.
        const s = new PriceSeries(candles, coverage);
        if (s.priceAt(callTime) !== null && s.priceAt(callTime + DAY) !== null) break;
      }
    }
  } catch (e) {
    // Out of time is not "no price": let the live route keep it unsettled so the next look prices it.
    if (e instanceof DeadlineError) throw e;
    // indexer hiccup — fall through to the pump.fun upside-only path
  }

  // GeckoTerminal couldn't span the day (its keyless limit refuses most calls from shared IPs, measured 26 Oct 2026):
  // GMGN's 15-minute candles, one call for the 100 buckets from the one before the call to +24h45m (GMGN returns the
  // newest 100 of a window, so the window is cut to fit). GMGN prices in USD, the grade in SOL: converted at
  // today's SOL price, which leaves every ratio the grade uses exact.
  let source: "geckoterminal" | "gmgn" = "geckoterminal";
  if (!evm && solPrice && !(candles.length && new PriceSeries(candles, coverage).priceAt(callTime + DAY) !== null)) {
    const start = callTime - (callTime % 900) - 900;
    const g = await gmgnKline(callout.coinMint, start, start + 99 * 900, "15m", cache).catch(() => []);
    if (g.length) {
      candles = g.map((c) => ({ t: c.t, o: c.o / solPrice, h: c.h / solPrice, l: c.l / solPrice, c: c.c / solPrice, v: c.v, res: 900, pool: "gmgn" }));
      source = "gmgn";
    }
  }

  let gecko24h = false;
  if (candles.length) {
    const series = new PriceSeries(candles, coverage);
    const entry = series.priceAt(callTime) ?? callout.calloutPrice;
    const price24h = series.priceAt(callTime + DAY);
    if (price24h !== null && entry > 0) {
      r.market_price_at_entry = entry;
      r.price_1h = series.priceAt(callTime + 3600);
      r.price_6h = series.priceAt(callTime + 6 * 3600);
      r.price_24h = price24h;
      r.copy_return_24h = price24h / entry - 1;
      r.max_drop_from_peak_24h = series.maxDropFromPeak(callTime, Math.min(now, callTime + DAY));
      const peak = series.maxIn(callTime, Math.min(now, callTime + DAY));
      r.peak_price_after_entry = peak;
      r.copy_peak_multiple = peak !== null && entry > 0 ? peak / entry : r.copy_peak_multiple;
      r.notes.push(source === "gmgn" ? "24h trajectory from GMGN" : "24h trajectory from GeckoTerminal");
      r.price_source = source;
      r.status = "scored";
      gecko24h = true;
      // The first hour at minute resolution, for the call timeline. Best effort: a miss never blocks the label.
      // Not in a bulk re-grade (KARMA_BATCH): it would double the calls, and the grade doesn't use it.
      const pool = source === "gmgn" || process.env.KARMA_BATCH === "1" ? null : (candles.find((c) => c.t <= callTime + 3600)?.pool ?? r.pools[0]);
      if (pool) r.path_1m = (await firstHourPath(pool, callout.coinMint, callTime, entry, cache).catch(() => null)) ?? undefined;
    }
  }

  // ── CALLER BOOK: overlay the wallet's own position (display + DUMP detection) ───
  overlayCallerBook(r, pos, solPrice);

  if (gecko24h) {
    labelWithCaller(r, pos, cfg, trades, linked);
    if (r.held_through_rug) r.notes.push("caller held/lost through the rug — victim, not dumper");
    return r;
  }

  // ── pump.fun-only (no true 24h price): UPSIDE-ONLY. maxMultiplierAt tells us whether
  //    the ≥2x peak landed inside 24h — an honest WIN (the follower could have doubled).
  //    We never manufacture a RUG/DUMP from lifetime data, so everything else is left
  //    unscored (excluded from the grade), not branded a rug.
  const peakWithin24h = callout.maxMultiplierAt > 0 && callout.maxMultiplierAt / 1000 <= callTime + DAY;
  if ((callout.maxMultiplier ?? 0) >= cfg.win.minPeakMultiple && peakWithin24h) {
    r.copy_peak_multiple = callout.maxMultiplier;
    r.copy_return_24h = null;        // unmeasured; the ≥2x-in-24h peak alone qualifies
    r.max_drop_from_peak_24h = null; // never use lifetime drawdown
    r.price_source = "pumpfun";
    r.status = "scored";
    r.label = "WIN";
    r.notes.push("pump.fun upside: peaked ≥2x within 24h of callout (24h return unmeasured)");
    return r;
  }

  r.status = "no_price_data";
  r.notes.push("no true 24h price; pump.fun lifetime numbers excluded from grading");
  return r;
}


// ── one wallet, end to end ──────────────────────────────────────────────────────

/** Marks a call the live route ran out of time on; the next round prices it. */
export const UNPRICED_NOTE = "not evaluated yet, picked up on the next look";

/** Bump SCORING.version whenever the model changes so prior-model reports get re-scored. */
export const CALLOUT_MODEL = SCORING.version + "-callout-24h";

export interface CallerReport {
  handle: string | null;
  wallet: string;
  computed_at: number;
  config_version: string;
  scan: Record<string, number | string>;
  score: ReturnType<typeof aggregate>;
  tokens: Scored[];
  trust?: TrustBreakdown & { model: string; priors_version: string; as_of: number };
  [k: string]: unknown;
}

export interface ScoreOptions {
  handle?: string | null;
  /** The wallet's previous calls: pump.fun only serves the latest 30, so this is the only memory of older ones. */
  prior?: Scored[];
  cache: KV;
  now?: number;
  solPrice?: number | null;
  /**
   * Live mode: a call that can't be evaluated this run (time budget, indexer hiccup) keeps its prior result,
   * or goes in as unsettled so the next visit picks it up. Strict mode (the sweep) throws instead, so a
   * half-scored wallet is never written.
   */
  partial?: boolean;
  /** Reuse prior settled calls instead of re-pricing them (live mode: a repeat look only prices new calls). */
  reuseSettled?: boolean;
  log?: (line: string) => void;
  /** The prior report was built from pump.fun's Developer API (a callrep24: row): what carries over from it stays live data. */
  priorLive?: boolean;
  /** Kind of the prior report's calls; prior calls of the other kind are dropped. */
  priorKind?: "callouts" | "apes";
  /** Never fall back to apes (the caller sweep: the board is callers only). */
  callsOnly?: boolean;
  /** The identity already on file: kept when pump.fun's profile can't be read this run. */
  priorIdentity?: PumpIdentity | null;
}

/** pump.fun's callout list couldn't be read for a wallet whose stored report is callouts: keep that report as it is. */
export class CalloutsUnavailable extends Error {}

/**
 * Score one wallet from its callouts. Throws when the callout list itself can't be fetched: a transient
 * failure must never be recorded as "not a caller".
 */
export async function scoreCallouts(wallet: string, opts: ScoreOptions): Promise<CallerReport> {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const since = now - LOOKBACK_DAYS * DAY;
  const log = opts.log ?? (() => {});
  const handle = opts.handle ?? null;

  // pump.fun's callout API refusing us (403 from 23 Oct 2026) can't say "not a caller". A wallet with callouts on
  // file throws, so its stored report stays as it is; any other wallet is graded on its own buys from the chain.
  let calloutsUnread = false;
  const pumpCallouts = await fetchCallouts(wallet, since).catch((e: Error) => {
    if (opts.callsOnly || ((opts.priorKind ?? "callouts") === "callouts" && opts.prior?.length)) throw new CalloutsUnavailable(e.message);
    log(`  callout list unavailable (${e.message}): grading own buys on chain`);
    calloutsUnread = true;
    return [] as PumpCallout[];
  });
  log(`  ${pumpCallouts.length} callouts in last ${LOOKBACK_DAYS}d`);
  // No public callouts: grade the wallet's own buys instead (see fetchApeCalls). A wallet that ever posts a
  // callout is graded on those alone, so the two kinds never mix in one report.
  const kind: "callouts" | "apes" = pumpCallouts.length || opts.callsOnly ? "callouts" : "apes";
  const apes = kind === "apes" ? await fetchApeCalls(wallet, since, now, opts.cache) : null;
  const callouts = apes ? apes.calls : pumpCallouts;
  if (kind === "apes") log(`  no callouts: ${callouts.length} apes graded as calls`);

  // Never carry calls of the other kind forward (a wallet that started posting callouts drops its apes).
  const priorKind = opts.priorKind ?? "callouts";
  const prior = (priorKind === kind ? opts.prior ?? [] : []).filter((t) => (t.entry_time ?? 0) >= since);
  const priorByMint = new Map(prior.map((t) => [t.mint, t]));
  const tokens: Scored[] = [];
  // Read from pump.fun now (Developer API, stored under callrep24:, caller-store.ts): its callouts, its caller book, or
  // calls carried over from a report that was.
  let pumpLive = !!opts.priorLive || !!(pumpCallouts as { fromPump?: boolean }).fromPump;

  if (callouts.length) {
    // The setup a round needs before pricing (caller book, the caller's trades, wallets it paid, SOL price) took ~20 s
    // of every 50 s round, measured 30 Oct 2026. A live look's rounds come minutes apart, so the first round keeps it
    // for SETUP_TTL_S (wallet_facts `wsetup:`, an expiring row: the caller book is pump.fun API data, kept far inside
    // the 24h its terms allow) and the rest go straight to pricing.
    const setupKey = `wsetup:${wallet}`;
    const cached = opts.reuseSettled && !apes ? await opts.cache.get<SetupRow>(setupKey).catch(() => undefined) : undefined;
    let positions: Map<string, PumpPosition>;
    let trades: (PumpTrade[] & { reach: number }) | null;
    let link: { linked: LinkedWallet[]; trades: Map<string, Map<string, WalletTrade[]>> } | null;
    let solPrice: number | null;
    const solCalls = callouts.filter((c) => !isEvm(c.coinMint)).map((c) => ({ mint: c.coinMint, at: Math.floor(c.createdAt / 1000) }));
    if (cached && cached.mints === callouts.map((c) => c.coinMint).join(",")) {
      positions = new Map(cached.positions);
      trades = cached.trades ? Object.assign(cached.trades, { reach: cached.reach ?? Infinity }) : null;
      link = cached.link ? { linked: cached.link.linked, trades: new Map(cached.link.trades.map(([w, m]) => [w, new Map(m)])) } : null;
      solPrice = opts.solPrice !== undefined ? opts.solPrice : cached.solPrice;
      log(`  setup from the last round (caller book ${positions.size}, trades ${trades ? trades.length : "unavailable"}, linked ${link?.linked.length ?? "-"})`);
    } else {
      positions = apes ? apes.positions : await fetchPositions(wallet, callouts.map((c) => c.coinMint));
      log(`  caller book ${positions.size}/${callouts.length}`);
      // The caller's trades time each exit against its call. Best effort: without them the untimed rule labels.
      trades = apes
        ? apes.trades
        : await (process.env.KARMA_BATCH === "1"
            // A bulk re-grade has no round budget, and a busy wallet's 90 days took up to 7 minutes to walk (26 Oct):
            // the walk gets its own (the trade log is durable, so the next look carries on from where it stopped).
            ? withBudget(Number(process.env.KARMA_TRADES_MS ?? 90_000), () => fetchWalletTrades(wallet, since - DAY, CALLER_TRADE_PAGES, opts.cache)).then((r) => r.value)
            : fetchWalletTrades(wallet, since - DAY, CALLER_TRADE_PAGES, opts.cache)
          ).catch(() => null);
      log(`  caller trades ${trades ? trades.length : "unavailable"}`);
      solPrice = opts.solPrice !== undefined ? opts.solPrice : await fetchSolPrice();
      // Wallets the caller paid, and what they did on the called coins: a sale from one counts as the caller's.
      link = process.env.KARMA_LINKED === "0" || !solCalls.length
        ? null
        : await linkedFor(wallet, since - DAY, solCalls, opts.cache, Number(process.env.KARMA_LINKED_MS ?? (process.env.KARMA_BATCH === "1" ? 60_000 : 15_000)), solPrice).catch(() => null);
      if (link) log(`  linked wallets ${link.linked.length}${link.linked.length ? ` (${link.linked.map((l) => `${l.wallet.slice(0, 4)} ${l.how}${l.sol ? ` ${l.sol.toFixed(1)} SOL` : ""}`).join(", ")})` : ""}`);
      if (opts.reuseSettled && !apes) {
        const row: SetupRow = {
          mints: callouts.map((c) => c.coinMint).join(","),
          positions: [...positions],
          trades: trades ? [...trades] : null,
          reach: trades && Number.isFinite(trades.reach) ? trades.reach : null,
          link: link ? { linked: link.linked, trades: [...link.trades].map(([w, m]) => [w, [...m]]) } : null,
          solPrice,
        };
        await opts.cache.set(setupKey, row, SETUP_TTL_S).catch(() => undefined);
      }
    }
    if (!apes && positions.size) pumpLive = true;
    const byMint = trades ? tradesByMint(trades) : null;
    // A call older than the oldest trade we reached can't be timed: unknown, never "didn't buy".
    const reach = trades ? trades.reach : Infinity;
    const tradesFor = (c: PumpCallout) =>
      byMint && c.createdAt / 1000 - 3600 >= reach ? byMint.get(c.coinMint) ?? [] : byMint?.get(c.coinMint);
    const linkedFor_ = (c: PumpCallout): LinkedView[] | undefined => {
      if (!link) return undefined;
      const read = link.linked.filter((l) => link.trades.get(l.wallet)?.has(c.coinMint));
      if (read.length < link.linked.length && !read.length) return undefined;
      return read.map((l) => ({ ...l, trades: link.trades.get(l.wallet)!.get(c.coinMint)! }));
    };
    let pathsFilled = 0;
    const one = async (c: PumpCallout, i: number): Promise<Scored> => {
      // A settled call's 24h window never changes: reuse its prices, refresh only the caller's position.
      const kept = opts.reuseSettled ? priorByMint.get(c.coinMint) : undefined;
      if (kept && kept.status === "scored" && kept.entry_time === Math.floor(c.createdAt / 1000)) {
        const r: Scored = structuredClone(kept);
        // Settled before minute paths existed: fill a few per look (newest first), for the call timeline.
        if (r.price_source === "geckoterminal" && !r.path_1m && r.pools?.[0] && pathsFilled < PATHS_PER_LOOK && r.entry_time) {
          pathsFilled++;
          const entry = r.market_price_at_entry ?? r.entry_price ?? 0;
          r.path_1m = (await firstHourPath(r.pools[0], r.mint, r.entry_time, entry, opts.cache).catch(() => null)) ?? undefined;
        }
        // GMGN-priced calls carry the same 24h read (evaluateCallout labels them fresh), so they're re-labelled too.
        if (r.price_source === "geckoterminal" || r.price_source === "gmgn") {
          overlayCallerBook(r, positions.get(c.coinMint), solPrice);
          r.held_through_rug = undefined;
          labelWithCaller(r, positions.get(c.coinMint), SCORING, tradesFor(c), linkedFor_(c));
        }
        return r;
      }
      const t0 = Date.now();
      try {
        const res = await evaluateCallout(c, positions.get(c.coinMint), solPrice, opts.cache, now, tradesFor(c), linkedFor_(c));
        log(`  [${String(i + 1).padStart(2)}/${callouts.length}] ${(res.symbol ?? res.mint.slice(0, 6)).padEnd(10)} ${res.status === "scored" ? res.label : res.status} via ${res.price_source ?? "-"} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        return res;
      } catch (e) {
        log(`  [${String(i + 1).padStart(2)}/${callouts.length}] ${c.coinMint.slice(0, 6).padEnd(10)} FAILED after ${((Date.now() - t0) / 1000).toFixed(1)}s: ${(e as Error).name} ${(e as Error).message}`.slice(0, 220));
        if (!opts.partial) throw e;
        const prev = priorByMint.get(c.coinMint);
        const r = prev ?? seedResult(c, { symbol: null, name: null });
        if (!prev) r.notes.push(UNPRICED_NOTE);
        return r;
      }
    };
    // PRICE_CONCURRENCY calls at a time, newest first: GeckoTerminal and GMGN are separate limits, and a call waiting
    // on one no longer holds up the others. Results keep the callout order.
    const out: Scored[] = new Array(callouts.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(PRICE_CONCURRENCY, callouts.length) }, async () => {
      while (next < callouts.length) {
        const i = next++;
        out[i] = await one(callouts[i], i);
      }
    }));
    tokens.push(...out);
  }

  // Carry forward every earlier call still inside the lookback window.
  const seen = new Set(tokens.map((t) => t.mint));
  let carried = 0;
  for (const t of prior) {
    if (seen.has(t.mint)) continue;
    tokens.push(t);
    seen.add(t.mint);
    carried++;
  }
  if (carried) log(`  + ${carried} earlier calls carried forward`);
  if (apes) for (const t of tokens) t.venue = apes.venues.get(t.mint) ?? t.venue;
  // Traders: their buy and their sell both go out to copiers, so grade what copying them in and out did.
  if (apes) {
    const by = tradesByMint(apes.trades);
    for (const t of tokens) {
      if (t.status !== "scored" || !by.has(t.mint)) continue;
      const entry = t.market_price_at_entry ?? t.entry_price;
      t.trade_copy = tradeCopy(by.get(t.mint)!, entry && t.price_24h != null ? t.price_24h / entry : null);
    }
  }
  const onFomo = tokens.filter((t) => t.venue === "fomo").length;

  const score = aggregate(wallet, tokens, 0, SCORING, now);
  // Who it is: the pump.fun profile (X handle linked through pump.fun's own sign-in, avatar, followers), read on
  // every scoring so a re-score never loses the face the card shows.
  const identity = (await fetchPumpProfile(wallet, opts.priorIdentity ?? null).catch(() => null)) ?? opts.priorIdentity ?? null;
  const report: CallerReport = {
    handle: handle ?? identity?.x_username ?? null, wallet,
    ...(identity ? { identity } : {}), computed_at: now, config_version: CALLOUT_MODEL,
    kind,
    ...(apes && onFomo ? { venue: "fomo" } : {}),
    scan: {
      source: kind === "apes" ? "on-chain trades (first buy of each coin as a call) + GeckoTerminal enrichment" : "pump.fun callouts + GeckoTerminal enrichment",
      kind,
      ...(apes ? { on_fomo: onFomo } : {}),
      ...(calloutsUnread ? { callouts_unread: 1 } : {}),
      ...(pumpLive ? { pump_live: 1 } : {}),
      callouts: callouts.length,
      scored: tokens.filter((t) => t.status === "scored").length,
      from_pumpfun: tokens.filter((t) => t.price_source === "pumpfun" && t.status === "scored").length,
      from_geckoterminal: tokens.filter((t) => t.price_source === "geckoterminal" && t.status === "scored").length,
      incomplete: tokens.filter((t) => t.status === "incomplete").length,
      no_price_data: tokens.filter((t) => t.status === "no_price_data").length,
      caller_book: tokens.filter((t) => t.caller_book).length,
      dumped_before_rug: tokens.filter((t) => t.label === "DUMP").length,
      held_through_rug: tokens.filter((t) => t.held_through_rug).length,
      exit_timed: tokens.filter((t) => t.caller_exit).length,
      linked_dumps: tokens.filter((t) => t.linked_exit).length,
    },
    score: tokens.length ? score : { ...score, verdict: "No public pump.fun callouts and no pump.fun buys to grade." },
    tokens,
  };
  return applyTrust(report);
}

/**
 * The trust model on top of a report, in place. Below the call floor there is nothing honest to grade,
 * so the report carries no trust block. The pre-v3 score is kept once under score.legacy_v2 (audit trail).
 */
type TrustTok = { notes?: string[]; price_source?: string; mint: string; status: string; entry_time?: number | null; label?: string | null; dumped?: boolean; rugged?: boolean; max_drop_from_peak_24h?: number | null; copy_peak_multiple?: number | null; copy_return_24h?: number | null };

/** Settled calls without a real 24h read past this share: no letter yet. Unread calls (UNPRICED_NOTE) and calls scored
 *  on pump.fun's lifetime numbers (upside only: a 2x peak is a WIN, a loss is never seen) both count. Candles fail
 *  mostly on small coins that died, so a letter from the rest flatters: on 26 Oct, with GMGN off and GeckoTerminal
 *  refusing, a C caller (44) graded from scratch read A 78 to S 100, 15 of its 20 graded calls upside-only. */
export const PENDING_UNPRICED_SHARE = 0.25;

export function applyTrust<T extends object>(report: T): T {
  const d = report as unknown as { computed_at: number; config_version: string; tokens: TrustTok[]; score?: Record<string, unknown>; trust?: unknown; pending?: { unpriced: number; settled: number } };
  const toks = d.tokens ?? [];
  const unpriced = toks.filter((x) => x.status !== "scored" && (x.notes ?? []).includes(UNPRICED_NOTE) && (x.entry_time ?? Infinity) <= d.computed_at - 86400).length;
  const upsideOnly = toks.filter((x) => x.status === "scored" && x.price_source === "pumpfun").length;
  const settled = toks.filter((x) => x.status === "scored").length + unpriced;
  delete d.pending;
  const t = scoredTrust(toks);
  // Only a good letter is held back: the missing reads can only flatter, so a D or F stands (if anything it's generous).
  if (t && unpriced + upsideOnly > settled * PENDING_UNPRICED_SHARE && !["D", "F"].includes(t.grade)) {
    delete d.trust;
    d.pending = { unpriced: unpriced + upsideOnly, settled };
    return report;
  }
  if (!t) {
    delete d.trust;
    return report;
  }
  const s = (d.score ?? {}) as Record<string, unknown>;
  const legacy = s.legacy_v2 ?? {
    model: s.model ?? "callout-v1",
    karma_score: s.karma_score ?? null,
    grade: s.grade ?? null,
    title: s.title ?? null,
    config_version: d.config_version,
  };
  const trader = isTraderRecord((d.tokens ?? []).filter((x) => (x as { status?: string }).status === "scored") as Array<{ trade_copy?: number | null }>);
  d.trust = { ...t, model: trader ? "trust-trader" : "trust-v5", priors_version: trader ? TRUST_TRADER.version : TRUST_V5.version, as_of: d.computed_at };
  d.score = {
    ...s,
    legacy_v2: legacy,
    karma_score: t.karma,
    grade: t.grade,
    title: t.title,
    unproven: false,
    confidence: t.confidence,
    verdict: t.verdict,
    model: "trust-v5",
  };
  d.config_version = String(d.config_version ?? "v1-defaults").replace(/-trust-v\d+$/, "") + "-trust-v5";
  return report;
}

/** A caller posts new calls all the time; a wallet with none rarely starts. */
const FRESH_CALLER_S = 6 * 3600;
const FRESH_NON_CALLER_S = 24 * 3600;

/**
 * Does this report need a re-score? Stale when it's old, on an older model, or holds calls that were too
 * fresh to settle when it was written and have settled since (new information waiting either way).
 */
export function needsRescore(r: { computed_at: number; config_version?: string; kind?: string; scan?: Record<string, unknown>; tokens?: Array<{ status: string; entry_time?: number | null; notes?: string[] }> } | null, now = Math.floor(Date.now() / 1000)): boolean {
  if (!r) return true;
  if (typeof r.config_version !== "string" || !r.config_version.includes("callout-24h")) return true;
  // Graded under an older trust model (before the v5 two-axis grade): re-grade.
  if (r.config_version.includes("-trust-v") && !r.config_version.endsWith("-trust-v5")) return true;
  // Stored as "not a caller" before apes were graded: worth one more look at their buys.
  if (!r.kind && !(r.tokens?.length)) return true;
  // Apes graded before buys were tagged by app (Fomo): tag them.
  if (r.kind === "apes" && r.scan?.on_fomo === undefined) return true;
  // Apes graded before the trader read (copying them in and out): read their trades again.
  if (r.kind === "apes" && (r.tokens ?? []).some((t) => t.status === "scored") && !(r.tokens ?? []).some((t) => (t as { trade_copy?: number | null }).trade_copy != null)) return true;
  const isCaller = Number(r.scan?.callouts ?? 0) > 0 || (r.tokens?.length ?? 0) > 0;
  if (now - r.computed_at > (isCaller ? FRESH_CALLER_S : FRESH_NON_CALLER_S)) return true;
  return (r.tokens ?? []).some(
    (t) => (t.status === "incomplete" && !!t.entry_time && now - t.entry_time >= SCORING.settleSeconds) || !!t.notes?.includes(UNPRICED_NOTE),
  );
}
