import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { cache } from "../rpc";
import { kline } from "../feeds/gmgn";
import { planExits, simulate } from "../exits";

/**
 * Backtest of Pedro's channel rule, three layers:
 *
 *   ORACLE   every verified pre-pump zone traded (perfect detection)          → ceiling
 *   WRONG    every control zone traded (always a false alarm)                 → floor
 *   BLIND    (lab:blind) only the windows the out-of-sample model flags        → the real answer
 *
 * The rule, mechanical and causal (no hindsight):
 *   channel  = the 6h zone's high/low (Donchian, 151 Trading Strategies §3.15)
 *   entry    = limit at floor × (1 + ENTRY_BAND) for ENTRY_WINDOW_H after the zone; if price is already inside
 *              the band at zone end, fill at that close
 *   exit     = trailing stop TRAIL below the highest high since entry ("~30% under the pump's high", made
 *              causal: nobody knows the high until it's in), plus a hard stop at −HARD_STOP from entry
 *   fills    = a stop fills at the stop, unless the candle OPENED below it (gap): then at the open
 *   costs    = COST round trip
 * The +25%/+55%/−35% bracket (exits.ts) runs on the same entries for comparison.
 */
const ENTRY_BAND = 0.2;
const ENTRY_WINDOW_H = 6;
const TRAIL = 0.3;
const HARD_STOP = 0.35;
const HORIZON_H = 72;
const COST = 0.03;
const LAB = path.join(process.cwd(), "data", "lab");

interface C {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
export interface Trade {
  filled: boolean;
  entry?: number;
  pnl?: number;
  exit?: string;
  held_h?: number;
  bracket_pnl?: number;
}

/**
 * Price paths come from GeckoTerminal, NOT GMGN: GMGN's candles printed phantom pumps (27 Sep 2026: 22 of 50
 * "pumps" were flat on GeckoTerminal, and on-chain swaps sided with GeckoTerminal, e.g. G5im68Am 12x on GMGN,
 * 1.57x in real swaps, and two with zero pool swaps at the time). The judge can't be the source of the errors.
 */
const GT = "https://api.geckoterminal.com/api/v2";
let lastGt = 0;
async function gt<T>(p: string): Promise<T | null> {
  const key = `gt:${p}`;
  const hit = await cache.get<T | null>(key);
  if (hit !== undefined) return hit;
  for (let a = 0; a < 5; a++) {
    const wait = lastGt + 2200 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastGt = Date.now();
    const r = await fetch(GT + p, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (r?.status === 429) {
      await new Promise((res) => setTimeout(res, 15_000));
      continue;
    }
    const j = r?.ok ? ((await r.json()) as T) : null;
    await cache.set(key, j, 7 * 86400);
    return j;
  }
  return null;
}
async function mainPool(mint: string): Promise<string | null> {
  const j = await gt<{ data?: { id: string }[] }>(`/networks/solana/tokens/${mint}/pools?page=1`);
  return j?.data?.[0]?.id.replace("solana_", "") ?? null;
}
/** One GeckoTerminal call per coin: the newest 1,000 15m candles (~10.4 days) cover a 7-day scan plus the
 *  72h after each zone, so every zone of a coin is sliced from the same cached series. */
const perCoin = new Map<string, Promise<C[]>>();
function coinSeries(mint: string): Promise<C[]> {
  if (!perCoin.has(mint))
    perCoin.set(
      mint,
      (async () => {
        const pool = await mainPool(mint);
        if (!pool) return [];
        const now = Math.floor(Date.now() / 1000);
        const j = await gt<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(`/networks/solana/pools/${pool}/ohlcv/minute?aggregate=15&before_timestamp=${now - (now % 3600)}&limit=1000&token=base`);
        return (j?.data?.attributes?.ohlcv_list ?? []).map((r) => ({ t: r[0], o: r[1], h: r[2], l: r[3], c: r[4] })).filter((k) => k.c > 0).sort((a, b) => a.t - b.t);
      })(),
    );
  return perCoin.get(mint)!;
}
export async function series(mint: string, from: number, to: number): Promise<C[]> {
  // PATH_SOURCE=gmgn: hourly GMGN candles (fast, cached by the scale-up) for large runs; GeckoTerminal is
  // throttled to ~5 calls/min. GMGN can print phantom pumps, so big winners get checked on-chain afterwards.
  if (process.env.PATH_SOURCE === "gmgn") {
    const out: C[] = [];
    for (let a = from - (from % 3600); a < to; a += 96 * 3600) {
      const page = await kline(mint, "1h", a, Math.min(to, a + 96 * 3600)).catch(() => []);
      for (const k of page) out.push({ t: k.time > 1e12 ? Math.floor(k.time / 1000) : k.time, o: Number(k.open), h: Number(k.high), l: Number(k.low), c: Number(k.close) });
    }
    const seen = new Set<number>();
    return out.filter((k) => k.c > 0 && k.t >= from && k.t < to && !seen.has(k.t) && (seen.add(k.t), true)).sort((a, b) => a.t - b.t);
  }
  return (await coinSeries(mint)).filter((k) => k.t >= from && k.t < to);
}

export async function tradeZone(mint: string, zoneFrom: number, zoneTo: number): Promise<Trade> {
  const whole = await series(mint, zoneFrom, zoneTo + (ENTRY_WINDOW_H + HORIZON_H) * 3600);
  const box = whole.filter((k) => k.t < zoneTo);
  if (box.length < 5) return { filled: false };
  const floor = Math.min(...box.map((k) => k.l));
  const ceil = Math.max(...box.map((k) => k.h));
  const lastClose = box.at(-1)!.c;
  const limit = floor * (1 + ENTRY_BAND);
  const fwd = whole.filter((k) => k.t >= zoneTo);
  // Entry.
  let entry = 0;
  let i0 = -1;
  if (lastClose <= limit) {
    entry = lastClose;
    i0 = 0;
  } else {
    for (let i = 0; i < fwd.length && fwd[i].t < zoneTo + ENTRY_WINDOW_H * 3600; i++)
      if (fwd[i].l <= limit) {
        entry = Math.min(limit, fwd[i].o);
        i0 = i + 1; // manage from the next candle: the fill candle's path is unknown
        break;
      }
  }
  if (i0 < 0) return { filled: false };
  const path_ = fwd.slice(i0).filter((k) => k.t <= zoneTo + (ENTRY_WINDOW_H + HORIZON_H) * 3600);
  // Pedro's channel rule: trailing 30% + hard −35%.
  let high = entry;
  let pnl: number | null = null;
  let exit = "horizon";
  let held = 0;
  for (const k of path_) {
    const stop = Math.max(high * (1 - TRAIL), entry * (1 - HARD_STOP));
    if (k.o <= stop) {
      pnl = k.o / entry - 1;
      exit = high > entry * 1.05 ? "trail(gap)" : "stop(gap)";
    } else if (k.l <= stop) {
      pnl = stop / entry - 1;
      exit = stop > entry * (1 - HARD_STOP) + 1e-12 ? "trail" : "stop";
    }
    held = (k.t - path_[0].t) / 3600;
    if (pnl !== null) break;
    high = Math.max(high, k.h);
  }
  if (pnl === null) pnl = (path_.at(-1)?.c ?? entry) / entry - 1;
  // Comparison: the +25/+55/−35 bracket on the same entry.
  const plan = planExits({ entry, zoneHigh: ceil, zoneLow: floor, zoneClose: lastClose });
  const br = simulate(plan, path_.map((k) => ({ t: k.t, h: k.h, l: k.l, c: k.c })));
  return { filled: true, entry, pnl: pnl - COST, exit, held_h: +held.toFixed(1), bracket_pnl: br.pnl - COST };
}

function summarize(name: string, trades: Trade[], say: (s: string) => void) {
  const f = trades.filter((t) => t.filled);
  if (!f.length) return say(`${name}: no fills`);
  const m = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const p = f.map((t) => t.pnl!);
  const b = f.map((t) => t.bracket_pnl!);
  const exits = new Map<string, number>();
  for (const t of f) exits.set(t.exit!, (exits.get(t.exit!) ?? 0) + 1);
  say(`\n${name}: ${f.length}/${trades.length} filled`);
  say(`  channel rule (trail 30%, hard −35%): mean ${(m(p) * 100).toFixed(1)}% · median ${(med(p) * 100).toFixed(1)}% · win rate ${((p.filter((x) => x > 0).length / p.length) * 100).toFixed(0)}% · best ${(Math.max(...p) * 100).toFixed(0)}% · worst ${(Math.min(...p) * 100).toFixed(0)}%`);
  say(`  exits: ${[...exits].map(([k, v]) => `${k} ${v}`).join(" · ")}`);
  say(`  bracket +25/+55/−35 on same entries: mean ${(m(b) * 100).toFixed(1)}% · median ${(med(b) * 100).toFixed(1)}% · win rate ${((b.filter((x) => x > 0).length / b.length) * 100).toFixed(0)}%`);
  return { mean: m(p), bmean: m(b), fills: f.length, n: trades.length };
}

async function main() {
  const zones = readFileSync(path.join(LAB, "zones_3x.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const verified = existsSync(path.join(LAB, "zones_verify.json"))
    ? new Set((JSON.parse(readFileSync(path.join(LAB, "zones_verify.json"), "utf8")) as { mint: string; onset_t: number; gecko_x: number | null }[]).filter((v) => (v.gecko_x ?? 0) >= 2.5).map((v) => `${v.mint}:${v.onset_t}`))
    : null;
  const pre = zones.filter((z) => z.kind === "pre_pump" && (!verified || verified.has(`${z.mint}:${z.onset_t}`)));
  // Controls: 2 per coin, spread through time, so a busy coin doesn't dominate.
  const byCoin = new Map<string, typeof zones>();
  for (const z of zones.filter((z) => z.kind === "control")) byCoin.set(z.mint, [...(byCoin.get(z.mint) ?? []), z]);
  const controls = [...byCoin.values()].flatMap((cs) => [cs[Math.floor(cs.length / 3)], cs[Math.floor((2 * cs.length) / 3)]].filter(Boolean));
  const out: string[] = [];
  const say = (s: string) => (out.push(s), console.log(s));
  say(`# Channel-rule backtest · entry ≤ floor+${ENTRY_BAND * 100}% within ${ENTRY_WINDOW_H}h · trailing ${TRAIL * 100}% · hard −${HARD_STOP * 100}% · ${HORIZON_H}h horizon · ${COST * 100}% costs`);
  say(`pre-pump zones: ${pre.length}${verified ? " (GeckoTerminal-verified only)" : " (UNVERIFIED)"} · controls: ${controls.length}`);
  const tp = [];
  for (const z of pre) tp.push(await tradeZone(z.mint, z.zone_from, z.zone_to));
  const fp = [];
  for (const z of controls) fp.push(await tradeZone(z.mint, z.zone_from, z.zone_to));
  const r = summarize("ORACLE (perfect detection: every pre-pump zone)", tp, say);
  const w = summarize("WRONG (every flag a dud: control zones)", fp, say);
  if (r && w && r.mean > w.mean) {
    const prec = (0 - w.mean) / (r.mean - w.mean);
    say(`\nbreak-even precision (channel rule, after costs): ${(Math.max(0, Math.min(1, prec)) * 100).toFixed(0)}% of trades must come from real pre-pump zones`);
    if (r.bmean > w.bmean) say(`break-even precision (bracket): ${(Math.max(0, Math.min(1, (0 - w.bmean) / (r.bmean - w.bmean))) * 100).toFixed(0)}%`);
  }
  writeFileSync(path.join(LAB, "backtest_report.md"), out.join("\n") + "\n");
}

if (process.argv[1]?.endsWith("backtest.ts")) main();
