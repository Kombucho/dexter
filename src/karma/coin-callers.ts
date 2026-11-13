import { readCorpus } from "./corpus";
import type { KV } from "./cache";
import { getLeaderboard, identityFor, type BoardRow } from "./data";
import { getStoredBoardReportsFor } from "./caller-store";
import { rowFromReport } from "./board";
import { pumpFrontFetch } from "./sources/pump-http";
import { db } from "./db";

/**
 * Who called this coin on pump.fun, and what their record says. The question people paste a CA to answer is
 * "should I trust whoever sent me this", which no holder read can settle; the caller's own Karma can.
 *
 * pump.fun's `callout/coin/{mint}` lists every public callout on the coin. Each caller is matched to the
 * newest record we hold (the committed board, overlaid with live-scored lookups). Callers we have never scored
 * come back `scored: false`, and the page scores a few of them in the background, so the panel fills in as
 * people use it.
 *
 * pump.fun only ever returns a coin's first 100 callouts (limit capped at 100, paging ignored), so on a busy
 * older coin the latest callers are missing. seed/coin-calls.json (every call by every caller on file) fills
 * them in. The list is newest first: on an old coin, who is calling it now is the question.
 */

let _index: Record<string, Array<[string, number]>> | null = null;
function knownCalls(mint: string): Array<[string, number]> {
  if (!_index) {
    try {
      _index = (JSON.parse(readCorpus("seed", "coin-calls.json")) as { calls: Record<string, Array<[string, number]>> }).calls;
    } catch {
      _index = {};
    }
  }
  return _index[mint] ?? [];
}

export interface CoinCaller {
  wallet: string;
  handle: string | null;
  /** Unix seconds of their callout. */
  at: number;
  /** USD market cap when they called it. */
  mcap_usd: number | null;
  /** Price now and at the peak since the call, as a multiple of the call price. */
  multiple: number | null;
  max_multiple: number | null;
  thesis: string | null;
  scored: boolean;
  karma: number | null;
  grade: string | null;
  title: string | null;
  calls: number;
}

export interface PumpCoinCallout {
  userId: string;
  createdAt: number;
  marketCap?: number | null;
  multiple?: number | null;
  maxMultiplier?: number | null;
  thesis?: string | null;
}

const PAGE = 100;
const MAX_PAGES = 1; // the API serves a coin's top 100 and has no paging

async function fetchCoinCallouts(mint: string): Promise<PumpCoinCallout[] | null> {
  const all: PumpCoinCallout[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await pumpFrontFetch(`https://frontend-api-v3.pump.fun/callout/coin/${mint}?limit=${PAGE}&offset=${page * PAGE}`, 8000).catch(() => null);
    if (!res?.ok) return page === 0 ? null : all;
    const batch = ((await res.json().catch(() => ({}))) as { callouts?: PumpCoinCallout[] }).callouts ?? [];
    all.push(...batch);
    if (batch.length < PAGE) break;
  }
  return all;
}

const MAX_REMEMBERED = 5000;

/**
 * Merge this look's callouts into the coin's remembered ones (wallet_facts `coincalls:<mint>`), newest numbers winning
 * for a callout seen before. Returns the union. Best effort: a store failure returns just this look.
 */
export async function rememberCallouts(mint: string, fresh: PumpCoinCallout[]): Promise<PumpCoinCallout[]> {
  const c = db();
  if (!c) return fresh;
  try {
    const key = `coincalls:${mint}`;
    const { data } = await c.from("wallet_facts").select("v").eq("key", key).maybeSingle();
    const byId = new Map<string, PumpCoinCallout>();
    const id = (x: PumpCoinCallout) => `${x.userId}:${x.createdAt}`;
    for (const x of ((data?.v as { callouts?: PumpCoinCallout[] } | null)?.callouts ?? [])) byId.set(id(x), x);
    let added = 0;
    for (const x of fresh) {
      if (!x.userId) continue;
      if (!byId.has(id(x))) added++;
      byId.set(id(x), { userId: x.userId, createdAt: x.createdAt, marketCap: x.marketCap ?? null, multiple: x.multiple ?? null, maxMultiplier: x.maxMultiplier ?? null, thesis: x.thesis ?? null });
    }
    const all = [...byId.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_REMEMBERED);
    // Callouts read through pump.fun's Developer API are kept too (since 3 Nov 2026), so the list only grows.
    if (added || !data) await c.from("wallet_facts").upsert({ key, v: { callouts: all }, exp: null, updated_at: new Date().toISOString() }, { onConflict: "key" });
    return all;
  } catch {
    return fresh;
  }
}

export async function coinCallers(mint: string, cache: KV): Promise<{ total: number; callers: CoinCaller[]; capped: boolean; remembered?: number } | null> {
  const key = `coincallers:v3:${mint}`;
  const hit = await cache.get<{ total: number; callers: CoinCaller[]; capped: boolean; remembered?: number }>(key);
  if (hit) return hit;

  const fresh = await fetchCoinCallouts(mint);
  if (!fresh) return null;
  // pump.fun answers with a coin's top 100 callouts and no paging (its own API: "List top callouts on a coin", max
  // 100). Karma keeps every callout it has ever been shown for the coin, so the history grows past 100 with each look.
  const raw = await rememberCallouts(mint, fresh);

  // One entry per caller: their first call on this coin is the one that matters.
  const first = new Map<string, PumpCoinCallout>();
  for (const c of raw) {
    if (!c.userId) continue;
    const prev = first.get(c.userId);
    if (!prev || c.createdAt < prev.createdAt) first.set(c.userId, c);
  }
  // Callers on file whose call pump.fun's capped list left out.
  for (const [w, at] of knownCalls(mint)) {
    if (!first.has(w)) first.set(w, { userId: w, createdAt: at * 1000 });
  }
  const wallets = [...first.keys()];

  const board = getLeaderboard();
  const fileRows = new Map<string, BoardRow>([...board.highest, ...board.shame, ...board.unproven].map((r) => [r.wallet, r]));
  const live = await getStoredBoardReportsFor(wallets);

  const callers: CoinCaller[] = wallets.map((w) => {
    const c = first.get(w)!;
    const file = fileRows.get(w);
    const stored = live.get(w);
    const row = stored && (!file || (stored.computed_at ?? 0) > (file.computed_at ?? 0)) ? rowFromReport(stored) : file ?? null;
    return {
      wallet: w,
      handle: row?.handle ?? identityFor(w)?.handle ?? null,
      at: Math.floor(c.createdAt / 1000),
      mcap_usd: typeof c.marketCap === "number" ? c.marketCap : null,
      multiple: typeof c.multiple === "number" ? c.multiple : null,
      max_multiple: typeof c.maxMultiplier === "number" ? c.maxMultiplier : null,
      thesis: c.thesis?.trim() || null,
      scored: row !== null,
      karma: row?.karma ?? null,
      grade: row?.grade ?? null,
      title: row?.title ?? null,
      calls: row?.n ?? 0,
    };
  });
  callers.sort((a, b) => b.at - a.at);

  const result = { total: callers.length, callers, capped: fresh.length >= PAGE, remembered: Math.max(0, raw.length - fresh.length) };
  await cache.set(key, result, 60);
  return result;
}
