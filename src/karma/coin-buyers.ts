import type { KV } from "./cache";
import { recordsFor } from "./holders-now";
import { coinDay } from "./sources/coin-trades";

/**
 * WHO BOUGHT IT: the latest people buying a coin, and what Karma knows about each. It replaces the callout feed
 * (pump.fun's callout list sits behind a Cloudflare challenge since 22 Oct 2026, and no public source has calls):
 * a call is someone telling followers to buy; this is who actually did, minutes ago, and whether they're anyone.
 *
 * From the day's trades (GeckoTerminal, the same read the coin page dissects), newest buy first. Bots are left out
 * and counted: a wallet trading the coin BOT_TRADES+ times in the window is a machine, not a person deciding.
 * Each buyer is judged like a top holder (grade, wallet memory, trading style, platform), from stored facts only.
 */

const MIN_BUY_SOL = 0.1;
const BOT_TRADES = 15;
const SHOW = 20;

export interface Buyer {
  wallet: string;
  handle: string | null;
  /** Unix seconds of the latest buy. */
  last_buy: number;
  buys: number;
  bought_sol: number;
  sold_sol: number;
  grade: string | null;
  karma: number | null;
  /** callouts | apes: graded on calls, or on its own buys. */
  kind: string | null;
  verdict: "bad" | "good" | "unknown";
  tags: string[];
  /** Karma has no grade, dev check or trading style for this wallet yet. */
  unchecked: boolean;
}

export interface CoinBuyers {
  buyers: Buyer[];
  /** Wallets left out for trading like machines, and how many distinct buyers the read saw. */
  bots: number;
  seen: number;
  /** Every trade is in from here; before it, only the bigger ones. */
  full_from: number;
  read_at: number;
}

export async function coinBuyers(mint: string, cache: KV, exclude: Set<string> = new Set()): Promise<CoinBuyers | null> {
  // The day's trades are cached (5 minutes, shared with the dissection); the records are read fresh each time, so a
  // buyer graded in the background shows on the next look.
  const day = await coinDay(mint, 24 * 3600, cache).catch(() => null);
  if (!day) return null;
  const by = new Map<string, { trades: number; buys: number; bought: number; sold: number; last: number }>();
  for (const t of day.trades) {
    const b = by.get(t.wallet) ?? { trades: 0, buys: 0, bought: 0, sold: 0, last: 0 };
    b.trades++;
    if (t.buy) { b.buys++; b.bought += t.sol; b.last = Math.max(b.last, t.at); } else b.sold += t.sol;
    by.set(t.wallet, b);
  }
  const buyers = [...by].filter(([w, b]) => b.buys && b.bought >= MIN_BUY_SOL && !exclude.has(w));
  const people = buyers.filter(([, b]) => b.trades < BOT_TRADES).sort((a, b) => b[1].last - a[1].last).slice(0, SHOW);
  const records = await recordsFor(people.map(([w]) => w)).catch(() => new Map());
  const out: CoinBuyers = {
    buyers: people.map(([w, b]) => {
      const r = records.get(w);
      return {
        wallet: w, handle: r?.handle ?? null, last_buy: b.last, buys: b.buys,
        bought_sol: Math.round(b.bought * 100) / 100, sold_sol: Math.round(b.sold * 100) / 100,
        grade: r?.grade ?? null, karma: r?.karma ?? null, kind: r?.kind ?? null,
        verdict: r?.verdict ?? "unknown", tags: r?.tags ?? [], unchecked: r?.unchecked ?? true,
      };
    }),
    bots: buyers.length - buyers.filter(([, b]) => b.trades < BOT_TRADES).length,
    seen: buyers.length,
    full_from: day.full_from,
    read_at: Math.floor(Date.now() / 1000),
  };
  return out;
}
