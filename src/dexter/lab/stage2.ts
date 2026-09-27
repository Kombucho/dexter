import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { zoneFeatures } from "./zonefeatures";

/**
 * STAGE 2: on-chain zone features (absorption, who absorbed, wallet reputation, tool fingerprints, timing sync)
 * for the windows stage 1 ranks highest, and only those. The on-chain read costs ~1 min per window, so it can't
 * cover 30k+ windows, but it doesn't need to: live, Dexter would read on-chain only what stage 1 already flagged.
 *
 * The stage-2 population is EXACTLY stage 1's top TOP_FRAC (out-of-fold scores, lab/rounds.py scores_<round>.csv),
 * pumps and non-pumps alike, so total lift = stage-1 lift at TOP_FRAC × stage-2 lift inside it.
 *   SCORES=scores_u2-5.csv TOP_FRAC=0.03 POP=pop_u2.csv OUT=stage2_u2.csv npx tsx src/dexter/lab/stage2.ts
 * Resumable: zone features are cached per key in data/lab/stage2_features.jsonl.
 */
const LAB = path.join(process.cwd(), "data", "lab");
const SCORES = process.env.SCORES ?? "scores_u2-5.csv";
const TOP_FRAC = Number(process.env.TOP_FRAC ?? 0.03);
const POP = process.env.POP ?? "pop_u2.csv";
const OUT = process.env.OUT ?? "stage2_u2.csv";
const CACHE = path.join(LAB, "stage2_features.jsonl");
const LEAKY = new Set(["top_net_buyers", "z_mcap", "z_age_h", "z_range_x", "z_volume_per_move", "zone_repeat_loaders"]);

function csv(file: string): Record<string, string>[] {
  const [head, ...rows] = readFileSync(path.join(LAB, file), "utf8").trim().split("\n");
  const h = head.split(",");
  return rows.map((r) => Object.fromEntries(r.split(",").map((v, i) => [h[i], v])));
}

async function main() {
  const scores = csv(SCORES).sort((a, b) => Number(b.s1) - Number(a.s1));
  const top = scores.slice(0, Math.ceil(scores.length * TOP_FRAC));
  console.log(`stage 2: top ${(TOP_FRAC * 100).toFixed(1)}% of ${scores.length} windows = ${top.length} (${top.filter((r) => r.y === "1").length} pumps)`);
  const done = new Map<string, Record<string, unknown>>();
  if (existsSync(CACHE)) for (const l of readFileSync(CACHE, "utf8").trim().split("\n").filter(Boolean)) {
    const j = JSON.parse(l);
    done.set(j.key, j.features);
  }
  let i = 0;
  for (const r of top) {
    i++;
    if (done.has(r.key)) continue;
    const zoneTo = Number(r.zone_to);
    try {
      const f = await zoneFeatures({ mint: r.mint, kind: "control", zone_from: zoneTo - 6 * 3600, zone_to: zoneTo, next_x: 0, zone_range_x: 0, zone_usd: 0, mcap_at_zone_end: 0, age_h_at_zone_end: 0 });
      appendFileSync(CACHE, JSON.stringify({ key: r.key, features: f }) + "\n");
      done.set(r.key, f as Record<string, unknown>);
    } catch (e) {
      console.log(`  ${r.key.slice(0, 14)} skipped: ${(e as Error).message.slice(0, 80)}`);
    }
    if (i % 25 === 0) console.log(`  ${i}/${top.length}`);
  }
  // Merge: stage-1 candle features + stage-1 score + on-chain features (numeric, non-leaky) per window.
  const pop = new Map(csv(POP).map((r) => [r.key, r]));
  const s1 = new Map(top.map((r) => [r.key, r.s1]));
  const rows = top.filter((r) => done.has(r.key) && pop.has(r.key));
  const zkeys = [...new Set(rows.flatMap((r) => Object.keys(done.get(r.key)!)))].filter((k) => !LEAKY.has(k) && rows.some((r) => typeof done.get(r.key)![k] === "number" || typeof done.get(r.key)![k] === "boolean"));
  const base = Object.keys(pop.values().next().value!);
  const lines = [[...base, "s1", ...zkeys.map((k) => `oc_${k}`)].join(",")];
  for (const r of rows) {
    const p = pop.get(r.key)!;
    const f = done.get(r.key)!;
    const v = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "boolean" ? (x ? 1 : 0) : "");
    lines.push([...base.map((k) => p[k]), s1.get(r.key), ...zkeys.map((k) => v(f[k]))].join(","));
  }
  writeFileSync(path.join(LAB, OUT), lines.join("\n") + "\n");
  console.log(`wrote ${OUT}: ${rows.length} windows · ${rows.filter((r) => r.y === "1").length} pumps · ${zkeys.length} on-chain features`);
}

main();
