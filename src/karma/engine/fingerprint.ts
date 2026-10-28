import type { KV } from "../cache";
import { RateLimiter } from "../http";
import { fetchSolPrice } from "../callouts";
import { onchainTrades } from "../sources/onchain-trades";
import { pumpBlocked } from "../sources/pump-http";
import { pumpLaunchTimes } from "../sources/pumpfun";

/**
 * Live behaviour read for wallets with NO public callouts — the answer to "most pastes
 * aren't in the corpus". A wallet with no audience cannot earn the trust score (there are
 * no followers to dump on), so this is deliberately a DIFFERENT object with a different
 * name: a behavioural fingerprint, never a Karma grade. The card labels it as such.
 *
 * Lifted from scripts/trade-fingerprint.ts (same thresholds — retune there first, then
 * mirror): the wallet's last ~200 trades, read from the chain (sources/onchain-trades.ts), and hold
 * time is the discriminator between a human position trader and a bot. On top of that,
 * a sniper sample: for a handful of the wallet's mints, was their first buy within a
 * minute of the coin's creation? Buying at t=0 repeatedly is coordination, not luck.
 */

const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
  Origin: "https://pump.fun",
  Referer: "https://pump.fun/",
};

// Mirror of scripts/trade-fingerprint.ts TH — keep in lockstep.
const TH = {
  // Dexter's copy, 28 Oct (Pedro: "top it at last 50?"): 200 trades at Dexter's 4 rps can't be walked in 25 s, so rank's
  // top-10 grading timed out on ~85% of wallets (11 of ~70 graded); 50 trades is ~13 s of calls and still days of a bot
  // or weeks of a holder. Karma production keeps 200 (ask karma-c3 before re-vendoring)
  page: 50,
  botTradesPerDay: 40,
  botHoldMin: 5,
  patientHoldMinLo: 30,
  patientHoldMinHi: 14 * 24 * 60,
  patientMaxTradesPerDay: 25,
  patientMinSellRatio: 0.25,
  whaleMaxSellRatio: 0.12,
  paperHoldMinHi: 60,    // a human in and out within the hour, most of the time = paper hands
  paperMinSellRatio: 0.35,
  dumpOneShotShare: 0.7, // ≥70% of exits sell the whole bag (≥80% of it) in one go…
  dumpMinExits: 3,       // …over at least this many exits…
  dumpMinUsd: 300,       // …in sells big enough to move a small coin (median one-shot exit, USD)
  sniperWindowSec: 60,   // first buy within this of coin creation = a snipe
  sniperSampleMints: 8,  // budget: at most this many coin lookups per wallet
};

// Shared keyless budget with everything else that talks to pump.fun from the server.
const limiter = new RateLimiter(1200);

async function pumpFetch(url: string): Promise<Response | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    await limiter.take();
    const res = await fetch(url, { headers: BROWSER_HEADERS });
    if (res.ok) return res;
    if (res.status === 429 || res.status >= 500) {
      limiter.penalize(Math.min(15_000, 2000 * 2 ** attempt));
      continue;
    }
    return res;
  }
  return null;
}

/**
 * Trading styles. "bag-whale" keeps its key (stored reads and the boards use it) and shows as DIAMOND HANDS.
 * dumper: closes most positions by selling the whole bag at once, in size: the rug-shaped exit.
 * paper-hands: a human (not a bot) who is in and out within the hour most of the time.
 */
export type BehaviorClass = "bot/scalper" | "sniper" | "dumper" | "paper-hands" | "patient-trader" | "bag-whale" | "mixed" | "no-data";

export interface BehaviorRead {
  wallet: string;
  klass: BehaviorClass;
  n_trades: number;
  window_hours: number;
  trades_per_day: number;
  distinct_mints: number;
  sell_ratio: number;
  median_hold_min: number | null;
  round_trips: number;
  /** Share of exits where the first sell dumped ≥80% of the bag, and the median USD of those one-shot exits. */
  one_shot_share: number | null;
  one_shot_median_usd: number | null;
  /** Snipe sample: of `sniper_sampled` coins checked, first buy landed <60s after creation. */
  sniped: number;
  sniper_sampled: number;
  /** One plain sentence the card can show. */
  verdict: string;
  checked_at: number;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function classify(f: { n_trades: number; trades_per_day: number; sell_ratio: number; median_hold_min: number | null; sniped: number; sniper_sampled: number; round_trips: number; one_shot_share: number | null; one_shot_median_usd: number | null }): BehaviorClass {
  if (!f.n_trades) return "no-data";
  // Sniping outranks everything: repeated t=0 entries are coordination, whatever the hold time.
  if (f.sniper_sampled >= 3 && f.sniped / f.sniper_sampled >= 0.5) return "sniper";
  if (f.trades_per_day >= TH.botTradesPerDay) return "bot/scalper";
  if (f.median_hold_min !== null && f.median_hold_min < TH.botHoldMin) return "bot/scalper";
  // The rug-shaped exit: whole bags out in one sell, in size, again and again.
  if (f.round_trips >= TH.dumpMinExits && (f.one_shot_share ?? 0) >= TH.dumpOneShotShare && (f.one_shot_median_usd ?? 0) >= TH.dumpMinUsd) return "dumper";
  if (f.sell_ratio <= TH.whaleMaxSellRatio) return "bag-whale";
  if (f.median_hold_min !== null && f.median_hold_min < TH.paperHoldMinHi && f.sell_ratio >= TH.paperMinSellRatio) return "paper-hands";
  if (
    f.median_hold_min !== null &&
    f.median_hold_min >= TH.patientHoldMinLo &&
    f.median_hold_min <= TH.patientHoldMinHi &&
    f.sell_ratio >= TH.patientMinSellRatio &&
    f.trades_per_day <= TH.patientMaxTradesPerDay
  ) return "patient-trader";
  return "mixed";
}

function verdictFor(k: BehaviorClass, f: { trades_per_day: number; median_hold_min: number | null; sniped: number; sniper_sampled: number; sell_ratio: number; one_shot_share: number | null; one_shot_median_usd: number | null; round_trips: number }): string {
  const hold = f.median_hold_min === null ? "unknown hold time" : f.median_hold_min < 60 ? `${Math.round(f.median_hold_min)}min median hold` : `${(f.median_hold_min / 60).toFixed(1)}h median hold`;
  switch (k) {
    case "sniper": return `Aped ${f.sniped} of ${f.sniper_sampled} sampled coins inside the first minute. Entries that early, that often, aren't luck — that's a cabal seat.`;
    case "bot/scalper":
      // Machine pace earns the word "bot"; a fast human is a scalper.
      return f.trades_per_day >= 150 || (f.median_hold_min !== null && f.median_hold_min < 2)
        ? `${Math.round(f.trades_per_day)} trades a day, ${hold}. That's a bot farming the curve, not a trader. Nothing here for a human to copy.`
        : `A scalper: ${Math.round(f.trades_per_day)} trades a day, ${hold}. Fast in, fast out, never a holder to lean on.`;
    case "dumper": return `Dumps the whole bag in one sell on ${Math.round((f.one_shot_share ?? 0) * 100)}% of exits, about $${Math.round(f.one_shot_median_usd ?? 0).toLocaleString()} a time. Holding a coin, that's its whole stake hitting the market at once: whoever holds after eats the drop.`;
    case "paper-hands": return `In and out fast: ${hold}, selling ${Math.round(f.sell_ratio * 100)}% of trades. A human who takes the first exit, not a holder you can lean on.`;
    case "bag-whale": return `Diamond hands: buys and basically never sells (${Math.round(f.sell_ratio * 100)}% of trades). Either conviction or a bagholder who hasn't capitulated. No exit to read yet.`;
    case "patient-trader": return `Human pace: ${hold}, and they actually take profit. The style is copyable. Whether it pays is not something we measured.`;
    case "mixed": return `No clean pattern. ${hold}, ${Math.round(f.trades_per_day)} trades a day. Read the raw trades before you trust anything.`;
    case "no-data": return "No trades on record. Cold wallet, or it trades through multi-hop routes we don't read.";
  }
}

/** ≤ 1 + sniperSampleMints keyless requests per uncached wallet. Cache upstream, always. */
export async function fingerprintWallet(wallet: string, cache: KV, now: number): Promise<BehaviorRead> {
  // The last ~200 trades from the chain (pump.fun's user-trades feed went behind a Cloudflare challenge on 22 Oct 2026).
  // A cold busy wallet gets 25 s of walking; the log keeps it, so the next read (an hour on) starts further along.
  const { trades } = await onchainTrades(wallet, 0, cache, { deadline: Date.now() + 25_000, solUsd: await fetchSolPrice(), maxTrades: TH.page });

  const ts = trades.map((t) => new Date(t.timestamp).getTime() / 1000).filter((x) => Number.isFinite(x));
  const windowHours = ts.length >= 2 ? (Math.max(...ts) - Math.min(...ts)) / 3600 : 0;

  // Per-mint first buy / first sell → round-trip hold times.
  const firstBuy = new Map<string, number>();
  const firstSellAfterBuy = new Map<string, number>();
  for (const t of [...trades].sort((a, b) => +new Date(a.timestamp) - +new Date(b.timestamp))) {
    const at = new Date(t.timestamp).getTime() / 1000;
    if (t.isBuy) {
      if (!firstBuy.has(t.mint)) firstBuy.set(t.mint, at);
    } else if (firstBuy.has(t.mint) && !firstSellAfterBuy.has(t.mint)) {
      firstSellAfterBuy.set(t.mint, at);
    }
  }
  const holds = [...firstSellAfterBuy.entries()].map(([m, sell]) => (sell - firstBuy.get(m)!) / 60);

  // One-shot exits: the first sell after buying takes ≥80% of what was bought so far (the whole bag at once).
  const boughtQty = new Map<string, number>();
  const firstSellSeen = new Set<string>();
  const oneShotUsd: number[] = [];
  let exits = 0;
  for (const t of [...trades].sort((a, b) => +new Date(a.timestamp) - +new Date(b.timestamp))) {
    const qty = Number(t.baseAmount ?? 0);
    if (t.isBuy) boughtQty.set(t.mint, (boughtQty.get(t.mint) ?? 0) + qty);
    else if (boughtQty.get(t.mint) && !firstSellSeen.has(t.mint)) {
      firstSellSeen.add(t.mint);
      exits++;
      if (qty >= 0.8 * boughtQty.get(t.mint)!) oneShotUsd.push(Number(t.amountUsd) || 0);
    }
  }

  // Sniper sample: check the wallet's most recently entered mints against coin creation time.
  const sampled = [...firstBuy.entries()].sort((a, b) => b[1] - a[1]).slice(0, TH.sniperSampleMints);
  let sniped = 0;
  let sniperSampled = 0;
  // Creation time and creator never change: pump.fun's record when it answers, otherwise (Cloudflare since 22 Oct
  // 2026) the curve pool's creation on GeckoTerminal and the curve account's creator, both kept for good.
  // Dexter's copy, 28 Oct: 8 s budget on the launch lookup (keyless Gecko pools/multi + an RPC read per mint); unbounded it
  // pushed walked wallets past rank's 45 s cap. Best-effort like the rest of the sample: what's cached still counts
  const none = new Map<string, { created: number; creator: string | null }>();
  const launches = await Promise.race([pumpLaunchTimes(sampled.map(([m]) => m), cache).catch(() => none), new Promise<typeof none>((r) => setTimeout(() => r(none), 8_000))]);
  for (const [mint, buyAt] of sampled) {
    try {
      let coin = launches.get(mint) ?? null;
      if (!coin && !pumpBlocked()) {
        const cRes = await pumpFetch(`https://frontend-api-v3.pump.fun/coins-v2/${mint}`);
        if (!cRes || !cRes.ok) continue;
        const j = (await cRes.json()) as { created_timestamp?: number; creator?: string };
        if (!j.created_timestamp) continue;
        coin = { created: j.created_timestamp > 1e12 ? j.created_timestamp / 1000 : j.created_timestamp, creator: j.creator ?? null };
        await cache.set(`launcht:${mint}`, coin);
      }
      if (!coin) continue;
      // Buying your own launch at second zero is launching, not sniping.
      if (coin.creator === wallet) continue;
      const created = coin.created;
      sniperSampled++;
      if (buyAt - created <= TH.sniperWindowSec && buyAt >= created) sniped++;
    } catch {
      // sampling is best-effort; a failed lookup just shrinks the sample, never fakes a result
    }
  }

  const sells = trades.filter((t) => !t.isBuy).length;
  const f = {
    n_trades: trades.length,
    trades_per_day: windowHours > 0 ? trades.length / (windowHours / 24) : trades.length,
    distinct_mints: new Set(trades.map((t) => t.mint)).size,
    sell_ratio: trades.length ? sells / trades.length : 0,
    median_hold_min: median(holds),
    round_trips: holds.length,
    one_shot_share: exits ? oneShotUsd.length / exits : null,
    one_shot_median_usd: median(oneShotUsd),
    sniped,
    sniper_sampled: sniperSampled,
  };
  const klass = classify(f);
  return { wallet, klass, ...f, window_hours: Math.round(windowHours * 10) / 10, verdict: verdictFor(klass, f), checked_at: now };
}
