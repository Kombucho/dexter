import type { KV } from "../cache";
import { swapPage, type CoinTrade } from "../side-wallets";
import { pumpFrontFetch } from "./pump-http";
import { pumpFunCoin, pumpFunLaunch } from "./pumpfun";
import { coinDay } from "./coin-trades";
import { recordSightings, type Sighting } from "../wallet-memory";
import { fetchJson } from "../http";
import { getSolPriceUsd } from "./dexscreener";
import { twinVoices } from "../twins";

/**
 * Dissecting a coin's last day from its own trades (pump.fun's per-coin swap feed, which carries every trade's
 * wallet, SOL, token amount and USD price). Three reads:
 *
 *   moves      the big dips and pumps: the price path rebuilt from the trades, every swing of MOVE_PCT or more
 *              inside an hour, and who drove each one (the wallets that sold into a dip or bought the pump).
 *   clusters   identical buys: several different wallets buying the same SOL amount within minutes. That is how a
 *              group spreads one bag over many wallets. What they still hold comes from their net tokens.
 *   flow       who is buying now: unique buyers and sellers, and how much of the buying came from a few wallets.
 *
 * Coverage is honest: a busy coin's day may not fit the pages read; `complete` and `from` say how far back we got.
 */

const WINDOW_S = 24 * 3600;
const MAX_PAGES = 25;
const TTL_S = 5 * 60;
const BUCKET_S = 300;
export const MOVE_PCT = 0.2;
const MOVE_MAX_S = 3600;
const CLUSTER_MIN = 4;
const CLUSTER_SPAN_S = 600;

export interface Actor { wallet: string; sol: number; tokens: number; pct_supply: number | null; trades: number; sig: string | null; big: number }
export interface Move {
  kind: "dip" | "pump";
  from: number;
  to: number;
  /** Price change across the move, e.g. -0.34. */
  change: number;
  /** Market cap at the start and end of the move, when supply is known. */
  mcap_from: number | null;
  mcap_to: number | null;
  /** SOL traded in the move's direction (sold in a dip, bought in a pump), and the top wallets behind it. */
  volume_sol: number;
  actors: Actor[];
  /** Share of the move's directional volume done by the single biggest wallet. */
  top_share: number;
}
export interface Cluster { sol: number; wallets: string[]; first: number; last: number; tokens: number; pct_supply: number | null; still_pct: number | null; sigs: Record<string, string> }
export interface Dissection {
  mint: string;
  from: number;
  to: number;
  complete: boolean;
  trades_read: number;
  supply: number | null;
  price_now: number | null;
  mcap_now: number | null;
  change_24h: number | null;
  moves: Move[];
  clusters: Cluster[];
  /** voices: the buyers once twin wallets (lib/karma/twins.ts) count as one; set only when a twin pair bought. */
  flow: { buyers: number; sellers: number; buy_sol: number; sell_sol: number; top5_buy_share: number; new_holders: number; voices?: number; twin_pairs?: number };
  /** Read from GeckoTerminal's trade list instead of pump.fun's feed: every trade from `full_from`, the bigger ones
   *  (USD 50 / 300 / 1,500 and up) before it. Flow counts and per-wallet sums before `full_from` are partial. */
  source?: "geckoterminal";
  full_from?: number;
  /** What the `sol` amounts are in: SOL on Solana, the chain's native coin (ETH, HYPE…) on EVM. Absent = SOL. */
  unit?: string;
  /** Per wallet over the window read (wallets that moved 0.3+ SOL): SOL in and out, net tokens. */
  wallets: Record<string, { buy_sol: number; sell_sol: number; net_tokens: number }>;
}

async function supplyOf(mint: string, cache: KV): Promise<number | null> {
  const key = `supply:${mint}`;
  const hit = await cache.get<number | null>(key);
  if (hit !== undefined && hit !== null) return hit;
  if (mint.startsWith("0x")) return (await pumpFunLaunch(mint, cache))?.supply ?? null;
  const res = await pumpFrontFetch(`https://frontend-api-v3.pump.fun/coins-v2/${mint}`, 6000).catch(() => null);
  const j = res?.ok ? ((await res.json().catch(() => null)) as { total_supply?: number; base_decimals?: number } | null) : null;
  // Refused (Cloudflare since 22 Oct 2026): the curve account's supply, through pumpFunCoin's chain read.
  const s = j?.total_supply ? j.total_supply / 10 ** (j.base_decimals ?? 6) : ((await pumpFunCoin(mint, cache).catch(() => null))?.supply ?? null);
  await cache.set(key, s, 24 * 3600);
  return s;
}

async function readDay(mint: string, cache: KV): Promise<{ trades: CoinTrade[]; complete: boolean; from: number; to: number; full_from?: number; source?: "geckoterminal" } | null> {
  const to = Math.floor(Date.now() / 1000);
  const start = to - WINDOW_S;
  const trades: CoinTrade[] = [];
  let cursor: string | null = null;
  let complete = false;
  for (let p = 0; p < MAX_PAGES; p++) {
    const page = await swapPage(mint, cursor);
    if (!page) {
      if (!p) {
        // pump.fun's feed refused (Cloudflare since 22 Oct 2026): GeckoTerminal's trades, every one for the latest
        // stretch and the bigger ones for the rest of the day, so the price path and who drove it still cover the day.
        if (mint.startsWith("0x")) return null;
        const g = await coinDay(mint, WINDOW_S, cache).catch(() => null);
        return g ? { trades: g.trades, complete: g.complete, from: g.from, to: g.to, full_from: g.full_from, source: "geckoterminal" } : null;
      }
      break;
    }
    trades.push(...page.trades.filter((t) => t.at >= start));
    const last = page.trades.at(-1)?.at;
    if (!page.trades.length || last === undefined || last < start || !page.next) {
      complete = true;
      break;
    }
    cursor = page.next;
  }
  trades.sort((a, b) => a.at - b.at);
  return { trades, complete, from: complete ? start : trades[0]?.at ?? to, to };
}

/** Last USD price in each 5-minute bucket, carried forward. */
/** Buyers once twin wallets count as one; nothing when no twin pair bought (older stored reads lack it too). */
function twinFlow(buyers: Iterable<string>): { voices?: number; twin_pairs?: number } {
  const t = twinVoices(buyers);
  return t.pairs.length ? { voices: t.voices, twin_pairs: t.pairs.length } : {};
}

function series(trades: CoinTrade[], from: number, to: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let i = 0;
  let last: number | null = null;
  for (let t = from - (from % BUCKET_S); t <= to; t += BUCKET_S) {
    while (i < trades.length && trades[i].at < t + BUCKET_S) {
      if (trades[i].price_usd) last = trades[i].price_usd!;
      i++;
    }
    if (last !== null) out.push([t, last]);
  }
  return out;
}

/** Swings of MOVE_PCT or more within an hour: from each local turn, the furthest point reached inside the hour. */
function findMoves(s: Array<[number, number]>): Array<{ kind: "dip" | "pump"; from: number; to: number; p0: number; p1: number }> {
  const found: Array<{ kind: "dip" | "pump"; from: number; to: number; p0: number; p1: number }> = [];
  let i = 0;
  while (i < s.length - 1) {
    const [t0, p0] = s[i];
    let best = i;
    for (let j = i + 1; j < s.length && s[j][0] - t0 <= MOVE_MAX_S; j++) {
      if (Math.abs(s[j][1] / p0 - 1) > Math.abs(s[best][1] / p0 - 1)) best = j;
    }
    const ch = s[best][1] / p0 - 1;
    if (best > i && (ch >= MOVE_PCT * 1.25 || ch <= -MOVE_PCT)) {
      found.push({ kind: ch > 0 ? "pump" : "dip", from: t0, to: s[best][0] + BUCKET_S, p0, p1: s[best][1] });
      i = best;
    } else i++;
  }
  return found.sort((a, b) => Math.abs(b.p1 / b.p0 - 1) - Math.abs(a.p1 / a.p0 - 1)).slice(0, 6).sort((a, b) => a.from - b.from);
}

/** CoinGecko ids for the native coins EVM trades are valued in. */
const NATIVE_CG: Record<string, string> = { ETH: "ethereum", HYPE: "hyperliquid", BNB: "binancecoin", AVAX: "avalanche-2" };

/** The native coin's USD price through the last day (CoinGecko, ~5-minute points), for pricing each trade then. */
async function nativeDay(symbol: string, cache: KV): Promise<Array<[number, number]> | null> {
  const id = NATIVE_CG[symbol];
  if (!id) return null;
  const key = `native_day:${id}`;
  const hit = await cache.get<Array<[number, number]>>(key);
  if (hit) return hit;
  const j = await fetchJson<{ prices?: Array<[number, number]> }>(`https://api.coingecko.com/api/v3/coins/${id}/market_chart?vs_currency=usd&days=1`, {}).catch(() => null);
  const pts = (j?.prices ?? []).map(([ms, p]) => [Math.floor(ms / 1000), p] as [number, number]).filter(([, p]) => p > 0);
  if (!pts.length) return null;
  await cache.set(key, pts, 600);
  return pts;
}

/**
 * An EVM coin's trades in its native coin: the feed carries USD only, so each trade is priced back at the native
 * price of its moment (not today's, which would turn a 0.01 ETH app preset into an "odd" 0.0103). Thresholds
 * keep their SOL meaning through the SOL/native ratio. Null when no native price is readable.
 */
async function evmUnit(symbol: string, trades: CoinTrade[], cache: KV): Promise<{ scale: number } | null> {
  const [pts, solUsd] = await Promise.all([nativeDay(symbol, cache), getSolPriceUsd(cache)]);
  if (!pts || !solUsd) return null;
  let j = 0;
  for (const t of trades) {
    while (j + 1 < pts.length && pts[j + 1][0] <= t.at) j++;
    t.sol = (t.usd ?? 0) / pts[j][1];
  }
  return { scale: solUsd / pts[pts.length - 1][1] };
}

export async function dissect(mint: string, cache: KV, native: string | null = null): Promise<Dissection | null> {
  const key = `dissect:${mint}`;
  const hit = await cache.get<Dissection>(key);
  if (hit) return hit;
  const [day, supply] = await Promise.all([readDay(mint, cache), supplyOf(mint, cache)]);
  if (!day) return null;
  const { trades } = day;
  // SOL thresholds (0.2 SOL to count a buy, 0.3 SOL to list a wallet) carried into the native coin on EVM.
  const evm = mint.startsWith("0x") && native ? await evmUnit(native, trades, cache) : null;
  if (mint.startsWith("0x") && !evm) return null;
  const k = evm?.scale ?? 1;
  const pct = (tokens: number) => (supply ? Math.round((tokens / supply) * 1e4) / 100 : null);
  const s = series(trades, day.from, day.to);
  const priceNow = trades.at(-1)?.price_usd ?? null;

  const moves: Move[] = findMoves(s).map((m) => {
    const inMove = trades.filter((t) => t.at >= m.from && t.at < m.to && t.buy === (m.kind === "pump"));
    const by = new Map<string, Actor>();
    for (const t of inMove) {
      const a = by.get(t.wallet) ?? { wallet: t.wallet, sol: 0, tokens: 0, pct_supply: null, trades: 0, sig: null, big: 0 };
      if (t.sol > a.big) { a.big = t.sol; a.sig = t.sig; }
      a.sol += t.sol;
      a.tokens += t.tokens ?? 0;
      a.trades++;
      by.set(t.wallet, a);
    }
    const actors = [...by.values()].map((a) => ({ ...a, pct_supply: pct(a.tokens) })).sort((a, b) => b.sol - a.sol);
    const vol = actors.reduce((x, a) => x + a.sol, 0);
    return {
      kind: m.kind, from: m.from, to: m.to, change: m.p1 / m.p0 - 1,
      mcap_from: supply ? m.p0 * supply : null, mcap_to: supply ? m.p1 * supply : null,
      volume_sol: vol, actors: actors.slice(0, 5), top_share: vol ? actors[0].sol / vol : 0,
    };
  });

  // Identical buys: the same SOL amount (to 0.01) from CLUSTER_MIN+ different wallets inside CLUSTER_SPAN_S.
  const net = new Map<string, number>();
  for (const t of trades) net.set(t.wallet, (net.get(t.wallet) ?? 0) + (t.buy ? 1 : -1) * (t.tokens ?? 0));
  const groups = new Map<string, CoinTrade[]>();
  // Round amounts (multiples of 0.05 SOL) are trading apps' quick-buy presets: thousands of strangers press the
  // same 0.1 SOL button. A group shows itself in an odd amount repeated exactly, like 1.37 SOL six times.
  // EVM amounts are priced back from USD, so they match a preset within 0.5% (ETH presets: steps of 0.005), and
  // "identical" means equal to three significant figures rather than to the cent.
  const preset = evm
    ? (x: number) => Math.abs(x / 0.005 - Math.round(x / 0.005)) < 0.005 * Math.max(1, Math.round(x / 0.005))
    : (x: number) => Math.abs(x * 20 - Math.round(x * 20)) < 1e-6;
  const amountKey = (x: number) => (evm ? x.toPrecision(3) : x.toFixed(2));
  for (const t of trades) if (t.buy && t.sol >= 0.2 * k && !preset(t.sol)) groups.set(amountKey(t.sol), [...(groups.get(amountKey(t.sol)) ?? []), t]);
  const clusters: Cluster[] = [];
  for (const [amt, g] of groups) {
    for (let i = 0; i < g.length; i++) {
      const win = g.filter((t) => t.at >= g[i].at && t.at - g[i].at <= CLUSTER_SPAN_S);
      const wallets = [...new Set(win.map((t) => t.wallet))];
      const bought = win.reduce((x, t) => x + (t.tokens ?? 0), 0);
      if (wallets.length >= CLUSTER_MIN && (!supply || bought / supply >= 0.001)) {
        const tokens = win.reduce((x, t) => x + (t.tokens ?? 0), 0);
        const still = wallets.reduce((x, w) => x + Math.max(0, net.get(w) ?? 0), 0);
        const sigs = Object.fromEntries(win.map((t) => [t.wallet, t.sig]));
        clusters.push({ sol: Number(amt), wallets, first: win[0].at, last: win.at(-1)!.at, tokens, pct_supply: pct(tokens), still_pct: pct(still), sigs });
        i += win.length - 1;
      }
    }
  }
  clusters.sort((a, b) => b.wallets.length - a.wallets.length);

  const buyers = new Map<string, number>();
  const sellers = new Set<string>();
  let buySol = 0, sellSol = 0;
  for (const t of trades) {
    if (t.buy) { buyers.set(t.wallet, (buyers.get(t.wallet) ?? 0) + t.sol); buySol += t.sol; }
    else { sellers.add(t.wallet); sellSol += t.sol; }
  }
  const top5 = [...buyers.values()].sort((a, b) => b - a).slice(0, 5).reduce((x, v) => x + v, 0);
  const newHolders = [...net.entries()].filter(([w, v]) => v > 0 && buyers.has(w) && !sellers.has(w)).length;

  const perWallet: Dissection["wallets"] = {};
  for (const t of trades) {
    const w = (perWallet[t.wallet] ??= { buy_sol: 0, sell_sol: 0, net_tokens: 0 });
    if (t.buy) w.buy_sol += t.sol; else w.sell_sol += t.sol;
    w.net_tokens += (t.buy ? 1 : -1) * (t.tokens ?? 0);
  }
  for (const [w, v] of Object.entries(perWallet)) if (v.buy_sol + v.sell_sol < 0.3 * k) delete perWallet[w];

  const first = s[0]?.[1] ?? null;
  const out: Dissection = {
    mint, from: day.from, to: day.to, complete: day.complete, trades_read: trades.length, supply,
    ...(day.source ? { source: day.source, full_from: day.full_from } : {}),
    price_now: priceNow, mcap_now: priceNow && supply ? priceNow * supply : null,
    change_24h: first && priceNow ? priceNow / first - 1 : null,
    moves, clusters: clusters.slice(0, 5),
    flow: { buyers: buyers.size, sellers: sellers.size, buy_sol: buySol, sell_sol: sellSol, top5_buy_share: buySol ? top5 / buySol : 0, new_holders: newHolders, ...twinFlow(buyers.keys()) },
    wallets: perWallet,
    ...(evm && native ? { unit: native } : {}),
  };
  await cache.set(key, out, TTL_S);
  await remember(mint, out).catch(() => 0);
  return out;
}

/**
 * Into wallet memory, so it builds up coin after coin: the wallets that drove a move (a big share of it, or a
 * real slice of supply), and every member of an identical-buy group. Each with the transaction that shows it.
 */
async function remember(mint: string, d: Dissection): Promise<number> {
  const items: Array<{ wallet: string; s: Sighting }> = [];
  for (const m of d.moves) {
    for (const a of m.actors) {
      const share = m.volume_sol ? a.sol / m.volume_sol : 0;
      if (share < 0.15 && (a.pct_supply ?? 0) < 0.2) continue;
      items.push({ wallet: a.wallet, s: { kind: m.kind === "dip" ? "dip_seller" : "pump_buyer", mint, at: m.from, pct: a.pct_supply, sol: Math.round(a.sol * 100) / 100, sig: a.sig } });
    }
  }
  for (const c of d.clusters) {
    const id = `${c.sol}@${c.first}`;
    for (const w of c.wallets) items.push({ wallet: w, s: { kind: "buy_cluster", mint, at: c.first, with: id, sol: c.sol, pct: c.pct_supply, sig: c.sigs[w] ?? null } });
  }
  return items.length ? recordSightings(items) : 0;
}
