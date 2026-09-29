import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadCandles } from "./candles";

/**
 * TRADE POPULATION (Pedro, 29 Sep: "a bot that apes in, reaps rewards and is out looking for the same setup"; the
 * horizon is 2h, not 12-24h). One row per decision point (every STRIDE 5m candles) of every coin in Pedro's universe
 * (age ≥7d, $300k-20M, ≥$100k/24h), from GeckoTerminal 5m candles (lab/candles5m.ts).
 *
 * Label = the trade itself, on 5m CLOSES (wicks print phantom levels): enter at the close of candle i, then over the
 * next 2h record the minute each level is first closed at: up_X (+X%) and dn_Y (−Y%), plus the 2h exit return. Any
 * take-profit / stop pair (triple barrier: TP first, SL first, or out at 2h) is read off these columns in
 * lab/export_trade.py, so the exit rules are chosen from the data instead of fixed here.
 *
 * Features use candles t ≤ candle i only. Output: data/lab/tradepop.csv.
 */
const LAB = path.join(process.cwd(), "data", "lab");
const STRIDE = Number(process.env.STRIDE ?? 3); // 15 min
const H = 24; // 2h of 5m candles
const UPS = [5, 10, 20, 30, 50];
const DNS = [5, 10, 15, 20, 30];
const DAY = 288;
type C = { t: number; o: number; h: number; l: number; c: number; v: number };

export const TRADE_FEATS = [
  "r_5m", "r_15m", "r_30m", "r_1h", "r_2h", "r_6h", "r_24h",
  "vol_30m_vs_6h", "vol_1h_log", "usd_24h_log", "vol_spike_30m",
  "range_1h", "range_6h", "wick_1h", "green_vol_1h", "rv_1h", "rv_ratio",
  "pos_24h", "dd_24h_high", "up_24h_low", "dead_1h", "mcap_log", "hour_utc",
] as const;

/** Point-in-time features at 5m candle i (needs ≥ 24h of history). Shared with the live scorer. */
export function tradeFeatures(cs: C[], i: number, mint: string): Record<(typeof TRADE_FEATS)[number], number | null> {
  const c = cs[i].c;
  const back = (n: number) => (i - n >= 0 ? cs[i - n].c : null);
  const ratio = (n: number) => {
    const b = back(n);
    return b ? c / b : null;
  };
  const win = (n: number) => cs.slice(Math.max(0, i - n + 1), i + 1);
  const sum = (ks: C[]) => ks.reduce((s, k) => s + k.v, 0);
  const lr = (ks: C[]) => ks.slice(1).map((k, j) => Math.log(k.c / ks[j].c));
  const sd = (xs: number[]) => {
    if (xs.length < 2) return null;
    const m = xs.reduce((s, v) => s + v, 0) / xs.length;
    return Math.sqrt(xs.reduce((s, v) => s + (v - m) ** 2, 0) / xs.length);
  };
  const h1 = win(12);
  const h6 = win(72);
  const d1 = win(DAY);
  const v6per30 = sum(h6) / 12;
  const vols = d1.map((k) => k.v).sort((a, b) => a - b);
  const medV = vols[Math.floor(vols.length / 2)] || 0;
  const hi24 = Math.max(...d1.map((k) => k.c));
  const lo24 = Math.min(...d1.map((k) => k.c));
  const u1 = sum(h1);
  const rv1 = sd(lr(h1));
  const rv24 = sd(lr(d1));
  return {
    r_5m: ratio(1), r_15m: ratio(3), r_30m: ratio(6), r_1h: ratio(12), r_2h: ratio(24), r_6h: ratio(72), r_24h: ratio(DAY),
    vol_30m_vs_6h: v6per30 > 0 ? sum(win(6)) / v6per30 : null,
    vol_1h_log: Math.log10(u1 + 1),
    usd_24h_log: Math.log10(sum(d1) + 1),
    vol_spike_30m: medV > 0 ? Math.max(...win(6).map((k) => k.v)) / medV : null,
    range_1h: Math.max(...h1.map((k) => k.h)) / Math.min(...h1.map((k) => k.l)),
    range_6h: Math.max(...h6.map((k) => k.h)) / Math.min(...h6.map((k) => k.l)),
    wick_1h: h1.reduce((s, k) => s + (k.h - k.l) / k.c, 0) / h1.length,
    green_vol_1h: u1 > 0 ? h1.filter((k) => k.c >= k.o).reduce((s, k) => s + k.v, 0) / u1 : null,
    rv_1h: rv1,
    rv_ratio: rv1 !== null && rv24 ? rv1 / rv24 : null,
    pos_24h: hi24 > lo24 ? (c - lo24) / (hi24 - lo24) : 0.5,
    dd_24h_high: c / hi24,
    up_24h_low: c / lo24,
    dead_1h: h1.filter((k) => k.v <= 0).length,
    mcap_log: mint.endsWith("pump") ? Math.log10(c * 1e9) : null,
    hour_utc: new Date(cs[i].t * 1000).getUTCHours(),
  };
}

function main() {
  const pools = JSON.parse(readFileSync(path.join(LAB, "universe_pools.json"), "utf8")) as Record<string, string>;
  const head = ["key", "mint", "t", ...UPS.map((u) => `up${u}`), ...DNS.map((d) => `dn${d}`), "ret_2h", "max_2h", "min_2h", ...TRADE_FEATS];
  const lines = [head.join(",")];
  let n = 0;
  let coins = 0;
  for (const mint of Object.keys(pools)) {
    const f = path.join(LAB, "candles5m", `${mint}.json`);
    if (!existsSync(f)) continue;
    const cs = JSON.parse(readFileSync(f, "utf8")) as C[];
    if (cs.length < DAY + H) continue;
    const born = loadCandles(mint)?.[0]?.t ?? cs[0].t; // age from the longer hourly history when we have it
    let rows = 0;
    for (let i = DAY; i < cs.length - 1; i += STRIDE) {
      const c = cs[i].c;
      // Gaps: a 5m series with holes (no trades) must still span ~2h forward and ~24h back.
      if (cs[i].t - cs[i - DAY].t > 30 * 3600) continue;
      const fwd = cs.slice(i + 1).filter((k) => k.t <= cs[i].t + H * 300);
      if (fwd.length < H / 2) continue;
      const usd24 = cs.slice(i - DAY + 1, i + 1).reduce((s, k) => s + k.v, 0);
      const mcap = mint.endsWith("pump") ? c * 1e9 : null;
      if ((cs[i].t - born) / 3600 < 7 * 24 || mcap === null || mcap < 300_000 || mcap > 20_000_000 || usd24 < 100_000) continue;
      const first = (hit: (x: number) => boolean) => {
        const k = fwd.find((q) => hit(q.c / c));
        return k ? Math.round((k.t - cs[i].t) / 60) : "";
      };
      const ft = tradeFeatures(cs, i, mint);
      lines.push([
        `${mint}:${cs[i].t}`, mint, cs[i].t,
        ...UPS.map((u) => first((x) => x >= 1 + u / 100)),
        ...DNS.map((d) => first((x) => x <= 1 - d / 100)),
        (fwd.at(-1)!.c / c).toFixed(4), (Math.max(...fwd.map((k) => k.c)) / c).toFixed(4), (Math.min(...fwd.map((k) => k.c)) / c).toFixed(4),
        ...TRADE_FEATS.map((k) => (ft[k] === null || !Number.isFinite(ft[k]!) ? "" : +ft[k]!.toFixed(5))),
      ].join(","));
      n++;
      rows++;
    }
    if (rows) coins++;
  }
  writeFileSync(path.join(LAB, "tradepop.csv"), lines.join("\n") + "\n");
  console.log(`trade population: ${n} decision points (every ${STRIDE * 5} min) from ${coins} coins`);
}

if (path.basename(process.argv[1] ?? "") === "tradepop.ts") main();
