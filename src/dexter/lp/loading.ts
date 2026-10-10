import { readFileSync } from "node:fs";
import path from "node:path";
import { kline, tokenInfo } from "../feeds/gmgn";
import { ohlcv, pools, WSOL } from "./meteora";

/**
 * LOADING SCORE: the pump-zone research, live. Is this coin sitting in a 6h quiet zone that looks like the ones
 * that went ≥2x within 24h? The model (lab/export_loading.py → loading_model.json) is a logistic regression on
 * pop.ts candle features, trained on Pedro's tradeable universe (U1 + outcome-blind U2 graduates, pooled).
 *
 * Honest strength (28 Sep 2026, coin-held-out): AUC ~0.71, ~3x lift in the top 2-10% of quiet windows
 * (≈8% went ≥2x in 24h vs 2.6% base); U1→U2 transfer AUC ~0.78, ~3.5x. A tilt, not a crystal ball.
 *
 * Features are computed EXACTLY as pop.ts does (same window conventions: the zone is the last 6 CLOSED hourly
 * candles; big moves use the 24h horizon the model was trained with) from GMGN hourly candles, the same source
 * as training. Features that need a coin's full history (ATH/ATL, age) or verified past pumps are not in the model.
 * If GMGN fails, Meteora's pool candles are used (pool volume, not token-wide volume: flagged in `source`).
 */
const MODEL = JSON.parse(readFileSync(path.join(process.cwd(), "src", "dexter", "lp", "loading_model.json"), "utf8")) as {
  features: string[];
  median: number[];
  mu: number[];
  sd: number[];
  coef: number[];
  intercept: number;
  neg_score_quantiles: number[];
  calibration_oof: { pctl_from: number; pctl_to: number; went_2x_24h: number | null }[];
  cv_coin_grouped: { base: number };
};
/** DUMP model (lab/export_dump.py → dump_model.json): same candle features, every hour (not only quiet zones);
 *  target: an hourly close ≤0.7x within 12h. Honest strength (29 Sep 2026): coin-held-out AUC 0.86, time-holdout
 *  0.88, top 10% of hours ~5x the 4.4% base. It is largely a BIG-MOVE meter: its top decile also rises ≥1.5x
 *  more often (16% vs ~2%). Direction comes from combining it with the loading read, and only weakly. */
const DUMP = JSON.parse(readFileSync(path.join(process.cwd(), "src", "dexter", "lp", "dump_model.json"), "utf8")) as {
  features: string[];
  median: number[];
  mu: number[];
  sd: number[];
  coef: number[];
  intercept: number;
  neg_score_quantiles: number[];
  calibration_oof: { pctl_from: number; pctl_to: number; dumped_12h: number | null; median_low_12h: number | null }[];
  cv_coin_grouped: { base: number };
};
const ZONE_H = 6;
const H = 24; // the model's target horizon (pop.ts H=24 for the x2_h24_z6 population)
const SIDEWAYS_X = 1.8;
const MIN_ZONE_USD = 2_000;
const HISTORY_H = 120;

type C = { t: number; o: number; h: number; l: number; c: number; v: number };

export interface Loading {
  score: number;
  pctl: number; // where the score sits among quiet windows that did NOT pump (100 = above all of them)
  expected2x: number | null; // historical share of windows in this percentile band that went ≥2x within 24h
  // Dump read (every hour): pctl among hours that did NOT dump; dumped12h = historical share of hours in this band
  // that closed ≤0.7x within 12h (base ~4.4%).
  dump: { score: number; pctl: number; dumped12h: number | null; medianLow12h: number | null };
  quiet: boolean;
  features: Record<string, number | null>;
  source: "gmgn" | "meteora_pool";
  ageH: number | null;
}

async function gmgnHourly(mint: string, from: number, to: number): Promise<C[]> {
  const out: C[] = [];
  for (let a = from; a < to; a += 96 * 3600) {
    const page = await kline(mint, "1h", a, Math.min(to, a + 96 * 3600));
    for (const k of page) out.push({ t: k.time > 1e12 ? Math.floor(k.time / 1000) : k.time, o: Number(k.open), h: Number(k.high), l: Number(k.low), c: Number(k.close), v: Number(k.volume) }); // volume = USD
  }
  const seen = new Set<number>();
  return out.filter((k) => k.c > 0 && !seen.has(k.t) && (seen.add(k.t), true)).sort((a, b) => a.t - b.t);
}

/** pop.ts features (model subset) for the window ending at candle i. Kept line-for-line with pop.ts. */
function features(cs: C[], i: number, mint: string): Record<string, number | null> {
  const w = cs.slice(i - ZONE_H + 1, i + 1);
  const closes = w.map((k) => k.c);
  const lo = Math.min(...closes);
  const hi = Math.max(...closes);
  const usd = w.reduce((s, k) => s + k.v, 0);
  const at = (h: number) => {
    const t = cs[i].t - h * 3600;
    for (let j = i; j >= 0; j--) if (cs[j].t <= t) return cs[j].c;
    return null;
  };
  const prev48 = cs.slice(0, i - ZONE_H + 1).filter((k) => k.t >= w[0].t - 48 * 3600);
  const prevUsd6 = prev48.length ? (prev48.reduce((s, k) => s + k.v, 0) / prev48.length) * 6 : null;
  const prevRange = prev48.length ? Math.max(...prev48.map((k) => k.c)) / Math.min(...prev48.map((k) => k.c)) : null;
  const last24 = cs.slice(0, i + 1).filter((k) => k.t > cs[i].t - 24 * 3600);
  let run = 0;
  for (let j = i - 1; j >= ZONE_H - 1 && run < 96; j--) {
    const ww = cs.slice(j - ZONE_H + 1, j + 1).map((k) => k.c);
    if (Math.max(...ww) / Math.min(...ww) > SIDEWAYS_X) break;
    run++;
  }
  let big = 0;
  let lastBig: number | null = null;
  for (let j = Math.max(0, i - 72); j < i - H; j++) {
    const f = Math.max(...cs.slice(j + 1, j + 1 + H).map((k) => k.c)) / cs[j].c;
    if (f >= 2) {
      big++;
      lastBig = cs[j].t;
    }
  }
  const t = cs[i].t + 3600;
  const r24 = at(24);
  const r72 = at(72);
  return {
    z_range: hi / lo,
    z_usd_log: Math.log10(usd + 1),
    z_close_pos: hi > lo ? (closes.at(-1)! - lo) / (hi - lo) : 0.5,
    z_vol_back: usd > 0 ? w.slice(-2).reduce((s, k) => s + k.v, 0) / usd : null,
    z_up_share: w.filter((k) => k.c >= k.o).length / w.length,
    z_wick: w.reduce((s, k) => s + (k.h - k.l) / k.c, 0) / w.length,
    z_trend: closes.at(-1)! / closes[0],
    ret_24h: r24 ? cs[i].c / r24 : null,
    ret_72h: r72 ? cs[i].c / r72 : null,
    vol_ratio_48h: prevUsd6 ? usd / prevUsd6 : null,
    range_ratio_48h: prevRange ? hi / lo / prevRange : null,
    usd_24h_log: Math.log10(last24.reduce((s, k) => s + k.v, 0) + 1),
    quiet_run_h: run,
    big_moves_72h: big,
    h_since_2x: lastBig === null ? null : (t - lastBig) / 3600,
    mcap_log: mint.endsWith("pump") ? Math.log10(cs[i].c * 1e9) : null,
    is_pump: mint.endsWith("pump") ? 1 : 0,
  };
}

/** Dump-model score for a feature row. `imputed` is true when any model input was missing (median-filled). */
export function dumpRead(f: Record<string, number | null>): { score: number; pctl: number; imputed: boolean } {
  const imputed = DUMP.features.some((k) => {
    const v = f[k];
    return v === null || v === undefined || !Number.isFinite(v);
  });
  const { s, pctl } = rank(DUMP, f);
  return { score: s, pctl, imputed };
}

/** Logistic score + its percentile among the training negatives, for either model. */
function rank(m: { features: string[]; median: number[]; mu: number[]; sd: number[]; coef: number[]; intercept: number; neg_score_quantiles: number[] }, f: Record<string, number | null>) {
  let s = m.intercept;
  m.features.forEach((k, j) => {
    const v = f[k];
    const x = v === null || v === undefined || !Number.isFinite(v) ? m.median[j] : v;
    s += m.coef[j] * ((x - m.mu[j]) / m.sd[j]);
  });
  const q = m.neg_score_quantiles;
  let pctl = 0;
  while (pctl < 100 && q[pctl + 1] <= s) pctl++;
  return { s, pctl };
}
const inBand = (pctl: number) => (b: { pctl_from: number; pctl_to: number }) => pctl >= b.pctl_from && pctl < (b.pctl_to >= 100 ? 101 : b.pctl_to);

function score(f: Record<string, number | null>) {
  const { s, pctl } = rank(MODEL, f);
  const band = MODEL.calibration_oof.find(inBand(pctl));
  const d = rank(DUMP, f);
  const db = DUMP.calibration_oof.find(inBand(d.pctl));
  return { score: s, pctl, expected2x: band?.went_2x_24h ?? null, dump: { score: d.s, pctl: d.pctl, dumped12h: db?.dumped_12h ?? null, medianLow12h: db?.median_low_12h ?? null } };
}

/** Live loading score for a coin (by mint), falling back to its Meteora pool's candles. Null if too little history. */
export async function loadingScore(poolAddress: string, mint: string): Promise<Loading | null> {
  const now = Math.floor(Date.now() / 1000);
  const end = now - (now % 3600);
  let source: Loading["source"] = "gmgn";
  let cs = await gmgnHourly(mint, end - HISTORY_H * 3600, end).catch(() => [] as C[]);
  if (cs.length < 30) {
    source = "meteora_pool";
    // Meteora refuses long 1h ranges ("time range too large"): fetch in 48h chunks.
    const got: C[] = [];
    for (let a = end - HISTORY_H * 3600; a < end; a += 48 * 3600) {
      const part = await ohlcv(poolAddress, "1h", a, Math.min(end, a + 48 * 3600 - 1)).catch(() => []);
      for (const k of part) got.push({ t: k.timestamp, o: k.open, h: k.high, l: k.low, c: k.close, v: k.volume });
    }
    const seen = new Set<number>();
    cs = got.filter((k) => k.c > 0 && !seen.has(k.t) && (seen.add(k.t), true)).sort((a, b) => a.t - b.t);
  }
  cs = cs.filter((k) => k.t + 3600 <= now); // closed candles only: the zone ends at the last full hour
  if (cs.length < ZONE_H + 2) return null;
  const i = cs.length - 1;
  const f = features(cs, i, mint);
  const w = cs.slice(i - ZONE_H + 1, i + 1);
  const gap = w.at(-1)!.t - w[0].t > (ZONE_H + 2) * 3600;
  const quiet = !gap && (f.z_range ?? 99) <= SIDEWAYS_X && w.reduce((s, k) => s + k.v, 0) >= MIN_ZONE_USD;
  const info = await tokenInfo(mint, "sol", 86_400).catch(() => null);
  const created = info?.creation_timestamp ?? null;
  return { ...score(f), quiet, features: f, source, ageH: created ? Math.round((now - created) / 3600) : null };
}

/** One line for Jev / the logs. */
export function describe(r: Loading | null): string {
  if (!r) return "loading: no data";
  const f = r.features;
  const base = (MODEL.cv_coin_grouped.base * 100).toFixed(1);
  const head = r.quiet
    ? `loading pctl ${r.pctl} (top ${Math.max(1, 100 - r.pctl)}% of quiet windows; historically ${r.expected2x === null ? "?" : (r.expected2x * 100).toFixed(1)}% of these went ≥2x in 24h vs ${base}% base)`
    : `not in a quiet zone (6h range ${f.z_range?.toFixed(2)}x): loading model doesn't apply`;
  const age = r.ageH === null ? "" : r.ageH >= 48 ? `, ${Math.round(r.ageH / 24)} days old` : `, ${r.ageH}h old`;
  return `${head}, zone range ${f.z_range?.toFixed(2)}x, vol vs 48h ${f.vol_ratio_48h?.toFixed(2) ?? "?"}x, quiet ${f.quiet_run_h}h, 72h ${f.ret_72h ? `${((f.ret_72h - 1) * 100).toFixed(0)}%` : "?"}${age}${r.source === "meteora_pool" ? " [pool candles]" : ""}`;
}

/** The dump read for Jev (opt-in per picker: lp/conviction.ts dumpRead). */
export function describeDump(r: Loading | null): string | null {
  if (!r) return null;
  const dp = r.dump;
  const base = (DUMP.cv_coin_grouped.base * 100).toFixed(1);
  return `dump pctl ${dp.pctl} (historically ${dp.dumped12h === null ? "?" : (dp.dumped12h * 100).toFixed(1)}% of these hours closed ≤0.7x within 12h vs ${base}% base; the dump model is mostly a big-move meter, high = a large move either way, direction is weak)`;
}

async function main() {
  const r = await pools({ sortBy: "volume_24h:desc", filterBy: `tvl>=10000 && volume_24h>=200000 && is_blacklisted=false && token_y=${WSOL}`, pageSize: 12 });
  const seen = new Set<string>();
  for (const x of r.data) {
    if (seen.has(x.token_x.address)) continue;
    seen.add(x.token_x.address);
    const l = await loadingScore(x.address, x.token_x.address).catch((e) => (console.log(`${x.name}: ${(e as Error).message}`), null));
    console.log(`${x.name.padEnd(18)} ${describe(l)}; ${describeDump(l) ?? "no dump read"}`);
    if (l && process.argv.includes("--features")) console.log("   ", JSON.stringify(Object.fromEntries(Object.entries(l.features).map(([k, v]) => [k, v === null ? null : +v.toFixed(3)]))));
  }
}

if (process.argv[1]?.endsWith("loading.ts")) main();
