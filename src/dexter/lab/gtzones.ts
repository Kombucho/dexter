import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { CANDLES } from "./candles";
import path from "node:path";
import { cache } from "../rpc";
import { kline, tokenInfo } from "../feeds/gmgn";
import { onchainMultiple } from "./onchain";
import { curveAddress } from "../chain/curve";

/**
 * Scale-up: pump zones detected on GMGN hourly candles and CONFIRMED against the pool's own swaps (GMGN alone
 * prints phantom pumps), over 30 days, on a broad universe (~800 coins) instead of 7 days × today's trending.
 *
 *   universe  GMGN-trending coins already scanned + the lab's coins + Karma's pump.fun sweeps + GeckoTerminal's
 *             PumpSwap / pump-fun / Raydium boards (several pages, two sort orders). Mixing sources dilutes the
 *             survivor bias of "coins trending today".
 *   candles   hourly, one call covers 30 days (limit 720) of the coin's main pool.
 *   pump      best close in the next PUMP_H hours ≥ PUMP_X × close now, with ≥ PUMP_MIN_USD traded in the move.
 *   zone      the ZONE_H hours before onset, sideways (range ≤ SIDEWAYS_X) and traded (≥ MIN_ZONE_USD).
 *   windows   EVERY sideways traded ZONE_H window (hourly grid), counted per coin for the base rate, with a few
 *             sampled for the blind test.
 * Output: data/lab/gt_zones.jsonl (one row per coin: events + window stats). Resumable; GeckoTerminal is paced
 * at 30 calls/min and every response is cached for a week.
 */
const GT = "https://api.geckoterminal.com/api/v2";
const DAYS = 30;
const PUMP_H = 6;
const PUMP_X = 3;
const PUMP_MIN_USD = 20_000;
const ZONE_H = 6;
const SIDEWAYS_X = 1.8;
const MIN_ZONE_USD = 2_000;
const SAMPLE_PER_COIN = 3;
/** On-chain confirmation: swap-price multiple ≥ VERIFY_X with ≥ MIN_SIDE_SWAPS swaps before AND at the peak.
 *  The swap measure (median before vs 90th percentile at peak) reads lower than candle closes (on known pumps
 *  2.2-2.9x for 3.0-3.8x candles), so 2.0x on-chain is the confirmation bar for a ≥3x candle pump. */
const VERIFY_X = 2.0;
const MIN_SIDE_SWAPS = 5;
const OUT = path.join(process.cwd(), "data", "lab", process.env.ZONES_OUT ?? "gt_zones.jsonl");
/** Universe 2 (outcome-blind): UNIVERSE=migrations.jsonl SAMPLE=2000 draws a seeded uniform sample of graduates. */
const UNIVERSE = process.env.UNIVERSE;
const SAMPLE = Number(process.env.SAMPLE ?? 2000);

let last = 0;
async function gt<T>(p: string, ttl = 7 * 86400): Promise<T | null> {
  const key = `gt:${p}`;
  const hit = await cache.get<T | null>(key);
  if (hit !== undefined) return hit;
  for (let a = 0; a < 6; a++) {
    const wait = last + 2100 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    const r = await fetch(GT + p, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (r?.status === 429) {
      await new Promise((res) => setTimeout(res, 20_000));
      continue;
    }
    const j = r?.ok ? ((await r.json()) as T) : null;
    await cache.set(key, j, ttl);
    return j;
  }
  return null;
}

function mintsFromFile(file: string, key = "mint"): string[] {
  try {
    const txt = readFileSync(file, "utf8");
    return [...txt.matchAll(new RegExp(`"${key}"\\s*:\\s*"([1-9A-HJ-NP-Za-km-z]{32,44})"`, "g"))].map((m) => m[1]);
  } catch {
    return [];
  }
}

async function universe(): Promise<string[]> {
  const lab = path.join(process.cwd(), "data", "lab");
  const karma = path.join(process.env.HOME ?? "", "Desktop", "03_Code", "Karma", "seed");
  const set = new Set<string>([
    ...mintsFromFile(path.join(lab, "zones_3x.jsonl")),
    ...mintsFromFile(path.join(lab, "dataset.jsonl")),
    ...mintsFromFile(path.join(karma, "pumpfun_sweep.json")),
    ...mintsFromFile(path.join(karma, "top_coin_scan.json")),
  ]);
  for (const dex of ["pumpswap", "pump-fun", "raydium", "raydium-clmm", "meteora"])
    for (const sort of ["h24_volume_usd_desc", "h24_tx_count_desc"])
      for (let page = 1; page <= 2; page++) {
        const j = await gt<{ data?: { relationships: { base_token: { data: { id: string } } } }[] }>(`/networks/solana/dexes/${dex}/pools?page=${page}&sort=${sort}`, 86400);
        if (!j?.data?.length) break;
        for (const p of j.data) set.add(p.relationships.base_token.data.id.replace("solana_", ""));
      }
  for (const junk of ["So11111111111111111111111111111111111111112", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]) set.delete(junk);
  return [...set];
}

/**
 * Hourly candles from GMGN (≈4 weight/s budget; GeckoTerminal throttled us to ~5 calls/min, 27 Sep 2026).
 * GMGN keeps only the newest 100 candles per call, so 30 days = 8 pages. GMGN candles are NOT trusted on their
 * own (phantom pumps): every detected event is verified against the pool's actual swaps (onchain.ts).
 */
async function hourly(mint: string, from: number, to: number) {
  const out: { t: number; o: number; h: number; l: number; c: number; v: number }[] = [];
  let empty = 0;
  for (let a = from; a < to; a += 96 * 3600) {
    const page = await kline(mint, "1h", a, Math.min(to, a + 96 * 3600)).catch(() => []);
    // An empty 96h page after trading began = the coin is dead (4 silent days); later pages can't hold quiet traded windows.
    if (!page.length && out.length && ++empty >= 1) break;
    if (page.length) empty = 0;
    for (const k of page) out.push({ t: k.time > 1e12 ? Math.floor(k.time / 1000) : k.time, o: Number(k.open), h: Number(k.high), l: Number(k.low), c: Number(k.close), v: Number(k.volume) }); // volume = USD
  }
  const seen = new Set<number>();
  return out.filter((k) => k.c > 0 && !seen.has(k.t) && (seen.add(k.t), true)).sort((a, b) => a.t - b.t);
}

/** Graduation time per mint (universe 2), for the day-7 probe. */
const gradT = new Map<string, number>();
/** MIN_AGE_D: a coin still trading at MIN_AGE_D days is the only kind that can enter Pedro's universe, so one
 *  kline probe at days MIN_AGE_D..MIN_AGE_D+4 after graduation decides whether the full scan is worth it. Dead
 *  coins are written with zero windows (they contribute nothing either way), which is outcome-safe. */
const MIN_AGE_D = Number(process.env.MIN_AGE_D ?? 0);

async function scan(mint: string) {
  const g = gradT.get(mint);
  if (MIN_AGE_D && g) {
    const a = g + MIN_AGE_D * 86400;
    if (a > Date.now() / 1000 - 3600) return { mint, pool: "", hours: 0, events: [], windows: 0, windows_before_pump: 0, sample: [], probe: "too_young" };
    const probe = await kline(mint, "1h", a, a + 96 * 3600).catch(() => null);
    if (probe && !probe.length) return { mint, pool: "", hours: 0, events: [], windows: 0, windows_before_pump: 0, sample: [], probe: "dead_by_day" };
  }
  const info = await tokenInfo(mint, "sol", 86400).catch(() => null);
  const pool = { id: (info as { biggest_pool_address?: string } | null)?.biggest_pool_address ?? "" };
  if (!info || !pool.id) return null;
  const now = Math.floor(Date.now() / 1000);
  const created = info.creation_timestamp ?? info.migrated_timestamp ?? now - DAYS * 86400;
  const rows = await hourly(mint, Math.max(created, now - DAYS * 86400), now - (now % 3600));
  // Keep the candles for stage 1 (lab/pop.ts), so they're never fetched twice.
  mkdirSync(CANDLES, { recursive: true });
  if (rows.length && !existsSync(path.join(CANDLES, `${mint}.json`))) writeFileSync(path.join(CANDLES, `${mint}.json`), JSON.stringify(rows));
  if (rows.length < ZONE_H + PUMP_H + 2) return { mint, pool: pool.id, hours: rows.length, events: [], windows: 0, windows_before_pump: 0, sample: [] };
  const events: { onset_t: number; peak_t: number; pump_x: number; move_usd: number; zone_from: number; zone_to: number; zone_range_x: number; zone_usd: number; close_at_onset: number }[] = [];
  const used = new Set<number>();
  const quiet = (i: number) => {
    const w = rows.slice(i - ZONE_H + 1, i + 1);
    if (w.length < ZONE_H || w.some((k) => k.t - w[0].t > (ZONE_H + 2) * 3600)) return null; // gaps = dead hours
    const range = Math.max(...w.map((k) => k.c)) / Math.min(...w.map((k) => k.c));
    const usd = w.reduce((s, k) => s + k.v, 0);
    return range <= SIDEWAYS_X && usd >= MIN_ZONE_USD ? { range, usd } : null;
  };
  for (let i = ZONE_H; i < rows.length - 1; i++) {
    if (used.has(i)) continue;
    const fwd = rows.slice(i + 1, i + 1 + PUMP_H).filter((k) => k.t <= rows[i].t + PUMP_H * 3600);
    if (!fwd.length) continue;
    const best = Math.max(...fwd.map((k) => k.c));
    if (best / rows[i].c < PUMP_X) continue;
    const pk = i + 1 + fwd.findIndex((k) => k.c === best);
    const move = rows.slice(i + 1, pk + 1).reduce((s, k) => s + k.v, 0);
    for (let k = i; k <= pk; k++) used.add(k);
    const q = move >= PUMP_MIN_USD ? quiet(i) : null;
    if (q) events.push({ onset_t: rows[i].t, peak_t: rows[pk].t, pump_x: +(best / rows[i].c).toFixed(2), move_usd: Math.round(move), zone_from: rows[i - ZONE_H + 1].t, zone_to: rows[i].t + 3600, zone_range_x: +q.range.toFixed(2), zone_usd: Math.round(q.usd), close_at_onset: rows[i].c });
    i = pk;
  }
  // Every quiet window (the blind population), its forward outcome, and a small random sample.
  const wins: { zone_from: number; zone_to: number; fwd_x: number }[] = [];
  for (let i = ZONE_H; i < rows.length - PUMP_H; i++) {
    if (!quiet(i)) continue;
    const fwd = rows.slice(i + 1, i + 1 + PUMP_H);
    wins.push({ zone_from: rows[i - ZONE_H + 1].t, zone_to: rows[i].t + 3600, fwd_x: +(Math.max(...fwd.map((k) => k.c)) / rows[i].c).toFixed(3) });
  }
  let r = mint.split("").reduce((s, ch) => (s * 31 + ch.charCodeAt(0)) % 4294967296, 7);
  const rnd = () => ((r = (r * 1664525 + 1013904223) % 4294967296) / 4294967296);
  // Ground truth: the pool's own swaps must confirm each pump (≥ VERIFY_X from pre-onset to peak). Pumps before
  // migration are checked on the pump.fun bonding curve instead.
  const curveOf = mint.endsWith("pump") ? await curveAddress(mint).catch(() => null) : null;
  for (const e of events as (typeof events[number] & { onchain_x?: number | null; verified?: boolean; swaps?: number[] })[]) {
    const m = await onchainMultiple(pool.id, mint, e.onset_t, e.peak_t, 3600, curveOf, info.migrated_timestamp ?? null).catch(() => ({ x: null, swaps_before: 0, swaps_peak: 0 }));
    e.onchain_x = m.x === null ? null : +m.x.toFixed(2);
    e.swaps = [m.swaps_before, m.swaps_peak];
    e.verified = (m.x ?? 0) >= VERIFY_X && m.swaps_before >= MIN_SIDE_SWAPS && m.swaps_peak >= MIN_SIDE_SWAPS;
  }
  return {
    mint,
    pool: pool.id.replace("solana_", ""),
    created_t: info.creation_timestamp ?? null,
    hours: rows.length,
    first_t: rows[0].t,
    events,
    windows: wins.length,
    windows_before_pump: wins.filter((w) => w.fwd_x >= PUMP_X).length,
    sample: [...wins].sort(() => rnd() - 0.5).slice(0, SAMPLE_PER_COIN),
  };
}

async function main() {
  const done = new Set(existsSync(OUT) ? readFileSync(OUT, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).mint) : []);
  let all0: string[];
  if (UNIVERSE) {
    const rows = readFileSync(path.join(process.cwd(), "data", "lab", UNIVERSE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { mint: string; t: number });
    for (const r of rows) gradT.set(r.mint, r.t);
    const list = rows.map((r) => r.mint);
    let r = 20260928;
    const rnd = () => ((r = (r * 1664525 + 1013904223) % 4294967296) / 4294967296);
    all0 = list.map((m) => [rnd(), m] as const).sort((a, b) => a[0] - b[0]).slice(0, SAMPLE).map((x) => x[1]);
  } else all0 = await universe();
  const coins = all0.filter((m) => !done.has(m));
  console.log(`universe: ${coins.length + done.size} coins (${done.size} done) · ${DAYS}d hourly GeckoTerminal candles · pump ≥${PUMP_X}x in ${PUMP_H}h after a ${ZONE_H}h quiet zone`);
  let i = 0;
  let ev = 0;
  // CONCURRENCY coins at a time; GMGN pacing is global (feeds/gmgn.ts), so this only hides spawn latency.
  const CONCURRENCY = Number(process.env.CONCURRENCY ?? 4);
  const queue = [...coins];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let m = queue.shift(); m; m = queue.shift()) {
        i++;
        const s = await scan(m).catch(() => null);
        if (!s) continue;
        appendFileSync(OUT, JSON.stringify(s) + "\n");
        ev += s.events.length;
        if (i % 25 === 0) console.log(`  ${i}/${coins.length} coins · ${ev} pump zones so far`);
      }
    }),
  );
  const all = readFileSync(OUT, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const E = all.reduce((s, x) => s + x.events.length, 0);
  const V = all.reduce((s, x) => s + x.events.filter((e: { verified?: boolean }) => e.verified).length, 0);
  const W = all.reduce((s, x) => s + x.windows, 0);
  const WP = all.reduce((s, x) => s + x.windows_before_pump, 0);
  const coinDays = all.reduce((s, x) => s + x.hours / 24, 0);
  console.log(`done: ${all.length} coins · ${coinDays.toFixed(0)} coin-days · ${E} pre-pump zones (${V} confirmed by on-chain swaps) from ${all.filter((x) => x.events.length).length} coins · ${W} quiet windows, ${WP} before a ≥${PUMP_X}x (${((WP / Math.max(1, W)) * 100).toFixed(2)}%)`);
}

if (process.argv[1]?.endsWith("gtzones.ts")) main();
