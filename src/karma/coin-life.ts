import type { KV } from "./cache";
import { gtFetch } from "./sources/geckoterminal";
import { pumpFunCoin } from "./sources/pumpfun";

/**
 * Where a coin is in its life, for coins past their first day: the launch is history, what matters is what the
 * price and the trading are doing now. Read from the busiest pool (GeckoTerminal: price change over 1h/6h/24h, 24h
 * volume, buyers and sellers, market cap) and pump.fun's all-time high. Cached five minutes.
 *
 *   DEAD      at ~5% of its high or less and almost nobody trading (< $1k a day)
 *   QUIET     under $10k traded in a day
 *   RUNNING   up 30%+ in 24h
 *   AT HIGHS  within 20% of its all-time high
 *   BLEEDING  down 30%+ in 24h
 *   COOLING   down 10–30% in 24h
 *   STEADY    anything else
 */
export type LifeStage = "dead" | "quiet" | "running" | "at_highs" | "bleeding" | "cooling" | "steady";
export const LIFE_WORD: Record<LifeStage, string> = {
  dead: "DEAD",
  quiet: "QUIET",
  running: "RUNNING",
  at_highs: "AT HIGHS",
  bleeding: "BLEEDING",
  cooling: "COOLING",
  steady: "STEADY",
};
export const LIFE_GOOD: Record<LifeStage, boolean> = { dead: false, quiet: false, running: true, at_highs: true, bleeding: false, cooling: false, steady: true };

export interface CoinLife {
  stage: LifeStage;
  mcap: number | null;
  ath: number | null;
  vs_ath: number | null;
  change: { h1: number | null; h6: number | null; h24: number | null };
  volume_24h: number | null;
  buyers_24h: number | null;
  sellers_24h: number | null;
  /** One plain line: "down 34% today · 6% of its $8.0M high · $120k traded by 410 buyers, 520 sellers". */
  line: string;
}

const num = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const usd = (n: number) => (n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${Math.round(n / 1e3)}k` : `$${Math.round(n)}`);

export async function coinLife(mint: string, cache: KV): Promise<CoinLife | null> {
  const key = `life:${mint}`;
  const hit = await cache.get<CoinLife | null>(key);
  if (hit !== undefined) return hit;
  type Pool = { attributes?: { price_change_percentage?: Record<string, string>; volume_usd?: Record<string, string>; transactions?: Record<string, { buyers?: number; sellers?: number }>; market_cap_usd?: string | null; fdv_usd?: string | null } };
  const [pools, pump] = await Promise.all([
    gtFetch(`/networks/solana/tokens/${mint}/pools?page=1`).then((r) => (r.ok ? r.json() : null)).catch(() => null) as Promise<{ data?: Pool[] } | null>,
    // pump.fun's record, or (refused since 22 Oct 2026) its chain + GMGN stand-in: market cap and ATH either way.
    pumpFunCoin(mint, cache).then((c) => (c ? { ath_market_cap: c.ath_market_cap_usd ?? undefined, usd_market_cap: c.market_cap_usd ?? undefined } : null)).catch(() => null),
  ]);
  const list = pools?.data ?? [];
  if (!list.length && !pump) return null;
  const top = [...list].sort((a, b) => (num(b.attributes?.volume_usd?.h24) ?? 0) - (num(a.attributes?.volume_usd?.h24) ?? 0))[0]?.attributes ?? {};
  const vol = list.reduce((a, p) => a + (num(p.attributes?.volume_usd?.h24) ?? 0), 0);
  const pc = top.price_change_percentage ?? {};
  const change = { h1: num(pc.h1), h6: num(pc.h6), h24: num(pc.h24) };
  const mcap = num(top.market_cap_usd) ?? num(top.fdv_usd) ?? num(pump?.usd_market_cap);
  const ath = num(pump?.ath_market_cap);
  const vsAth = mcap && ath ? Math.min(1, mcap / ath) : null;
  const tx = top.transactions?.h24;
  const h24 = change.h24 ?? 0;
  const stage: LifeStage =
    vol < 1000 && (vsAth == null || vsAth <= 0.05) ? "dead"
      : vol < 10_000 ? "quiet"
        : h24 >= 30 ? "running"
          : vsAth != null && vsAth >= 0.8 ? "at_highs"
            : h24 <= -30 ? "bleeding"
              : h24 <= -10 ? "cooling"
                : "steady";
  const bits = [
    change.h24 != null ? `${change.h24 >= 0 ? "up" : "down"} ${Math.abs(Math.round(change.h24))}% today` : null,
    vsAth != null && ath ? `${Math.round(vsAth * 100)}% of its ${usd(ath)} high` : null,
    `${usd(vol)} traded${tx?.buyers != null ? ` by ${tx.buyers.toLocaleString()} buyers, ${(tx.sellers ?? 0).toLocaleString()} sellers` : ""}`,
  ].filter(Boolean);
  const out: CoinLife = { stage, mcap, ath, vs_ath: vsAth, change, volume_24h: vol, buyers_24h: tx?.buyers ?? null, sellers_24h: tx?.sellers ?? null, line: bits.join(" · ") };
  await cache.set(key, out, 300);
  return out;
}
