import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadCandles, type C } from "./candles";

/**
 * STAGE 1 POPULATION: every sideways traded 6h window on every lab coin (hourly grid), featurised from candles
 * that closed before the window ended. No sampling and no reweighting: precision and lift are read off the real
 * population, so a 42x claim at the top 0.5% is measurable (the 500-window blind sample couldn't see past ~10x).
 *
 * Label per window (horizon 6h, ≥3x best close):
 *   1     the move is an on-chain-confirmed pump (gt_zones.jsonl event, onset within the next 6h)
 *   drop  ≥3x on candles but not confirmed (phantom, unverifiable or too thin): never labelled either way
 *   0     everything else
 * Every feature uses candles with t < zone_to only; the label uses candles from zone_to on.
 * Output: data/lab/pop.csv (one row per window) for lab/rounds.py.
 */
const LAB = path.join(process.cwd(), "data", "lab");
/** PEDRO'S UNIVERSE (28 Sep 2026): what he would actually trade, judged only with what is known at zone end.
 *  age ≥ 7 days · market cap $300k-20M · ≥ $100k traded in the last 24h. Every round from here is scored inside it. */
export const TRADEABLE = { minAgeH: 7 * 24, minMcap: 300_000, maxMcap: 20_000_000, minUsd24h: 100_000 };
// Target and zone are parameters (Pedro, 28 Sep: ≥2x and longer horizons are fine targets too).
const ZONE_H = Number(process.env.ZONE_H ?? 6);
const H = Number(process.env.H ?? 6);
const PUMP_X = Number(process.env.PUMP_X ?? 3);
const SIDEWAYS_X = Number(process.env.SIDEWAYS_X ?? 1.8);
/** verified: y=1 only for on-chain-confirmed events (gt_zones, 3x/6h only). candle: phantom-resistant candle label,
 *  the multiple must hold on TWO consecutive hourly closes with ≥ MIN_MOVE_USD traded on the way up; a raw spike
 *  that fails either test is y=-1 (counted as a failure). lab/labelcheck.ts measures its error rate on-chain. */
const LABEL = process.env.LABEL ?? "verified";
const MIN_MOVE_USD = Number(process.env.MIN_MOVE_USD ?? 10_000);
const MIN_ZONE_USD = 2_000;

export const FEATS = [
  "z_range", "z_usd_log", "z_close_pos", "z_vol_back", "z_up_share", "z_wick", "z_trend",
  "ret_24h", "ret_72h", "dd_ath", "up_atl", "age_h_log", "vol_ratio_48h", "range_ratio_48h", "usd_24h_log",
  "quiet_run_h", "big_moves_72h", "h_since_2x", "prior_pumps", "mcap_log", "is_pump", "hour_utc", "dow",
  // c2_: accumulation shape (round 6 family): staircase lows, compression, green-candle volume, springs, dumps.
  "c2_vol_peak_share", "c2_higher_lows", "c2_low_slope", "c2_high_slope", "c2_close_vwap", "c2_rv_ratio",
  "c2_vol_slope_72h", "c2_green_vol_share", "c2_to_72h_high", "c2_spring", "c2_dumps_72h",
] as const;

export function features(cs: C[], i: number, mint: string, verifiedOnsets: number[]): Record<(typeof FEATS)[number], number | null> {
  const w = cs.slice(i - ZONE_H + 1, i + 1);
  const closes = w.map((k) => k.c);
  const lo = Math.min(...closes);
  const hi = Math.max(...closes);
  const usd = w.reduce((s, k) => s + k.v, 0);
  const at = (h: number) => {
    // close of the candle ≈ h hours before candle i
    const t = cs[i].t - h * 3600;
    for (let j = i; j >= 0; j--) if (cs[j].t <= t) return cs[j].c;
    return null;
  };
  const past = cs.slice(0, i + 1);
  const ath = Math.max(...past.map((k) => k.c));
  const atl = Math.min(...past.map((k) => k.c));
  const prev48 = cs.slice(0, i - ZONE_H + 1).filter((k) => k.t >= w[0].t - 48 * 3600);
  const prevUsd6 = prev48.length ? (prev48.reduce((s, k) => s + k.v, 0) / prev48.length) * 6 : null;
  const prevRange = prev48.length ? Math.max(...prev48.map((k) => k.c)) / Math.min(...prev48.map((k) => k.c)) : null;
  const last24 = cs.slice(0, i + 1).filter((k) => k.t > cs[i].t - 24 * 3600);
  // How long the coin has been sideways: consecutive earlier hours whose 6h window was also quiet.
  let run = 0;
  for (let j = i - 1; j >= ZONE_H - 1 && run < 96; j--) {
    const ww = cs.slice(j - ZONE_H + 1, j + 1).map((k) => k.c);
    if (Math.max(...ww) / Math.min(...ww) > SIDEWAYS_X) break;
    run++;
  }
  // Earlier hourly moves ≥2x within 6h (candle-based, past only).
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
  const d = new Date(t * 1000);
  const slope = (ys: number[]) => {
    const n = ys.length;
    const mx = (n - 1) / 2;
    const my = ys.reduce((s, v) => s + v, 0) / n;
    const num = ys.reduce((s, v, k) => s + (k - mx) * (v - my), 0);
    const den = ys.reduce((s, _, k) => s + (k - mx) ** 2, 0);
    return den ? num / den : 0;
  };
  const lr = (xs: number[]) => xs.slice(1).map((v, k) => Math.log(v / xs[k]));
  const sd = (xs: number[]) => {
    const m = xs.reduce((s, v) => s + v, 0) / Math.max(1, xs.length);
    return Math.sqrt(xs.reduce((s, v) => s + (v - m) ** 2, 0) / Math.max(1, xs.length));
  };
  const vwap = usd > 0 ? w.reduce((s, k) => s + k.c * k.v, 0) / usd : null;
  const past24 = cs.slice(Math.max(0, i - 24), i + 1).map((k) => k.c);
  const days = [0, 1, 2].map((dd) => cs.slice(0, i + 1).filter((k) => k.t > cs[i].t - (dd + 1) * 86400 && k.t <= cs[i].t - dd * 86400).reduce((s, k) => s + k.v, 0));
  const hi72 = Math.max(...cs.slice(Math.max(0, i - 72), i + 1).map((k) => k.h));
  const lows = w.map((k) => k.l);
  const medLow = [...lows].sort((a, b) => a - b)[Math.floor(lows.length / 2)];
  let dumps = 0;
  for (let j = Math.max(0, i - 72); j < i - H; j++) if (Math.min(...cs.slice(j + 1, j + 1 + H).map((k) => k.c)) / cs[j].c <= 0.5) dumps++;
  const c2 = {
    c2_vol_peak_share: usd > 0 ? Math.max(...w.map((k) => k.v)) / usd : null,
    c2_higher_lows: w.slice(1).filter((k, j) => k.l >= w[j].l).length / (w.length - 1),
    c2_low_slope: slope(w.map((k) => k.l / lo)),
    c2_high_slope: slope(w.map((k) => k.h / lo)),
    c2_close_vwap: vwap ? cs[i].c / vwap : null,
    c2_rv_ratio: past24.length > 8 ? sd(lr(closes)) / (sd(lr(past24)) || 1e-9) : null,
    c2_vol_slope_72h: days[2] > 0 ? Math.log10((days[0] + 1) / (days[2] + 1)) : null,
    c2_green_vol_share: usd > 0 ? w.filter((k) => k.c >= k.o).reduce((s, k) => s + k.v, 0) / usd : null,
    c2_to_72h_high: cs[i].c / hi72,
    c2_spring: Math.min(...lows) / medLow,
    c2_dumps_72h: dumps,
  };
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
    dd_ath: cs[i].c / ath,
    up_atl: cs[i].c / atl,
    age_h_log: Math.log10((t - cs[0].t) / 3600),
    vol_ratio_48h: prevUsd6 ? usd / prevUsd6 : null,
    range_ratio_48h: prevRange ? hi / lo / prevRange : null,
    usd_24h_log: Math.log10(last24.reduce((s, k) => s + k.v, 0) + 1),
    quiet_run_h: run,
    big_moves_72h: big,
    h_since_2x: lastBig === null ? null : (t - lastBig) / 3600,
    prior_pumps: verifiedOnsets.filter((o) => o < cs[i].t - H * 3600).length,
    mcap_log: mint.endsWith("pump") ? Math.log10(cs[i].c * 1e9) : null,
    is_pump: mint.endsWith("pump") ? 1 : 0,
    hour_utc: d.getUTCHours(),
    dow: d.getUTCDay(),
    ...c2,
  };
}

function main() {
  const coins = readFileSync(path.join(LAB, process.env.ZONES_OUT ?? "gt_zones.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const lines = [["key", "mint", "zone_to", "y", "fwd", "tradeable", ...FEATS].join(",")];
  let n = 0;
  let pos = 0;
  let dropped = 0;
  let noCandles = 0;
  for (const c of coins) {
    const cs = loadCandles(c.mint);
    if (!cs || cs.length < ZONE_H + H + 2) {
      noCandles++;
      continue;
    }
    const verified = (c.events as { onset_t: number; verified?: boolean }[]).filter((e) => e.verified).map((e) => e.onset_t);
    for (let i = ZONE_H - 1; i < cs.length - H; i++) {
      const w = cs.slice(i - ZONE_H + 1, i + 1);
      if (w.at(-1)!.t - w[0].t > (ZONE_H + 2) * 3600) continue; // dead hours
      const cl = w.map((k) => k.c);
      if (Math.max(...cl) / Math.min(...cl) > SIDEWAYS_X || w.reduce((s, k) => s + k.v, 0) < MIN_ZONE_USD) continue;
      const fwdC = cs.slice(i + 1, i + 1 + H).filter((k) => k.t <= cs[i].t + H * 3600);
      if (!fwdC.length) continue;
      const fwd = Math.max(...fwdC.map((k) => k.c)) / cs[i].c;
      let y: number;
      if (fwd < PUMP_X) y = 0;
      else if (LABEL === "candle") {
        const j0 = i + 1;
        let held = 0;
        let peakJ = j0;
        for (let j = j0; j < Math.min(cs.length - 1, j0 + fwdC.length); j++) {
          const m = Math.min(cs[j].c, cs[j + 1].c) / cs[i].c;
          if (m > held) {
            held = m;
            peakJ = j;
          }
        }
        const moveUsd = cs.slice(j0, peakJ + 1).reduce((s2, k) => s2 + k.v, 0);
        y = held >= PUMP_X && moveUsd >= MIN_MOVE_USD ? 1 : -1;
        if (y === -1) dropped++;
      }
      else if (verified.some((o) => o >= cs[i].t && o <= cs[i].t + H * 3600)) y = 1;
      else {
        // Unconfirmed ≥3x: kept as y=-1. rounds.py counts them as FAILURES by default (live, a phantom pump
        // flagged is a losing trade); --unconfirmed exclude drops them for the optimistic bound.
        dropped++;
        y = -1;
      }
      const f = features(cs, i, c.mint, verified);
      // Age from the coin's creation (gt_zones created_t) when known, else from its first candle.
      const ageH = (cs[i].t + 3600 - (c.created_t ?? cs[0].t)) / 3600;
      const mcap = f.mcap_log === null ? null : 10 ** f.mcap_log;
      const tradeable = ageH >= TRADEABLE.minAgeH && mcap !== null && mcap >= TRADEABLE.minMcap && mcap <= TRADEABLE.maxMcap && 10 ** (f.usd_24h_log ?? 0) - 1 >= TRADEABLE.minUsd24h ? 1 : 0;
      lines.push([`${c.mint}:${cs[i].t}`, c.mint, cs[i].t + 3600, y, fwd.toFixed(3), tradeable, ...FEATS.map((k) => (f[k] === null || !Number.isFinite(f[k]!) ? "" : +f[k]!.toFixed(5)))].join(","));
      n++;
      if (y === 1) pos++;
    }
  }
  writeFileSync(path.join(LAB, process.env.POP_OUT ?? "pop.csv"), lines.join("\n") + "\n");
  console.log(`population: ${n} quiet windows · ${pos} before a ${LABEL} ≥${PUMP_X}x in ${H}h (zone ${ZONE_H}h) (${((pos / n) * 100).toFixed(3)}%) · ${dropped} spikes/unconfirmed kept as y=-1 · ${noCandles} coins without candles`);
}

// Imported by lab/dumppop.ts for the features: only run as a script.
if (path.basename(process.argv[1] ?? "") === "pop.ts") main();
