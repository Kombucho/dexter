import type { KV } from "../cache";
import { swapPage } from "../side-wallets";
import { walletsCoinTrades } from "./coin-trades";

/**
 * Recent flow: of a coin's current top holders, who bought and who SOLD in the last few hours. The holder list
 * says who holds now; it can't say that the #2 wallet has been unloading all morning. That's the "selling right
 * now" column on the coin page.
 *
 * Source: pump.fun's per-coin swap feed (the same one side-wallets.ts reads), which also covers non-pump Solana
 * coins (Meteora etc.). No crafted cursor is needed here: the feed is newest-first, so page back from now until
 * the trades are older than the window start, or MAX_PAGES is hit.
 *
 * Coverage is honest, not promised: a quiet coin's day fits a page or two; a busy coin trades thousands of times a
 * day and 15 pages (1,500 trades) may only reach back an hour. `complete` says whether the whole window was read,
 * and `from` is where the read actually stopped. Only the given wallets are aggregated; `trades_read` counts all.
 */

const WINDOW_S = 24 * 3600;
const MAX_PAGES = 15;
/** The page is read per request; five minutes keeps a refreshing coin page off the rate-limited feed. */
const TTL_S = 5 * 60;

export interface WalletFlow { wallet: string; bought_sol: number; sold_sol: number; buys: number; sells: number; last_sell_at: number | null; last_sell_sig: string | null }
export interface RecentFlow { window_s: number; from: number; to: number; trades_read: number; complete: boolean; wallets: Map<string, WalletFlow> }

/** A Map doesn't survive JSON, so the cache holds the flows as an array. */
type Cached = Omit<RecentFlow, "wallets"> & { wallets: WalletFlow[] };

/** Buys and sells by `wallets` on `mint` over the last `windowS` seconds. Null when the first page can't be read. */
export async function recentFlow(mint: string, wallets: string[], opts: { windowS?: number; maxPages?: number; cache?: KV } = {}): Promise<RecentFlow | null> {
  const windowS = opts.windowS ?? WINDOW_S;
  const maxPages = opts.maxPages ?? MAX_PAGES;
  const key = `recentflow:${mint}`;
  const want = new Set(wallets);
  const hit = opts.cache ? await opts.cache.get<Cached>(key) : undefined;
  // The cached read aggregated a different holder set or window: read again rather than return gaps.
  if (hit && hit.window_s === windowS && wallets.every((w) => hit.wallets.some((f) => f.wallet === w))) {
    return { ...hit, wallets: new Map(hit.wallets.filter((f) => want.has(f.wallet)).map((f) => [f.wallet, f])) };
  }

  const to = Math.floor(Date.now() / 1000);
  const start = to - windowS;
  const flows = new Map<string, WalletFlow>(wallets.map((w) => [w, { wallet: w, bought_sol: 0, sold_sol: 0, buys: 0, sells: 0, last_sell_at: null, last_sell_sig: null }]));
  let cursor: string | null = null;
  let tradesRead = 0;
  let oldest = to;
  let complete = false;
  for (let p = 0; p < maxPages; p++) {
    const page = await swapPage(mint, cursor);
    if (!page) {
      if (!p) return chainFlow(mint, wallets, start, to, windowS, opts.cache);
      break; // a later page failed: keep what was read, marked incomplete
    }
    for (const t of page.trades) {
      if (t.at < start) continue;
      tradesRead++;
      oldest = Math.min(oldest, t.at);
      const f = flows.get(t.wallet);
      if (!f) continue;
      if (t.buy) {
        f.buys++;
        f.bought_sol += t.sol;
      } else {
        f.sells++;
        f.sold_sol += t.sol;
        // Newest first: the first sell seen is the latest one.
        if (f.last_sell_at === null) {
          f.last_sell_at = t.at;
          f.last_sell_sig = t.sig;
        }
      }
    }
    const last = page.trades.at(-1)?.at;
    // Done when the page reaches past the window start, or the feed has no older trades (the coin is younger).
    if (!page.trades.length || last === undefined || last < start || !page.next) {
      complete = true;
      break;
    }
    cursor = page.next;
  }

  const out: RecentFlow = { window_s: windowS, from: complete ? start : oldest, to, trades_read: tradesRead, complete, wallets: flows };
  if (opts.cache) await opts.cache.set<Cached>(key, { ...out, wallets: [...flows.values()] }, TTL_S);
  return out;
}

/** Read wallets keep their own trades; the chain has no cheap whole-coin feed, so `trades_read` counts theirs only. */
const CHAIN_BUDGET_MS = 25_000;

/**
 * pump.fun's feed refused (Cloudflare since 22 Oct 2026): each holder's trades on the coin from its own token account,
 * exact. `complete` only when every wallet was read inside the budget.
 */
async function chainFlow(mint: string, wallets: string[], start: number, to: number, windowS: number, cache?: KV): Promise<RecentFlow | null> {
  const { MemoryCache } = await import("../cache");
  const c = cache ?? new MemoryCache();
  const got = await walletsCoinTrades(wallets, mint, start, c, Date.now() + CHAIN_BUDGET_MS);
  if (!got.size) return null;
  const flows = new Map<string, WalletFlow>();
  let tradesRead = 0;
  for (const w of wallets) {
    const ts = got.get(w);
    if (!ts) continue;
    const f: WalletFlow = { wallet: w, bought_sol: 0, sold_sol: 0, buys: 0, sells: 0, last_sell_at: null, last_sell_sig: null };
    for (const t of ts) {
      tradesRead++;
      if (t.buy) { f.buys++; f.bought_sol += t.sol; }
      else {
        f.sells++;
        f.sold_sol += t.sol;
        if (f.last_sell_at === null) { f.last_sell_at = t.at; f.last_sell_sig = t.sig; }
      }
    }
    flows.set(w, f);
  }
  const out: RecentFlow = { window_s: windowS, from: start, to, trades_read: tradesRead, complete: got.size === wallets.length, wallets: flows };
  if (cache && out.complete) await cache.set<Cached>(`recentflow:${mint}`, { ...out, wallets: [...flows.values()] }, TTL_S);
  return out;
}
