import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadCandles } from "./candles";
import { FEATS, features, TRADEABLE } from "./pop";

/**
 * DUMP POPULATION (Pedro, 29 Sep: "is this coin about to dump?"). The pump model only sees quiet 6h zones; an LP
 * entry can happen at any hour, so here EVERY traded hour of every coin in Pedro's universe is a row, featurised
 * exactly like pop.ts (candles with t < zone_to only; run with H=24 so the look-back features match the live
 * loading model's conventions).
 *
 * Label  y = 1 when any hourly close in the next DUMP_H hours is ≤ DUMP_X × the close at zone end (a -30% close
 *        is where an LP position is already out of its useful range or at the hard stop).
 * Coins  universe 1 (gt_zones.jsonl, picked around pumps) + universe 2 (u2_zones_snap.jsonl, every graduate,
 *        outcome-blind), tagged in `src` so the honest number can be read on U2 alone.
 * Rows   every STRIDE hours (hourly rows of one coin are near-duplicates; the stride keeps the count honest).
 * Output data/lab/dumppop.csv for lab/export_dump.py.
 */
const LAB = path.join(process.cwd(), "data", "lab");
const ZONE_H = Number(process.env.ZONE_H ?? 6);
const DUMP_H = Number(process.env.DUMP_H ?? 12);
const DUMP_X = Number(process.env.DUMP_X ?? 0.7);
const STRIDE = Number(process.env.STRIDE ?? 2);
const MIN_ZONE_USD = 2_000;

function main() {
  const lines = [["key", "mint", "src", "zone_to", "y", "fwd_min", "fwd_max", ...FEATS].join(",")];
  const seen = new Set<string>();
  let n = 0;
  let pos = 0;
  for (const [file, src] of [["gt_zones.jsonl", "u1"], ["u2_zones_snap.jsonl", "u2"]] as const) {
    const f = path.join(LAB, file);
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").trim().split("\n")) {
      const c = JSON.parse(line) as { mint: string; created_t?: number; events?: { onset_t: number; verified?: boolean }[] };
      if (seen.has(c.mint)) continue;
      seen.add(c.mint);
      const cs = loadCandles(c.mint);
      if (!cs || cs.length < ZONE_H + DUMP_H + 2) continue;
      const verified = (c.events ?? []).filter((e) => e.verified).map((e) => e.onset_t);
      for (let i = ZONE_H - 1; i < cs.length - 1; i += STRIDE) {
        const w = cs.slice(i - ZONE_H + 1, i + 1);
        if (w.at(-1)!.t - w[0].t > (ZONE_H + 2) * 3600) continue; // dead hours
        if (w.reduce((s, k) => s + k.v, 0) < MIN_ZONE_USD) continue;
        const fwdC = cs.slice(i + 1).filter((k) => k.t <= cs[i].t + DUMP_H * 3600);
        if (fwdC.length < DUMP_H / 2) continue; // not enough future to judge (coin died or data ends)
        // Cheap universe gate first (the feature pass is the slow part).
        const ageH = (cs[i].t + 3600 - (c.created_t ?? cs[0].t)) / 3600;
        const mcap = c.mint.endsWith("pump") ? cs[i].c * 1e9 : null;
        const usd24 = cs.slice(Math.max(0, i - 30), i + 1).filter((k) => k.t > cs[i].t - 24 * 3600).reduce((s, k) => s + k.v, 0);
        if (ageH < TRADEABLE.minAgeH || mcap === null || mcap < TRADEABLE.minMcap || mcap > TRADEABLE.maxMcap || usd24 < TRADEABLE.minUsd24h) continue;
        const fmin = Math.min(...fwdC.map((k) => k.c)) / cs[i].c;
        const fmax = Math.max(...fwdC.map((k) => k.c)) / cs[i].c;
        const y = fmin <= DUMP_X ? 1 : 0;
        const ft = features(cs, i, c.mint, verified);
        lines.push([`${c.mint}:${cs[i].t}`, c.mint, src, cs[i].t + 3600, y, fmin.toFixed(3), fmax.toFixed(3), ...FEATS.map((k) => (ft[k] === null || !Number.isFinite(ft[k]!) ? "" : +ft[k]!.toFixed(5)))].join(","));
        n++;
        pos += y;
      }
    }
  }
  writeFileSync(path.join(LAB, process.env.POP_OUT ?? "dumppop.csv"), lines.join("\n") + "\n");
  console.log(`dump population: ${n} rows from ${seen.size} coins · ${pos} fell to ≤${DUMP_X}x within ${DUMP_H}h (${((pos / Math.max(1, n)) * 100).toFixed(2)}%)`);
}

main();
