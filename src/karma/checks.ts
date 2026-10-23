import { db } from "./db";
import { fetchJson } from "./http";
import { serverCache } from "./registry";
import { coinVerdict, type Verdict } from "./engine/verdict";
import type { CoinScan } from "./engine/coin";

/**
 * The coins a signed-in wallet has checked, for its profile: one `checks:<wallet>` row in wallet_facts, newest first.
 * Not `seen:`: that key is wallet memory (wallet-memory.ts), and the two shapes overwrote each other until 21 Oct.
 * A coin keeps its first check (the "if you'd aped then" price) and its latest verdict. Capped at MAX coins.
 */

const MAX = 100;

export interface Check {
  mint: string;
  symbol: string | null;
  /** Unix seconds of the first check. */
  at: number;
  /** Verdict at the first check: what Karma told you before you'd have aped. */
  verdict: Verdict | null;
  /** Market cap in USD at the first check, null when unknown. */
  mcap: number | null;
  /** Unix seconds of the latest check. */
  last: number;
}

/** USD market cap now: pump.fun's own number, DexScreener after. Cached a minute. */
export async function mcapNow(mint: string): Promise<number | null> {
  const key = `mcap_now:${mint}`;
  const hit = await serverCache.get<number | null>(key);
  if (hit !== undefined) return hit;
  let v: number | null = null;
  if (!mint.startsWith("0x")) {
    try {
      const d = await fetchJson<{ usd_market_cap?: number }>(`https://frontend-api-v3.pump.fun/coins-v2/${mint}`, {}, { retries: 1, timeoutMs: 4000 });
      if (d.usd_market_cap && d.usd_market_cap > 0) v = d.usd_market_cap;
    } catch {}
  }
  if (!v) {
    try {
      const pairs = await fetchJson<{ marketCap?: number; fdv?: number; liquidity?: { usd?: number } }[]>(
        `https://api.dexscreener.com/token-pairs/v1/${mint.startsWith("0x") ? "ethereum" : "solana"}/${mint}`, {}, { retries: 1, timeoutMs: 4000 },
      );
      const best = [...(pairs ?? [])].sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
      v = best?.marketCap || best?.fdv || null;
    } catch {}
  }
  await serverCache.set(key, v, 60);
  return v;
}

export async function checksOf(wallet: string): Promise<Check[]> {
  const c = db();
  if (!c) return [];
  const { data } = await c.from("wallet_facts").select("v").eq("key", `checks:${wallet}`).maybeSingle();
  return ((data?.v as { coins?: Check[] } | undefined)?.coins ?? []).slice(0, MAX);
}

/** Remembers that `wallet` read `scan`. Best effort: a failed write never fails the read. */
export async function rememberCheck(wallet: string | null, scan: CoinScan): Promise<void> {
  const c = db();
  if (!c || !wallet) return;
  try {
    const now = Math.floor(Date.now() / 1000);
    const coins = await checksOf(wallet);
    const prev = coins.find((x) => x.mint === scan.mint);
    const verdict = coinVerdict(scan);
    const entry: Check = prev
      ? { ...prev, symbol: prev.symbol ?? scan.symbol, verdict: prev.verdict ?? verdict, mcap: prev.mcap ?? (await mcapNow(scan.mint)), last: now }
      : { mint: scan.mint, symbol: scan.symbol, at: now, verdict, mcap: await mcapNow(scan.mint), last: now };
    const next = [entry, ...coins.filter((x) => x.mint !== scan.mint)].slice(0, MAX);
    await c.from("wallet_facts").upsert({ key: `checks:${wallet}`, v: { coins: next }, exp: null, updated_at: new Date().toISOString() }, { onConflict: "key" });
  } catch {}
}
