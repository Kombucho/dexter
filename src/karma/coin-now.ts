import type { KV } from "./cache";
import type { CoinScan } from "./engine/coin";
import { getLeaderboard } from "./data";
import { getStoredBoardReportsFor } from "./caller-store";
import { holdersNow } from "./holders-now";
import { dissect, type Dissection } from "./sources/dissect";
import { getCandles } from "./sources/geckoterminal";
import { resolveTopPool } from "./sources/ta";
import { getTokenMeta } from "./sources/dexscreener";
import { pumpFunCandles, pumpFunLaunch } from "./sources/pumpfun";
import { coinTimeline, type Timeline } from "./coin-timeline";
import { isFarmFanout } from "./engine/coin";
import { crewsAmong } from "./co-crews";
import { walletsCoinTrades } from "./sources/coin-trades";
import { gmgnTopHolders } from "./sources/gmgn";
import { db } from "./db";

/**
 * A coin, now: the bins the coin page leads with once the launch is history.
 *   who holds it now, when each got in and at what market cap, what Karma knows about them, and their last day;
 *   which insider groups are still in (wallets the deployer funded, first-hour buyers, the crew seen across sibling
 *   coins, the dev) and how much they hold today;
 *   the last day dissected (sources/dissect.ts): the big moves and who drove them, identical-amount buy groups,
 *   and whether the buying is broad or a few wallets.
 */

const HOUR = { timeframe: "hour" as const, aggregate: 1, seconds: 3600 } as { timeframe: "hour" | "minute"; aggregate: number; seconds: number };
const MIN5 = { timeframe: "minute" as const, aggregate: 5, seconds: 300 } as typeof HOUR;

export interface NowHolder {
  wallet: string;
  pct: number;
  handle: string | null;
  verdict: string;
  tags: string[];
  /** Seconds after launch they first got in, how (buy or a transfer in), and the market cap then. */
  in_after_s: number | null;
  via: string | null;
  entry_mcap: number | null;
  /** Their last day, from the trades read. */
  /** paid_by: another wallet signed and paid for this holder's trades (a relayer, or a wallet buying into it). */
  day: { buy_sol: number; sell_sol: number; net_tokens: number; paid_by?: string | null } | null;
  links: string[];
}
export interface InsiderGroup { label: string; wallets: number; pct: number; note: string }
export interface Graded { grade: string | null; karma: number | null; handle: string | null }
export interface CoinNow {
  age_s: number | null;
  holders_n: number | null;
  scanned_at: number;
  holders: NowHolder[];
  insiders: InsiderGroup[];
  dissection: Dissection | null;
  graded: Record<string, Graded>;
  /** Insider links for any wallet named in a move or a buy group (deployer-funded, sibling crew, first hour, top holder). */
  linked: Record<string, string[]>;
  /** How it aged: one row per rung (1–6h, 12/18h, 1–7d, 2/3w, 30d). Pump.fun coins only. */
  timeline: Timeline | null;
}

/**
 * Market cap at each time, for a pump.fun coin: pump's own USD candles (curve and PumpSwap as one series) × its
 * supply. The finest candles that reach back to the moment: 1m near launch, 5m, then 1h. Null when pump can't say.
 */
async function pumpEntryMcaps(mint: string, times: number[], cache: KV): Promise<Map<number, number> | null> {
  const coin = await pumpFunLaunch(mint, cache);
  if (!coin) return null;
  const out = new Map<number, number>();
  const series = await Promise.all((["1m", "5m", "1h"] as const).map((i) => pumpFunCandles(mint, coin.created_ms, i, cache)));
  if (!series.some((x) => x.length)) return null;
  for (const t of times) {
    for (const cs of series) {
      const step = cs.length > 1 ? cs[1].t - cs[0].t : 60;
      const hit = cs.length && t >= cs[0].t && t < cs[cs.length - 1].t + step ? [...cs].reverse().find((x) => x.t <= t) : null;
      if (hit) {
        out.set(t, Math.round(hit.o * coin.supply));
        break;
      }
    }
  }
  return out;
}

/** Below this a pool's candles are dust trades, not the market (a $24 Meteora pool priced $Twin at 3.9x). */
const CANDLE_POOL_MIN_LIQ_USD = 1000;

/**
 * Price ratio (then ÷ now) at each time, from USD hourly candles of the pools the coin really trades in (the
 * pump.fun curve before migration, the AMM after); × mcap now = mcap then. USD, not the pool's own quote: one
 * PUMP-quoted pool beside a SOL one put early $Twin buyers at a $27M cap. A time before the first candle stays unknown.
 */
async function priceRatios(mint: string, times: number[], cache: KV): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!times.length) return out;
  const meta = await getTokenMeta(mint, cache).catch(() => null);
  const pools = (meta?.pools ?? [])
    .filter((p) => p.dexId === "pumpfun" || p.liquidityUsd >= CANDLE_POOL_MIN_LIQ_USD)
    .map((p) => p.address)
    .slice(0, 3);
  if (!pools.length) {
    const top = await resolveTopPool("solana", mint, cache).catch(() => null);
    if (top) pools.push(top);
  }
  const now = Math.floor(Date.now() / 1000);
  // Hourly closes for the price now and for late entries; 5-minute opens for entries near launch, where a coin can
  // go from $5k to $1M inside one hour and an hourly close would put every early buyer at the top.
  const read = async (tf: typeof HOUR, from: number, to: number, pages: number) => {
    const byT = new Map<number, { o: number; c: number }>();
    for (const pool of pools) {
      const cs = await getCandles(pool, mint, tf, from, to, cache, pages, "usd", 1).catch(() => []);
      for (const c of cs) if (!byT.has(c.t)) byT.set(c.t, { o: c.o, c: c.c });
    }
    return [...byT].sort((a, b) => a[0] - b[0]);
  };
  const hourly = await read(HOUR, Math.min(...times) - 3600, now, 2);
  if (!hourly.length) return out;
  const last = hourly[hourly.length - 1][1].c;
  if (!(last > 0)) return out;
  const early = times.filter((t) => t - Math.min(...times) <= 2 * 86400);
  const fine = early.length ? await read(MIN5, Math.min(...early) - 300, Math.max(...early) + 300, 1) : [];
  for (const t of times) {
    const f = fine.length && t >= fine[0][0] ? [...fine].reverse().find((x) => x[0] <= t) : null;
    if (f && t - f[0] < 300) {
      out.set(t, f[1].o / last);
      continue;
    }
    if (t < hourly[0][0]) continue;
    const h = [...hourly].reverse().find((x) => x[0] <= t);
    if (h) out.set(t, h[1].o / last);
  }
  return out;
}

/** Karma's grade for any wallets: the committed board, overlaid with live-scored lookups. */
async function gradesFor(wallets: string[]): Promise<Record<string, Graded>> {
  const board = getLeaderboard();
  const file = new Map([...board.highest, ...board.shame, ...board.unproven].map((r) => [r.wallet, r]));
  const live = await getStoredBoardReportsFor(wallets).catch(() => new Map());
  const out: Record<string, Graded> = {};
  for (const w of wallets) {
    const l = live.get(w) as { handle?: string | null; trust?: { grade?: string; karma?: number } } | undefined;
    const f = file.get(w);
    const grade = l?.trust?.grade ?? f?.grade ?? null;
    if (grade || f || l) out[w] = { grade, karma: l?.trust?.karma ?? f?.karma ?? null, handle: l?.handle ?? f?.handle ?? null };
  }
  return out;
}

export async function coinNow(mint: string, scan: CoinScan, cache: KV): Promise<CoinNow> {
  const [hn, dis, timeline] = await Promise.all([
    holdersNow(mint, scan.holders, scan.checked_at).catch(() => null),
    dissect(mint, cache, scan.market?.native_symbol ?? null).catch(() => null),
    coinTimeline(mint, cache).catch(() => null),
  ]);
  const rows = (hn?.rows ?? []).slice(0, 20);
  const en = scan.holder_entry ?? null;
  // The day's trades came from GeckoTerminal (pump.fun's feed refused since 22 Oct 2026), where a holder's mid-size
  // trades before the latest stretch can be missing, or nothing was read: each listed holder's last day from its own
  // token account instead, exact. Holders the chain read didn't reach keep the trade-list sums.
  const chainDay = !mint.startsWith("0x") && (!dis || dis.source)
    ? await walletsCoinTrades(rows.map((r) => r.wallet), mint, Math.floor(Date.now() / 1000) - 24 * 3600, cache, Date.now() + 20_000).catch(() => new Map())
    : new Map();
  const dayOf = (w: string): NowHolder["day"] => {
    const ts = chainDay.get(w);
    if (!ts) return dis?.wallets[w] ?? null;
    const d: NonNullable<NowHolder["day"]> = { buy_sol: 0, sell_sol: 0, net_tokens: 0, paid_by: null };
    const payers = new Map<string, number>();
    for (const t of ts) {
      if (t.buy) d.buy_sol += t.sol; else d.sell_sol += t.sol;
      d.net_tokens += (t.buy ? 1 : -1) * (t.tokens ?? 0);
      if (t.via) payers.set(t.via, (payers.get(t.via) ?? 0) + t.sol);
    }
    d.paid_by = [...payers].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    return d.buy_sol + d.sell_sol >= 0.3 ? d : null;
  };
  const entry = new Map((en?.entries ?? []).map((e) => [e.wallet, e]));
  const launch = en?.launch_t ?? (scan.age_seconds != null ? scan.checked_at - scan.age_seconds : null);

  // Insider groups, by what they hold now (the holder book), not what they did at launch.
  const holding = new Map(scan.holders.map((h) => [h.wallet, h.pct_supply]));
  const fan = scan.creator_fanout ?? (scan.dev as { fanout?: CoinScan["creator_fanout"] } | null)?.fanout ?? null;
  const funded = new Set(fan?.recipients_sample ?? []);
  // A farm purse drains itself; a rich wallet that barely spent is just active (engine/coin.ts isFarmFanout).
  const farm = isFarmFanout(fan);
  const fundedWord = farm ? "funded by the deployer's farm purse" : "got SOL from the deployer's wallet";
  const fundedNote = !fan
    ? ""
    : farm
      ? `it seeded ${fan.distinct_recipients}+ wallets (${fan.dispensed_sol} SOL out) and holds ${Math.round(fan.balance_sol ?? 0)} SOL: a farm purse`
      : `it sent ${fan.dispensed_sol} SOL to ${fan.distinct_recipients} wallets and still holds ${Math.round(fan.balance_sol ?? 0)} SOL: an active wallet, not a farm`;
  const firstHour = new Set((en?.entries ?? []).filter((e) => e.after_launch_s != null && e.after_launch_s <= 3600).map((e) => e.wallet));
  const sib = (scan as { sibling_overlap?: { siblings?: Array<{ wallets?: Array<{ wallet: string }> }> } }).sibling_overlap;
  const crew = new Set((sib?.siblings ?? []).flatMap((x) => (x.wallets ?? []).map((w) => w.wallet)));
  const group = (label: string, set: Set<string>, note: string): InsiderGroup | null => {
    const held = [...set].filter((w) => holding.has(w));
    return set.size ? { label, wallets: held.length, pct: Math.round(held.reduce((a, w) => a + (holding.get(w) ?? 0), 0) * 100) / 100, note } : null;
  };
  // Crews across coins (seed/co_crews.json): wallets seen together on 5+ other coins, now holding this one.
  const crewHits = crewsAmong(holding.keys());
  const crewOf = new Map(crewHits.flatMap(({ crew, here }) => here.map((w) => [w, crew.id] as const)));
  const crewGroups: InsiderGroup[] = crewHits.map(({ crew, here }) => ({
    label: `Crew #${crew.id}: ${crew.wallets.length} wallets together on ${crew.together} coins`,
    wallets: here.length,
    pct: Math.round(here.reduce((a, w) => a + (holding.get(w) ?? 0), 0) * 100) / 100,
    note: crew.tier === "proven" ? "proven: same first funder" : `${crew.min_ratio}× more often than chance`,
  }));
  const insiders = [
    ...crewGroups,
    group(fundedWord[0].toUpperCase() + fundedWord.slice(1), funded, fundedNote),
    group("Got in within the first hour", firstHour, "of today's top holders"),
    group("Seen across sibling coins", crew, "the same wallets holding this coin's sibling launches"),
    scan.dev ? { label: "The dev", wallets: scan.dev.holds_pct > 0 ? 1 : 0, pct: Math.round(scan.dev.holds_pct * 100) / 100, note: "the deployer's own bag" } : null,
  ].filter((g): g is InsiderGroup => !!g);

  // Entry market cap: the hourly price at the moment each top holder got in, scaled to today's market cap.
  const mcapNow = dis?.mcap_now ?? null;
  const times = rows.map((r) => entry.get(r.wallet)?.entry_t).filter((t): t is number => !!t);
  const pumpMcaps = times.length ? await pumpEntryMcaps(mint, times, cache) : null;
  const ratio = !pumpMcaps && mcapNow ? await priceRatios(mint, times, cache) : new Map<number, number>();
  const entryMcap = (t: number | null | undefined) =>
    !t ? null : pumpMcaps ? (pumpMcaps.get(t) ?? null) : mcapNow && ratio.has(t) ? Math.round(mcapNow * ratio.get(t)!) : null;

  const holders: NowHolder[] = rows.map((r) => {
    const e = entry.get(r.wallet);
    const links = [
      funded.has(r.wallet) ? fundedWord : null,
      crew.has(r.wallet) ? "seen across sibling coins" : null,
      firstHour.has(r.wallet) ? "first hour" : null,
      crewOf.has(r.wallet) ? `crew #${crewOf.get(r.wallet)}` : null,
    ].filter((x): x is string => !!x);
    return {
      wallet: r.wallet, pct: r.pct, handle: r.handle, verdict: r.verdict, tags: r.tags,
      in_after_s: e?.after_launch_s ?? null, via: e?.via ?? null,
      entry_mcap: entryMcap(e?.entry_t),
      day: dayOf(r.wallet),
      links,
    };
  });

  const actors = [...new Set([...(dis?.moves ?? []).flatMap((m) => m.actors.map((a) => a.wallet)), ...(dis?.clusters ?? []).flatMap((c) => c.wallets)])];
  const graded = await gradesFor(actors);
  const rank = new Map(rows.map((r, i) => [r.wallet, i + 1]));
  const linked: Record<string, string[]> = {};
  for (const w of actors) {
    const l = [
      rank.has(w) ? `top holder #${rank.get(w)}` : null,
      funded.has(w) ? fundedWord : null,
      crew.has(w) ? "seen across sibling coins" : null,
      scan.dev?.wallet === w ? "the dev" : null,
    ].filter((x): x is string => !!x);
    if (l.length) linked[w] = l;
  }
  return { linked, age_s: launch ? Math.floor(Date.now() / 1000) - launch : scan.age_seconds, holders_n: scan.summary?.holder_count ?? null, scanned_at: scan.checked_at, holders, insiders, dissection: dis, graded, timeline };
}

// ── Overlap with the scan ────────────────────────────────────────────────────────────────────────────────────
// A fresh coin used to wait twice: ~2 min for the scan, then ~1.7 min more for this read, which the page asks for
// only after the scan renders (measured live 23 Oct 2026: 114 + 106 s). Its slow parts don't need the scan: the day's
// trades, the candles, the top holders' own trades. So they start with the scan, the finished read is stored
// (`coinnow:<mint>`, 5 minutes), and the /now route serves that copy, or waits for one being built, instead of
// starting over on whichever instance the page's request lands on.

const NOW_TTL_MS = 5 * 60_000;
const PENDING_MS = 4 * 60_000;
const key = (mint: string) => `coinnow:${mint}`;
type StoredNow = { at: number; now?: CoinNow; pending?: boolean };

async function readStoredNow(mint: string): Promise<StoredNow | null> {
  const c = db();
  if (!c) return null;
  const { data } = await c.from("wallet_facts").select("v").eq("key", key(mint)).maybeSingle().then((r) => r, () => ({ data: null }));
  return (data?.v as StoredNow | undefined) ?? null;
}

async function writeStoredNow(mint: string, v: StoredNow): Promise<void> {
  await db()?.from("wallet_facts").upsert({ key: key(mint), v, exp: new Date(Date.now() + NOW_TTL_MS).toISOString(), updated_at: new Date().toISOString() }, { onConflict: "key" }).then(() => undefined, () => undefined);
}

/**
 * Start the slow reads for a coin being scanned. Returns the promise for after(): await it, then finishNow.
 * Best effort throughout: a failure here only means the page's read does the work itself, as before.
 */
export function prewarmNow(mint: string, cache: KV): Promise<unknown> {
  if (mint.startsWith("0x")) return Promise.resolve();
  void writeStoredNow(mint, { at: Date.now(), pending: true });
  const since = Math.floor(Date.now() / 1000) - 24 * 3600;
  return Promise.allSettled([
    dissect(mint, cache),
    coinTimeline(mint, cache),
    gmgnTopHolders(mint, cache).then((rows) =>
      rows ? walletsCoinTrades(rows.filter((r) => r.addr_type === 0).slice(0, 20).map((r) => r.address), mint, since, cache, Date.now() + 25_000) : null,
    ),
  ]);
}

/** After the scan: build the read on the warm caches and store it for the page's request. */
export async function finishNow(mint: string, scan: CoinScan, cache: KV, warm: Promise<unknown>): Promise<void> {
  if (!scan.eligible || !scan.holders?.length) return writeStoredNow(mint, { at: Date.now() });
  await warm.catch(() => undefined);
  const now = await coinNow(mint, scan, cache).catch(() => null);
  await writeStoredNow(mint, now ? { at: Date.now(), now } : { at: Date.now() });
}

/** The stored read when fresh; when one is being built, wait for it (up to `waitMs`). Null: build it here. */
export async function storedNow(mint: string, scannedAt: number, waitMs = 150_000): Promise<CoinNow | null> {
  const until = Date.now() + waitMs;
  for (;;) {
    const s = await readStoredNow(mint).catch(() => null);
    if (s?.now && Date.now() - s.at < NOW_TTL_MS && s.now.scanned_at >= scannedAt) return s.now;
    if (!s?.pending || Date.now() - s.at > PENDING_MS || Date.now() > until) return null;
    await new Promise((r) => setTimeout(r, 3000));
  }
}
