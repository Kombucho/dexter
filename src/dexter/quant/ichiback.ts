import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ichimoku, plan, type Bar } from "./ichimoku";
import { LEARN, MIN_TRADE_MCAP } from "./floor";
import { gmgnBars } from "../feeds/gmgn";
import { savedReads } from "./read";
import { get as gecko } from "../feeds/gecko";

/**
 * Does the Ichimoku plan make money? (Pedro, 18 Oct: "No ichimoku backtesting?") Walk-forward over every coin Dexter
 * read at the floor and up: 4h candles of its pool (Karma's fetch, ~50 days), one decision a day per coin, Ichimoku and the
 * plan from the bars up to that moment only (no look-ahead). Supports / resistances: the Ichimoku lines plus 5-bar swing
 * pivots of the last 60 bars (Karma's levels did not exist back then).
 *   fill    pullback / cloud floor: a limit, filled when a later low reaches it (or at once if price is already there);
 *           reclaim / breakout: a stop, filled when a later high reaches it; window 18 bars (72h)
 *   result  from the fill bar, 42 bars (7 days): stop first = -1R (both in one bar = the stop), TP1 first = +R,
 *           neither = marked to the 7-day close; minus costs (2% round trip, in R)
 *   blind   the same moment, enter at the close with the same stop and TP1 distances: what the Ichimoku entry adds
 * Chart pillar only (no holders, narrative, market gate) and the coins are ones Dexter chose to read: read it as that.
 *   npm run quant -- ichi-backtest
 */
type H = Record<string, any>;
const DIR = () => path.join(process.cwd(), "data", "quant");
const COST = 0.02;
// bars per 72h fill window, 7-day hold and one decision a day, per timeframe; 1h covers the young coins (18 Oct: only 45
// of 183 coins had 17+ days of 4h bars, the median coin 6 days)
// 15m (20 Oct): GMGN candles, the young-coin horizons a 15m read is for: 12h to fill, 48h to resolve, a decision every 6h;
// on the LEARN population ($200k+), where the coins too young for 1h live
const TF = { "4h": { agg: 4, FILL: 18, HOLD: 42, STEP: 6, dir: "candles4h" }, "1h": { agg: 1, FILL: 72, HOLD: 168, STEP: 24, dir: "candles1h" }, "15m": { agg: 0, FILL: 48, HOLD: 192, STEP: 24, dir: "candles15m" } } as const;
let FILL = 18, HOLD = 42, STEP = 6;

function pivots(b: Bar[], end: number) {
  const lo: number[] = [], hi: number[] = [];
  for (let i = Math.max(2, end - 60); i <= end - 2; i++) {
    if (b[i].l <= Math.min(b[i - 1].l, b[i - 2].l, b[i + 1].l, b[i + 2].l)) lo.push(b[i].l);
    if (b[i].h >= Math.max(b[i - 1].h, b[i - 2].h, b[i + 1].h, b[i + 2].h)) hi.push(b[i].h);
  }
  return { lo, hi };
}

function trade(b: Bar[], t: number, entry: number, sl: number, tp: number, kind: "limit" | "stop" | "now") {
  let j = -1;
  if (kind === "now") j = t;
  else for (let k = t + 1; k <= Math.min(b.length - 1, t + FILL); k++) if (kind === "limit" ? b[k].l <= entry : b[k].h >= entry) { j = k; break; }
  if (j < 0) return null;
  const risk = entry - sl;
  if (!(risk > 0)) return null;
  const cost = (COST * entry) / risk;
  const end = Math.min(b.length - 1, j + HOLD);
  if (end - j < HOLD / 2) return undefined; // not enough future to judge
  for (let k = kind === "now" ? j + 1 : j; k <= end; k++) {
    if (b[k].l <= sl) return -1 - cost;
    if (b[k].h >= tp) return (tp - entry) / risk - cost;
  }
  return (b[end].c - entry) / risk - cost;
}

export async function ichiBacktest(tf: "4h" | "1h" | "15m" = "4h") {
  ({ FILL, HOLD, STEP } = TF[tf]);
  const reads = savedReads(DIR());
  const floorReads = [...reads.values()].filter((x) => x.mcap >= (tf === "15m" ? LEARN.minMcap : MIN_TRADE_MCAP));
  const mints = [...new Set(floorReads.map((x) => x.mint))];
  const pairOf = new Map(floorReads.filter((x) => x.pair).map((x) => [x.mint, x.pair as string]));
  const cdir = path.join(DIR(), TF[tf].dir);
  mkdirSync(cdir, { recursive: true });
  const [{ fetchChartCandles }, { serverCache }] = await Promise.all([import("../../karma/quant/chart-read-engine"), import("../../karma/registry")]);
  console.log(`ichi-backtest ${tf}: ${mints.length} coins read at $${(tf === "15m" ? LEARN.minMcap : MIN_TRADE_MCAP) / 1e6}M+; ${tf} candles (cached in data/quant/${TF[tf].dir})`);
  const rows: H[] = [];
  let got = 0;
  for (const [n, mint] of mints.entries()) {
    const f = path.join(cdir, `${mint}.json`);
    let bars: Bar[] | null = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
    if (!bars && tf === "15m") {
      // GMGN from the launch, up to ~10 days of 15m bars (10 calls a coin)
      bars = await gmgnBars(mint, "15m", 1000).catch(() => []);
      if (bars.length) writeFileSync(f, JSON.stringify(bars));
    }
    if (!bars) {
      // one GeckoTerminal call on the read's own pool: 4h bars, up to 1000 (18 Oct: Karma's fetch pulls four timeframes,
      // ~1 coin a minute); Karma's fetch only when the read has no pool
      const pair = pairOf.get(mint);
      const j = pair ? await gecko<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(`/pools/${pair}/ohlcv/hour?aggregate=${TF[tf].agg}&limit=1000&token=${mint}`) : null;
      bars = (j?.data?.attributes?.ohlcv_list ?? []).map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v } as Bar)).sort((a, b) => a.t - b.t);
      if (!bars.length) {
        const c = await Promise.race([fetchChartCandles("solana", mint, serverCache).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 90_000))]);
        bars = ((tf === "4h" ? c?.candles4h : c?.candles1h) ?? []).map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c }));
      }
      if (bars.length) writeFileSync(f, JSON.stringify(bars));
    }
    if (!bars || bars.length < 60 + HOLD / 2) continue; // half the hold is enough future to judge (trade() checks per decision)
    got++;
    for (let t = 60; t < bars.length - HOLD / 2; t += STEP) {
      const hist = bars.slice(0, t + 1), px = bars[t].c;
      const i4 = ichimoku(hist, tf);
      if (!i4.usable) continue;
      const pv = pivots(bars, t);
      const pl = plan(px, i4, pv.lo.filter((x) => x < px), pv.hi.filter((x) => x > px));
      if (!pl) continue;
      const row: H = { mint, t: bars[t].t, score: i4.score, position: i4.position, style: pl.stand_aside ? "stand aside" : (pl as H).style };
      if (pl.stand_aside) {
        // what a blind entry would have done where the plan said stand aside: a 10% stop, a 15% target
        row.blind = trade(bars, t, px, px * 0.9, px * 1.15, "now");
      } else {
        const p = pl as H;
        const kind = p.entry >= px ? (p.style === "pullback" || p.style === "cloud floor" || p.style === "deeper pullback" ? "now" : "stop") : "limit";
        row.r = trade(bars, t, p.entry, p.sl, p.tp1, kind);
        row.filled = row.r !== null;
        // the blind twin: enter now with the plan's stop and TP1 distances
        row.blind = trade(bars, t, px, px * (1 + p.sl_pct / 100), px * (1 + p.tp1_pct / 100), "now");
        row.rr1 = p.rr1;
      }
      rows.push(row);
    }
    if ((n + 1) % 20 === 0) console.log(`  ${n + 1}/${mints.length} coins, ${rows.length} decisions`);
  }
  // the report
  // a stand-aside row has no r (no trade): it stays in so the report shows what a blind entry would have done there
  const done = rows.filter((r) => (r.style === "stand aside" || r.r !== undefined) && r.blind !== undefined);
  const stat = (L: H[]) => {
    const tr = L.filter((r) => typeof r.r === "number");
    const bl = L.filter((r) => typeof r.blind === "number");
    const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
    return { decisions: L.length, filled: tr.length, fill_rate: L.length ? +(tr.length / L.filter((r) => r.style !== "stand aside").length || 0).toFixed(2) : null, tp1_first: tr.length ? +(tr.filter((r) => r.r > 0).length / tr.length).toFixed(2) : null, avg_r: tr.length ? +mean(tr.map((r) => r.r)).toFixed(2) : null, blind_avg_r: bl.length ? +mean(bl.map((r) => r.blind)).toFixed(2) : null };
  };
  const by = (k: string) => Object.fromEntries([...new Set(done.map((r) => r[k]))].sort().map((v) => [v, stat(done.filter((r) => r[k] === v))]));
  const bucket = (s: number) => (s >= 3 ? "+3..+5 bullish" : s <= -3 ? "-5..-3 bearish" : "-2..+2 mixed");
  done.forEach((r) => (r.bucket = bucket(r.score)));
  const report = { at: new Date().toISOString(), coins: got, decisions: done.length, all: stat(done.filter((r) => r.style !== "stand aside")), by_style: by("style"), by_score: by("bucket"), by_position: by("position") };
  writeFileSync(path.join(DIR(), `ichi-backtest-${tf}.json`), JSON.stringify({ report, rows: done }, null, 1));
  const line = (k: string, s: H) => console.log(`  ${k.padEnd(22)} ${String(s.decisions).padStart(5)} decisions · filled ${s.filled} (${s.fill_rate ?? "-"}) · TP1 first ${s.tp1_first ?? "-"} · avg ${s.avg_r ?? "-"}R per trade · blind same-bracket entry ${s.blind_avg_r ?? "-"}R`);
  console.log(`\nICHIMOKU BACKTEST ${tf} · ${got} coins · ${done.length} decisions · ${tf === "15m" ? "one every 6h per coin, 12h to fill, 48h to resolve" : "one a day per coin, 72h to fill, 7d to resolve"}, 2% costs`);
  line("all plans", report.all);
  console.log(" by style:"); for (const [k, s] of Object.entries(report.by_style)) line(k, s as H);
  console.log(" by 4h score:"); for (const [k, s] of Object.entries(report.by_score)) line(k, s as H);
  console.log(" by cloud position:"); for (const [k, s] of Object.entries(report.by_position)) line(k, s as H);
  console.log(`saved data/quant/ichi-backtest-${tf}.json`);
}
