import type { KV } from "../cache";
import { MAJOR_MINTS } from "../constants";
import type { WalletTrade } from "../engine/exit";
import { budgetUntil } from "../http";
import { SCORING } from "../scoring.config";
import type { TxDelta } from "../types";
import { extractWalletDelta, type RpcTransaction, type SignatureInfo, type SolanaRpc } from "./solana";

/**
 * A wallet's trades read from the chain, standing in for pump.fun's /user-trades feed, which went behind a Cloudflare
 * challenge for every server and script on 22 Oct 2026 (403 cf-mitigated: challenge, prod and home IP alike).
 *
 * A trade is a signed transaction where exactly one coin moved against SOL or a stablecoin: coin in and quote out is a
 * buy, the reverse a sell. Multi-coin routes and plain transfers are left out. The feed only saw pump coins; the chain
 * sees every venue.
 *
 * One log per wallet (`wtrades:<wallet>`, durable, one row): each read adds what's newer than the newest transaction
 * logged, then walks further back until the deadline, so a busy wallet fills in over a few live rounds instead of
 * timing out in one. Each transaction costs one getTransaction the first time and nothing after.
 */

const PAGE = 1000;
const SLICE = 120;
/** Trades kept per wallet: about the old feed's 8 pages, and a row that stays small. */
const KEEP = 2000;
/** More new signatures than this since the last read: start the log over from now rather than parse them in one go. */
const MAX_CATCH_UP = 300;
/** Inside a live round's budget, stop walking this long before it ends: the calls still need pricing. */
const RESERVE_MS = 25_000;
/** How long a read walks back when the wallet's log already exists (the first read gets the whole deadline). */
const LATER_WALK_MS = 12_000;

/** Stablecoins a wallet can trade against instead of SOL: the leg is the USD amount itself. */
export const STABLES = new Set(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB"]);

/** m mint, t time, b buy, q coin amount, s SOL leg, u stablecoin leg (USD), tx signature. */
interface LoggedTrade { m: string; t: number; b: boolean; q: number; s?: number; u?: number; tx: string }
interface TradeLog {
  v: 1;
  trades: LoggedTrade[]; // newest first
  newest_sig: string | null;
  /** Oldest signature walked; the next read resumes just before it. Null = nothing walked yet. */
  oldest_sig: string | null;
  /** Time of the oldest signature walked: trades are complete from here to now. */
  reach: number;
  /** The wallet's whole history has been walked. */
  done: boolean;
  /** A transaction the walk stopped at, and how many reads in a row it did: after 3 it's skipped, never a wall. */
  stuck?: { sig: string; n: number };
}

export type ChainTrade = WalletTrade & { tx: string };

let rpcP: Promise<SolanaRpc> | null = null;
// The server's shared RPC, so these reads queue behind the same per-provider limits as coin scans.
const rpc = () => (rpcP ??= import("../registry").then((m) => m.serverRpc));

/**
 * One coin against SOL or one stablecoin (measured 23 Oct 2026: plenty of traders quote in USDC; 3Wxibuv… has 0 SOL
 * trades and 142 with stable legs). The SOL leg has the network fee added back, not priority fees or tips.
 */
export function swapOf(d: TxDelta): LoggedTrade | null {
  if (!d.signer) return null;
  const entries = Object.entries(d.tokenDeltas);
  const coins = entries.filter(([m]) => !MAJOR_MINTS.has(m));
  const stables = entries.filter(([m]) => STABLES.has(m));
  if (coins.length !== 1 || entries.length - coins.length !== stables.length || stables.length > 1) return null;
  const [m, q] = coins[0];
  const quote = stables.length ? stables[0][1] : Math.abs(d.solDelta) >= SCORING.minSwapSol ? d.solDelta : 0;
  const b = q > 0 && quote < 0;
  if (!b && !(q < 0 && quote > 0)) return null;
  const leg = Math.abs(quote);
  return { m, t: d.timestamp, b, q: Math.abs(q), ...(stables.length ? { u: leg } : { s: leg }), tx: d.signature };
}

/** Parse signatures in order. Stops at the first transaction that couldn't be read, so nothing unread counts as walked. */
async function parse(r: SolanaRpc, wallet: string, sigs: SignatureInfo[]): Promise<{ trades: LoggedTrade[]; upTo: number }> {
  const txs = await Promise.all(
    sigs.map((s) =>
      s.err
        ? Promise.resolve("skip" as const)
        : r.call<RpcTransaction | null>("getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "finalized" }]).catch(() => null),
    ),
  );
  const trades: LoggedTrade[] = [];
  let upTo = 0;
  for (const tx of txs) {
    if (tx === null) break; // failed, throttled or out of budget: resume here next time
    if (tx !== "skip") {
      const d = extractWalletDelta(tx, wallet);
      const t = d && swapOf(d);
      if (t) trades.push(t);
    }
    upTo++;
  }
  return { trades, upTo };
}

const sigPage = (r: SolanaRpc, wallet: string, opts: { before?: string; until?: string; limit?: number } = {}) =>
  r.call<SignatureInfo[]>("getSignaturesForAddress", [wallet, { limit: PAGE, ...opts }]);

/**
 * The wallet's trades from `since` to now, newest first, as far back as the deadline let the walk reach (inside a
 * withBudget round, it stops RESERVE_MS before the budget ends), or once `maxTrades` trades or `maxMints` coins are in. `reach` is the time the trades are complete from: a
 * coin first seen near it may have older trades out of view. `solUsd` prices SOL legs (today's price, not the trade
 * day's, so a position's PnL ratio is exact but its dollar size drifts with SOL).
 */
export async function onchainTrades(
  wallet: string,
  since: number,
  cache: KV,
  opts: { deadline?: number; solUsd?: number | null; maxTrades?: number; maxMints?: number } = {},
): Promise<{ trades: ChainTrade[]; reach: number; complete: boolean }> {
  const deadline = Math.min(opts.deadline ?? Infinity, budgetUntil() - RESERVE_MS);
  const r = await rpc();
  const key = `wtrades:${wallet}`;
  let log = (await cache.get<TradeLog>(key)) ?? null;
  if (log?.v !== 1) log = null;
  // A log already started has trades to price: later rounds walk briefly and leave the time to pricing.
  const walkUntil = log ? Math.min(deadline, Date.now() + LATER_WALK_MS) : deadline;

  // 1. What's new since the last read. A short catch-up is parsed whole; a long one starts the log over from now, so
  //    it never has a hole in it.
  if (log?.newest_sig) {
    const fresh = await sigPage(r, wallet, { until: log.newest_sig });
    const got = fresh.length <= MAX_CATCH_UP ? await parse(r, wallet, fresh) : null;
    if (got && got.upTo === fresh.length) {
      log.trades.unshift(...got.trades);
      log.newest_sig = fresh[0]?.signature ?? log.newest_sig;
    } else log = null;
  }
  if (!log) {
    const top = await sigPage(r, wallet, { limit: 1 });
    log = { v: 1, trades: [], newest_sig: top[0]?.signature ?? null, oldest_sig: null, reach: Math.floor(Date.now() / 1000), done: !top.length };
  }

  // 2. Further back, a slice at a time, until the lookback is covered, the trade or coin cap is met, history ends, or
  //    time is up. The coin cap is what a grade needs: a bot's 90 days can be 10,000 trades over a handful of coins.
  const enough = () =>
    (opts.maxTrades !== undefined && log!.trades.length >= opts.maxTrades) ||
    (opts.maxMints !== undefined && new Set(log!.trades.filter((t) => t.t >= since).map((t) => t.m)).size >= opts.maxMints);
  walk: while (!log.done && log.reach >= since && !enough() && Date.now() < walkUntil) {
    const page = await sigPage(r, wallet, log.oldest_sig ? { before: log.oldest_sig } : {});
    if (!page.length) { log.done = true; break; }
    for (let i = 0; i < page.length; i += SLICE) {
      if (Date.now() >= walkUntil || enough()) break walk;
      const slice = page.slice(i, i + SLICE);
      const got = await parse(r, wallet, slice);
      log.trades.push(...got.trades);
      if (got.upTo) {
        const last = slice[got.upTo - 1];
        log.oldest_sig = last.signature;
        log.reach = last.blockTime ?? log.reach;
      }
      if (got.upTo < slice.length) {
        // A read failed: stop and resume from there next time. The same one failing 3 reads running is skipped.
        const sig = slice[got.upTo].signature;
        log.stuck = { sig, n: log.stuck?.sig === sig ? log.stuck.n + 1 : 1 };
        if (log.stuck.n >= 3) {
          log.oldest_sig = sig;
          log.reach = slice[got.upTo].blockTime ?? log.reach;
          log.stuck = undefined;
        }
        break walk;
      }
      if (log.reach < since) break walk;
      if (i + SLICE >= page.length && page.length < PAGE) log.done = true;
    }
  }

  const seen = new Set<string>();
  log.trades = log.trades.filter((t) => !seen.has(t.tx) && seen.add(t.tx)).sort((a, b) => b.t - a.t).slice(0, KEEP);
  if (log.trades.length === KEEP) log.reach = Math.max(log.reach, log.trades[KEEP - 1].t);
  await cache.set(key, log);

  const complete = log.done || log.reach < since;
  const usd = opts.solUsd ?? null;
  const trades = log.trades
    .filter((t) => t.t >= since)
    .slice(0, opts.maxTrades)
    .map((t) => ({
      mint: t.m,
      isBuy: t.b,
      timestamp: new Date(t.t * 1000).toISOString(),
      baseAmount: t.q,
      amountUsd: t.u ?? (t.s !== undefined && usd ? t.s * usd : undefined),
      tx: t.tx,
    }));
  return { trades, reach: complete ? since : log.reach, complete };
}
