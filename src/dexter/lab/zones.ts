import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { kline, tokenInfo, type Candle } from "../feeds/gmgn";

/**
 * Accumulation-before-pump zones. The unit of study is not the launch: it's the quiet stretch right before a
 * pump, wherever in a coin's life it happens (KNOTS peaked on day 6; revivals come weeks later).
 *
 *   1. PUMP EVENT   onset candle i where the best close in the next PUMP_H hours is ≥ PUMP_X × close[i], with
 *                   real money behind it (≥ PUMP_MIN_USD traded in the move). The earliest qualifying candle of
 *                   a cluster is the onset; the argmax is the peak.
 *   2. ZONE         the ZONE_H hours before onset, required to be SIDEWAYS: max close / min close ≤ SIDEWAYS_X.
 *                   A pump out of a crash or out of launch has no quiet zone; it's tagged, not studied.
 *   3. CONTROL      a sideways ZONE_H window, same coin or another, whose next PUMP_H hours do NOT exceed
 *                   DUD_X × its last close. "Quiet then pump" vs "quiet then nothing" is the only fair question:
 *                   without controls, any trait of quiet stretches would look like an accumulation signal.
 *
 * Candles: GMGN 15m, paged (GMGN caps a call at 100 candles and silently keeps the newest 100, so each page
 * asks for ≤ 100). Prices are USD; market cap = close × supply.
 */
const RES_S = 900;
const PAGE = 96; // candles per call (24h of 15m)
const PUMP_H = 6;
const PUMP_X = 3;
const PUMP_MIN_USD = 20_000;
const ZONE_H = 6;
const SIDEWAYS_X = 1.8;
const DUD_X = 1.3;
const MIN_ZONE_USD = 2_000; // a zone must trade: dead charts are not "quiet", they're dead
const LAUNCH_H = 2;
const OUT = path.join(process.cwd(), "data", "lab", "zones.jsonl");

export interface Zone {
  mint: string;
  kind: "pre_pump" | "control";
  zone_from: number;
  zone_to: number;
  /** pre_pump: onset → peak. */
  onset_t?: number;
  peak_t?: number;
  pump_x?: number;
  pump_usd?: number;
  next_x: number;
  zone_range_x: number;
  zone_usd: number;
  mcap_at_zone_end: number;
  age_h_at_zone_end: number;
}

export async function candles(mint: string, from: number, to: number): Promise<Candle[]> {
  const out: Candle[] = [];
  for (let a = from; a < to; a += PAGE * RES_S) {
    const page = await kline(mint, "15m", a, Math.min(to, a + PAGE * RES_S));
    out.push(...page);
  }
  const seen = new Set<number>();
  return out
    .map((c) => ({ ...c, time: c.time > 1e12 ? Math.floor(c.time / 1000) : c.time })) // GMGN returns ms
    .filter((c) => (seen.has(c.time) ? false : (seen.add(c.time), true)))
    .sort((x, y) => x.time - y.time);
}

export async function findZones(mint: string, days = 7): Promise<{ zones: Zone[]; candles: number; supply: number }> {
  const info = await tokenInfo(mint, "sol", 3600);
  const created = info.creation_timestamp ?? info.migrated_timestamp ?? 0;
  const supply = Number(info.circulating_supply ?? info.total_supply ?? 0);
  const now = Math.floor(Date.now() / 1000);
  // The LAST `days` of the coin's life (pumps happen at any age), never before creation.
  const cs = await candles(mint, Math.max(created, now - days * 86400), now);
  const close = cs.map((c) => Number(c.close));
  const usd = cs.map((c) => Number(c.volume)); // GMGN kline: volume = USD, amount = token units (docs have it backwards)
  const zoneN = (ZONE_H * 3600) / RES_S;
  const pumpN = (PUMP_H * 3600) / RES_S;
  const zones: Zone[] = [];
  const used = new Set<number>();

  const zoneStats = (end: number) => {
    const w = close.slice(end - zoneN + 1, end + 1).filter((x) => x > 0);
    if (w.length < zoneN * 0.8) return null;
    return { range: Math.max(...w) / Math.min(...w), usd: usd.slice(end - zoneN + 1, end + 1).reduce((s, x) => s + x, 0) };
  };

  // 1-2: pump events and their pre-zones.
  for (let i = zoneN; i < cs.length - 1; i++) {
    if (used.has(i) || close[i] <= 0) continue;
    const fwd = close.slice(i + 1, i + 1 + pumpN);
    const best = Math.max(...fwd);
    if (best / close[i] < PUMP_X) continue;
    const peakIdx = i + 1 + fwd.indexOf(best);
    const moveUsd = usd.slice(i + 1, peakIdx + 1).reduce((s, x) => s + x, 0);
    if (moveUsd < PUMP_MIN_USD) continue;
    for (let k = i; k <= peakIdx; k++) used.add(k);
    const z = zoneStats(i);
    const age = (cs[i].time - created) / 3600;
    if (!z || z.range > SIDEWAYS_X || z.usd < MIN_ZONE_USD || age < LAUNCH_H) {
      i = peakIdx; // tagged pump without a studiable quiet zone
      continue;
    }
    zones.push({
      mint,
      kind: "pre_pump",
      zone_from: cs[i - zoneN + 1].time,
      zone_to: cs[i].time + RES_S,
      onset_t: cs[i].time,
      peak_t: cs[peakIdx].time,
      pump_x: +(best / close[i]).toFixed(2),
      pump_usd: Math.round(moveUsd),
      next_x: +(best / close[i]).toFixed(2),
      zone_range_x: +z.range.toFixed(2),
      zone_usd: Math.round(z.usd),
      mcap_at_zone_end: Math.round(close[i] * supply),
      age_h_at_zone_end: +age.toFixed(1),
    });
    i = peakIdx;
  }

  // 3: controls, quiet windows followed by nothing, non-overlapping, away from any pump.
  for (let i = zoneN; i < cs.length - pumpN; i += zoneN) {
    if ([...Array(zoneN + pumpN).keys()].some((k) => used.has(i - zoneN + 1 + k))) continue;
    const z = zoneStats(i);
    if (!z || z.range > SIDEWAYS_X || z.usd < MIN_ZONE_USD || close[i] <= 0) continue;
    const next = Math.max(...close.slice(i + 1, i + 1 + pumpN)) / close[i];
    if (next > DUD_X) continue;
    const age = (cs[i].time - created) / 3600;
    if (age < LAUNCH_H) continue;
    zones.push({
      mint,
      kind: "control",
      zone_from: cs[i - zoneN + 1].time,
      zone_to: cs[i].time + RES_S,
      next_x: +next.toFixed(2),
      zone_range_x: +z.range.toFixed(2),
      zone_usd: Math.round(z.usd),
      mcap_at_zone_end: Math.round(close[i] * supply),
      age_h_at_zone_end: +age.toFixed(1),
    });
  }
  return { zones, candles: cs.length, supply };
}

/**
 * Universe: GMGN trending lists (several windows and sort orders), coins ≥ MIN_AGE_D days old with real
 * liquidity. Mixing "hottest now" with "biggest volume" and "most holders" gives coins that pumped recently
 * (their quiet zone is the last day or so) next to coins that stayed flat (controls). Leaderboard-sourced, so
 * the zone-level comparison (pre-pump vs control windows, both drawn from the same coins) is what's fair here,
 * not coin-level base rates.
 */
const MIN_AGE_D = 2;
const MIN_LIQ = 20_000;
function trending(interval: string, order: string): Promise<{ address: string; open_timestamp?: number; creation_timestamp?: number; liquidity?: number }[]> {
  return new Promise((resolve) => {
    execFile(
      "gmgn-cli",
      ["market", "trending", "--chain", "sol", "--interval", interval, "--limit", "100", "--order-by", order, "--min-liquidity", String(MIN_LIQ), "--raw"],
      { timeout: 30_000, maxBuffer: 20 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve([]);
        try {
          const j = JSON.parse(stdout);
          resolve(j.data?.rank ?? j.rank ?? []);
        } catch {
          resolve([]);
        }
      },
    );
  });
}

async function universe(): Promise<string[]> {
  const now = Math.floor(Date.now() / 1000);
  const out = new Set<string>();
  for (const interval of ["1h", "6h", "24h"])
    for (const order of ["default", "volume", "holder_count", "change1h", "swaps"]) {
      const list = await trending(interval, order);
      for (const t of list) {
        const born = t.creation_timestamp ?? t.open_timestamp ?? now;
        if (now - born >= MIN_AGE_D * 86400) out.add(t.address);
      }
      await new Promise((r) => setTimeout(r, 1500)); // trending weighs 3 on a 5/s bucket
    }
  return [...out];
}


/**
 * BLIND population: every sideways, traded ZONE_H window on the 15m grid of a coin's last 7 days, whatever came
 * next. Live Dexter evaluates exactly these, so precision must be measured against them, not against tidy
 * controls. Counts every window per coin (the denominator) and keeps SAMPLE_PER_COIN at random for features,
 * with the forward outcome (best close in the next PUMP_H hours ÷ close at window end).
 */
const SAMPLE_PER_COIN = 3;
export async function sidewaysWindows(mint: string, days = 7, seed = 1) {
  const info = await tokenInfo(mint, "sol", 3600);
  const created = info.creation_timestamp ?? info.migrated_timestamp ?? 0;
  const now = Math.floor(Date.now() / 1000);
  const cs = await candles(mint, Math.max(created, now - days * 86400), now);
  const close = cs.map((c) => Number(c.close));
  const usd = cs.map((c) => Number(c.volume)); // GMGN kline: volume = USD, amount = token units (docs have it backwards)
  const zoneN = (ZONE_H * 3600) / RES_S;
  const pumpN = (PUMP_H * 3600) / RES_S;
  const all: { zone_from: number; zone_to: number; fwd_x: number; range: number; usd: number }[] = [];
  for (let i = zoneN; i < cs.length - pumpN; i++) {
    const w = close.slice(i - zoneN + 1, i + 1);
    if (w.some((x) => !(x > 0))) continue;
    const range = Math.max(...w) / Math.min(...w);
    const u = usd.slice(i - zoneN + 1, i + 1).reduce((a, b) => a + b, 0);
    if (range > SIDEWAYS_X || u < MIN_ZONE_USD || (cs[i].time - created) / 3600 < LAUNCH_H) continue;
    all.push({ zone_from: cs[i - zoneN + 1].time, zone_to: cs[i].time + RES_S, fwd_x: Math.max(...close.slice(i + 1, i + 1 + pumpN)) / close[i], range, usd: u });
  }
  let r = seed * 2654435761 + mint.length;
  const rnd = () => ((r = (r * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const picks = [...all].sort(() => rnd() - 0.5).slice(0, SAMPLE_PER_COIN);
  return { total: all.length, pumps3x: all.filter((w) => w.fwd_x >= PUMP_X).length, sample: picks };
}

async function main() {
  let mints = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  if (process.argv.includes("--universe")) {
    mints = await universe();
    console.log(`universe: ${mints.length} coins ≥ ${MIN_AGE_D}d old with ≥ $${MIN_LIQ / 1000}k liquidity`);
  }
  const done = new Set(existsSync(OUT) ? readFileSync(OUT, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).mint) : []);
  if (process.argv.includes("--windows")) {
    const WOUT = path.join(process.cwd(), "data", "lab", "windows.jsonl");
    const coins = [...new Set(readFileSync(OUT, "utf8").trim().split("\n").map((l) => JSON.parse(l).mint as string))];
    for (const m of coins) {
      const w = await sidewaysWindows(m).catch(() => null);
      if (!w) continue;
      appendFileSync(WOUT, JSON.stringify({ mint: m, total: w.total, pumps3x: w.pumps3x, sample: w.sample }) + "\n");
      console.log(`${m} sideways windows ${w.total} (${w.pumps3x} followed by ≥3x) · sampled ${w.sample.length}`);
    }
    return;
  }
  for (const m of mints) {
    if (done.has(m)) continue;
    const t0 = Date.now();
    try {
      const { zones, candles: n } = await findZones(m);
      for (const z of zones) appendFileSync(OUT, JSON.stringify(z) + "\n");
      const pre = zones.filter((z) => z.kind === "pre_pump");
      console.log(`${m} ${n} candles · ${pre.length} pre-pump zones ${pre.map((z) => `[${z.pump_x}x @${z.age_h_at_zone_end}h, $${Math.round(z.mcap_at_zone_end / 1000)}k]`).join(" ")} · ${zones.length - pre.length} controls · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    } catch (e) {
      console.log(`${m} failed: ${(e as Error).message}`);
    }
  }
}

if (process.argv[1]?.endsWith("zones.ts")) main();
