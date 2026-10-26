import type { KV } from "./cache";
import { RateLimiter } from "./http";
import type { SolanaRpc } from "./sources/solana";
import { walletFunder } from "./engine/coin";
import { pumpFrontFetch } from "./sources/pump-http";
import { txBalances } from "./sources/wallet-history";

/**
 * Side wallets: the lazy larper's other hands. A caller posts a call; the people who believe it buy; someone sells
 * into that buying. If the someone keeps being the same wallet, call after call, and it was already holding before
 * the call went out, that wallet is working the caller's calls.
 *
 * Per call: every trade on the coin from PRE_S before the call to POST_S after it (pump.fun's swap feed, aimed at
 * the call with a slot cursor). The two sides are read as separate windows: a busy coin trades hundreds of times
 * an hour, and one window paged back from its end never reaches the minutes before the call. A FRONT-RUN is a wallet that bought before the call and sold after it.
 * Across a caller's calls, a wallet that front-runs again and again is a candidate, unless it's:
 *   a copy bot: it buys right after the caller's own wallet, seconds behind, every time (it follows the caller's
 *     on-chain buy, it doesn't know the call is coming);
 *   a generic front-run bot: it does the same to many other callers (that's measured across the whole run).
 * PROVEN: the candidate was first funded by the caller's wallet, or the two wallets share a transaction.
 */

export const PRE_S = 30 * 60;
/** Followers pile in within minutes of a call; that's when a side wallet sells into them. */
export const POST_S = 15 * 60;
const MAX_PAGES = 10;
const COPY_BOT_LAG_S = 60;

// ~1 request every 1.5s by default: pump.fun's swap feed starts answering 429 after a few hours at ~1/s.
const limiter = new RateLimiter(Number(process.env.SIDE_PACE_MS ?? 1500));

export interface CoinTrade { wallet: string; buy: boolean; at: number; sol: number; sig: string; /** Tokens moved, and the USD price per token (the feed carries both). */ tokens?: number; price_usd?: number; /** Trade value in USD (EVM coins carry no SOL amount). */ usd?: number; /** Another wallet signed and paid the SOL (chain reads only). */ via?: string }

export async function swapPage(mint: string, cursor: string | null): Promise<{ trades: CoinTrade[]; next: string | null } | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    await limiter.take();
    const url = `https://swap-api.pump.fun/v2/coins/${mint}/trades?limit=100${cursor ? `&cursor=${cursor}` : ""}`;
    const res = await pumpFrontFetch(url, 15_000).catch(() => null);
    if (res?.ok) {
      const j = (await res.json()) as { trades?: Array<{ userAddress: string; type: string; timestamp: string; amountSol: string; tx: string; baseAmount?: string; priceUsd?: string; amountUsd?: string }>; pagination?: { nextCursor?: string; hasMore?: boolean } };
      return {
        trades: (j.trades ?? []).map((t) => ({ wallet: t.userAddress, buy: t.type === "buy", at: Math.floor(new Date(t.timestamp).getTime() / 1000), sol: Number(t.amountSol) || 0, sig: t.tx, tokens: Number(t.baseAmount) || 0, price_usd: Number(t.priceUsd) || 0, usd: Number(t.amountUsd) || 0 })),
        next: j.pagination?.hasMore ? j.pagination.nextCursor ?? null : null,
      };
    }
    if (res && res.status !== 429 && res.status < 500) return null;
    limiter.penalize(Math.min(30_000, 3000 * 2 ** attempt));
  }
  return null;
}

/** Slot ≈ anchor slot − elapsed / 0.4s. The feed is newest-first, so the cursor is aimed at the window's end. */
const cursorAt = (t: number, anchor: { slot: number; at: number }) =>
  `${String(Math.max(0, Math.round(anchor.slot - (anchor.at - t) / 0.4))).padStart(12, "0")}0000000000-${t * 1000}`;

/** Every trade on `mint` in [from, to], newest first. Null when the feed can't be read. A settled window never
 *  changes, so it's cached for good. */
export async function tradesBetween(mint: string, from: number, to: number, anchor: { slot: number; at: number }, cache?: KV): Promise<CoinTrade[] | null> {
  const key = `swaptr:${mint}:${from}:${to}`;
  const hit = cache ? await cache.get<CoinTrade[]>(key) : null;
  if (hit) return hit;
  const got = await fetchBetween(mint, from, to, anchor);
  if (got && cache && to < Math.floor(Date.now() / 1000)) await cache.set(key, got);
  return got;
}

async function fetchBetween(mint: string, from: number, to: number, anchor: { slot: number; at: number }): Promise<CoinTrade[] | null> {
  let cursor: string | null = cursorAt(to, anchor);
  const out: CoinTrade[] = [];
  for (let p = 0; p < MAX_PAGES && cursor; p++) {
    const page = await swapPage(mint, cursor);
    if (!page) return p ? out : null;
    // Slot drift can land the cursor past the window's start on the first page: re-aim once by the gap.
    if (p === 0 && page.trades.length && page.trades[0].at < to - 600 && page.trades[0].at < from) {
      const gap = to - page.trades[0].at;
      cursor = cursorAt(to, { slot: anchor.slot + gap / 0.4, at: anchor.at });
      continue;
    }
    out.push(...page.trades.filter((t) => t.at >= from && t.at <= to));
    const oldest = page.trades.at(-1)?.at ?? 0;
    if (!page.trades.length || oldest < from) break;
    cursor = page.next;
  }
  return out;
}

export interface FrontRun {
  wallet: string;
  mint: string;
  symbol: string | null;
  call_at: number;
  buy_at: number;
  buy_sig: string;
  sell_sig: string;
  sol_in: number;
  sol_out: number;
  /** Seconds after the caller's own first buy in the window (null: the caller didn't buy there). */
  lag_vs_caller: number | null;
}

/** Both sides of a call, read separately (see the header). Null when either side can't be read. */
export async function tradesAroundCall(mint: string, callAt: number, anchor: { slot: number; at: number }, cache?: KV): Promise<CoinTrade[] | null> {
  const before = await tradesBetween(mint, callAt - PRE_S, callAt, anchor, cache);
  if (!before) return null;
  // Nobody held before the call: nothing to front-run, skip the after side.
  if (!before.some((t) => t.buy)) return before;
  const after = await tradesBetween(mint, callAt + 1, callAt + POST_S, anchor, cache);
  return after ? [...after, ...before] : null;
}

/** The front-runs on one call: bought in [call − PRE_S, call), sold in (call, call + POST_S]. */
export function frontRunsOf(trades: CoinTrade[], caller: string, mint: string, symbol: string | null, callAt: number): FrontRun[] {
  const asc = [...trades].sort((a, b) => a.at - b.at);
  const callerBuy = asc.find((t) => t.wallet === caller && t.buy)?.at ?? null;
  const by = new Map<string, CoinTrade[]>();
  for (const t of asc) if (t.wallet !== caller) by.set(t.wallet, [...(by.get(t.wallet) ?? []), t]);
  const out: FrontRun[] = [];
  for (const [wallet, ts] of by) {
    const buys = ts.filter((t) => t.buy && t.at < callAt);
    const sells = ts.filter((t) => !t.buy && t.at > callAt);
    if (!buys.length || !sells.length) continue;
    out.push({
      wallet, mint, symbol, call_at: callAt,
      buy_at: buys[0].at, buy_sig: buys[0].sig, sell_sig: sells[0].sig,
      sol_in: buys.reduce((a, t) => a + t.sol, 0),
      sol_out: sells.reduce((a, t) => a + t.sol, 0),
      lag_vs_caller: callerBuy !== null ? buys[0].at - callerBuy : null,
    });
  }
  return out;
}

/**
 * Evidence layers. A popular caller has ~500 wallets around each call; a trader who happens to hold before 5% of
 * them hits 4 of 10 by luck about 1 time in 1,000, so ~0.5 false "side wallets" per caller at that bar. Ten of
 * thirty is ~1 in a million per wallet (~0.0005 per caller), and spread over weeks it can't be one hot streak.
 *   seen:    3+ hits and a quarter of calls read. Memory only, never published.
 *   pattern: PATTERN_HITS+ hits spanning PATTERN_SPAN_S+, every bot filter passed.
 *   proven:  a pattern plus a hard link (funded by the caller, or a transaction both signed).
 */
export const PATTERN_HITS = 10;
export const PATTERN_SPAN_S = 14 * 86400;
export type SideTier = "seen" | "pattern" | "proven";

export function tierOf(c: { hits: number; runs: { call_at: number }[]; proof: { kind: string | null } }): SideTier {
  const times = c.runs.map((r) => r.call_at);
  const span = times.length ? Math.max(...times) - Math.min(...times) : 0;
  const pattern = c.hits >= PATTERN_HITS && span >= PATTERN_SPAN_S;
  return pattern && c.proof.kind ? "proven" : pattern ? "pattern" : "seen";
}

/**
 * A caller's crew: pattern-or-better wallets that work the SAME calls. Two side wallets that front-ran three or
 * more of the same calls are one operation; connected ones are named together as "@caller's crew".
 */
export function crewsOf(cands: Array<{ wallet: string; runs: { mint: string }[] }>, minShared = 3): string[][] {
  const mints = new Map(cands.map((c) => [c.wallet, new Set(c.runs.map((r) => r.mint))]));
  const parent = new Map(cands.map((c) => [c.wallet, c.wallet]));
  const find = (w: string): string => (parent.get(w) === w ? w : (parent.set(w, find(parent.get(w)!)), parent.get(w)!));
  for (let i = 0; i < cands.length; i++) {
    for (let j = i + 1; j < cands.length; j++) {
      const a = mints.get(cands[i].wallet)!, b = mints.get(cands[j].wallet)!;
      let shared = 0;
      for (const m of a) if (b.has(m)) shared++;
      if (shared >= minShared) parent.set(find(cands[i].wallet), find(cands[j].wallet));
    }
  }
  const groups = new Map<string, string[]>();
  for (const c of cands) groups.set(find(c.wallet), [...(groups.get(find(c.wallet)) ?? []), c.wallet]);
  return [...groups.values()].filter((g) => g.length >= 2);
}

export interface SideWalletCandidate {
  wallet: string;
  caller: string;
  /** Calls it front-ran, of the caller's calls we could read. */
  hits: number;
  of: number;
  sol_out: number;
  /** Other callers it front-ran in this run (a generic bot does this to everyone). */
  other_callers: number;
  copy_bot: boolean;
  /** Share of its recent coins that are this caller's calls (null: unreadable). */
  focus?: number | null;
  tier?: SideTier;
  proof: { kind: "funded_by_caller" | "shared_tx" | null; sig: string | null };
  runs: FrontRun[];
}

/**
 * Turn one caller's front-runs into candidates. `elsewhere` counts, per wallet, the OTHER callers it front-ran
 * in the same run. A wallet must front-run at least `minHits` calls and a quarter of those read, follow the
 * caller's own buy by under a minute less than half the time, and hit at most one other caller.
 */
export function candidatesFor(caller: string, runs: FrontRun[], callsRead: number, elsewhere: Map<string, number>, minHits = 3): SideWalletCandidate[] {
  const by = new Map<string, FrontRun[]>();
  for (const r of runs) by.set(r.wallet, [...(by.get(r.wallet) ?? []), r]);
  const out: SideWalletCandidate[] = [];
  for (const [wallet, rs] of by) {
    const hits = new Set(rs.map((r) => r.mint)).size;
    if (hits < minHits || hits / Math.max(callsRead, 1) < 0.25) continue;
    const trailing = rs.filter((r) => r.lag_vs_caller !== null && r.lag_vs_caller > 0 && r.lag_vs_caller <= COPY_BOT_LAG_S).length;
    const other = elsewhere.get(wallet) ?? 0;
    out.push({
      wallet, caller, hits, of: callsRead,
      sol_out: rs.reduce((a, r) => a + r.sol_out, 0),
      other_callers: other,
      copy_bot: trailing / rs.length >= 0.5,
      proof: { kind: null, sig: null },
      runs: rs.sort((a, b) => b.call_at - a.call_at),
    });
  }
  return out.filter((c) => !c.copy_bot && c.other_callers <= 1).sort((a, b) => b.hits - a.hits || b.sol_out - a.sol_out);
}

/**
 * A trading bot: 1,000 transactions inside a day. A person's side wallet trades a caller's calls, not every
 * coin on the chain every few seconds. One signature page, cached for the run.
 */
export async function isBot(rpc: SolanaRpc, wallet: string): Promise<boolean> {
  const sigs = await rpc.getSignatures(wallet, undefined, 1000).catch(() => []);
  if (sigs.length < 1000) return false;
  const span = ((sigs[0].blockTime ?? 0) - (sigs.at(-1)?.blockTime ?? 0)) / 3600;
  return span <= 24;
}

/**
 * Focus: the share of a wallet's recent pump.fun coins that are this caller's calls. A side wallet works its
 * caller's calls; a spray bot buys whatever is trending and overlaps any popular caller by chance.
 */
export async function focusOn(wallet: string, callMints: Set<string>, cache?: KV): Promise<number | null> {
  await limiter.take();
  const res = await pumpFrontFetch(`https://frontend-api-v3.pump.fun/user-trades/${wallet}?limit=200`, 15_000).catch(() => null);
  let mints: string[];
  if (res?.ok) {
    const j = (await res.json().catch(() => null)) as { trades?: Array<{ mint: string }> } | null;
    mints = (j?.trades ?? []).map((t) => t.mint);
  } else {
    // pump.fun refused (Cloudflare since 22 Oct 2026): the wallet's last 200 trades from the chain (wtrades log).
    const [{ onchainTrades }, { MemoryCache }] = await Promise.all([import("./sources/onchain-trades"), import("./cache")]);
    const got = await onchainTrades(wallet, 0, cache ?? new MemoryCache(), { maxTrades: 200, deadline: Date.now() + 15_000 }).catch(() => null);
    if (!got) return null;
    mints = got.trades.map((t) => t.mint);
  }
  const coins = new Set(mints);
  if (!coins.size) return null;
  return [...coins].filter((m) => callMints.has(m)).length / coins.size;
}

/**
 * The hard link: the caller funded the candidate (its first SOL came from the caller's wallet), or the two
 * wallets appear in the same transaction within the candidate's recent history.
 */
export async function proveLink(rpc: SolanaRpc, candidate: string, caller: string, cache: KV): Promise<SideWalletCandidate["proof"]> {
  const f = await walletFunder(rpc, candidate, cache).catch(() => null);
  if (f?.funder === caller) {
    const sigs = await rpc.getSignatures(candidate, undefined, 1000).catch(() => []);
    return { kind: "funded_by_caller", sig: sigs.at(-1)?.signature ?? null };
  }
  const [a, b] = await Promise.all([rpc.getSignatures(candidate, undefined, 1000).catch(() => []), rpc.getSignatures(caller, undefined, 1000).catch(() => [])]);
  const mine = new Set(a.map((s) => s.signature));
  // Appearing in the same transaction isn't a link by itself: a launchpad payout or an airdrop pays dozens of
  // strangers at once (measured: a pump.fun payout put a D-graded caller and a front-runner in one tx). A link is
  // a direct transfer: one of the two pays the fee, SOL leaves one and lands on the other, and few others move.
  for (const s of b.filter((x) => mine.has(x.signature)).slice(0, 8)) {
    const tx = await txBalances(rpc, s.signature, cache).catch(() => null);
    if (!tx) continue;
    const ia = tx.keys.indexOf(candidate);
    const ib = tx.keys.indexOf(caller);
    if (ia < 0 || ib < 0 || (tx.keys[0] !== candidate && tx.keys[0] !== caller)) continue;
    const delta = (i: number) => tx.post[i] - tx.pre[i];
    const gainers = tx.keys.filter((_, i) => delta(i) > 5_000).length; // ignore rent dust
    const direct = (delta(ia) < 0 && delta(ib) > 0) || (delta(ib) < 0 && delta(ia) > 0);
    if (direct && gainers <= 2) return { kind: "shared_tx", sig: s.signature };
  }
  return { kind: null, sig: null };
}
