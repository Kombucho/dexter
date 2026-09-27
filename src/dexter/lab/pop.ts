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
const ZONE_H = 6;
const H = 6;
const PUMP_X = 3;
const SIDEWAYS_X = 1.8;
const MIN_ZONE_USD = 2_000;

const FEATS = [
  "z_range", "z_usd_log", "z_close_pos", "z_vol_back", "z_up_share", "z_wick", "z_trend",
  "ret_24h", "ret_72h", "dd_ath", "up_atl", "age_h_log", "vol_ratio_48h", "range_ratio_48h", "usd_24h_log",
  "quiet_run_h", "big_moves_72h", "h_since_2x", "prior_pumps", "mcap_log", "is_pump", "hour_utc", "dow",
] as const;

function features(cs: C[], i: number, mint: string, verifiedOnsets: number[]): Record<(typeof FEATS)[number], number | null> {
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
  };
}

function main() {
  const coins = readFileSync(path.join(LAB, "gt_zones.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const lines = [["key", "mint", "zone_to", "y", "fwd", ...FEATS].join(",")];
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
      else if (verified.some((o) => o >= cs[i].t && o <= cs[i].t + H * 3600)) y = 1;
      else {
        dropped++;
        continue;
      }
      const f = features(cs, i, c.mint, verified);
      lines.push([`${c.mint}:${cs[i].t}`, c.mint, cs[i].t + 3600, y, fwd.toFixed(3), ...FEATS.map((k) => (f[k] === null || !Number.isFinite(f[k]!) ? "" : +f[k]!.toFixed(5)))].join(","));
      n++;
      pos += y;
    }
  }
  writeFileSync(path.join(LAB, "pop.csv"), lines.join("\n") + "\n");
  console.log(`population: ${n} quiet windows · ${pos} before a confirmed ≥3x (${((pos / n) * 100).toFixed(3)}%) · ${dropped} unconfirmed ≥3x dropped · ${noCandles} coins without candles`);
}

main();
