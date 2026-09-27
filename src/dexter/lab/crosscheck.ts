import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { kline } from "../feeds/gmgn";

/**
 * Two-source verification of every GeckoTerminal-detected pump (lab/gtzones.ts) against GMGN.
 *
 *   gold    GMGN also shows ≥ AGREE_X from the same onset to the same peak window → fully verified
 *   silver  GeckoTerminal only: kept but flagged. When the two disagreed before, on-chain swaps sided with
 *           GeckoTerminal 3 times out of 3, so a GMGN miss is not proof of a fake.
 *   (GMGN-only pumps never enter: they come from GMGN detection, which printed phantoms.)
 *
 * GMGN measure: best 15m close in (onset, onset + 6h] ÷ the last 15m close at or before onset. Onset times are
 * hourly on GeckoTerminal, so the ±1h tolerance on the start candle absorbs grid differences.
 * Output: data/lab/gt_verify.jsonl, one row per event.
 */
const AGREE_X = 2.5;
const OUT = path.join(process.cwd(), "data", "lab", "gt_verify.jsonl");

async function gmgnMultiple(mint: string, onset: number): Promise<number | null> {
  const cs = await kline(mint, "15m", onset - 3600, onset + 6 * 3600 + 900).catch(() => []);
  const rows = cs.map((c) => ({ t: c.time > 1e12 ? Math.floor(c.time / 1000) : c.time, c: Number(c.close) })).filter((r) => r.c > 0).sort((a, b) => a.t - b.t);
  const at = rows.filter((r) => r.t <= onset).at(-1);
  const after = rows.filter((r) => r.t > onset && r.t <= onset + 6 * 3600);
  if (!at || !after.length) return null;
  return Math.max(...after.map((r) => r.c)) / at.c;
}

async function main() {
  const coins = readFileSync(path.join(process.cwd(), "data", "lab", "gt_zones.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const done = new Set(existsSync(OUT) ? readFileSync(OUT, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).key) : []);
  const events = coins.flatMap((c: { mint: string; events: { onset_t: number; pump_x: number }[] }) => c.events.map((e) => ({ mint: c.mint, ...e, key: `${c.mint}:${e.onset_t}` }))).filter((e) => !done.has(e.key));
  console.log(`cross-checking ${events.length} GeckoTerminal pumps against GMGN (${done.size} already done)`);
  let i = 0;
  for (const e of events) {
    const g = await gmgnMultiple(e.mint, e.onset_t);
    const tier = g === null ? "silver_unreadable" : g >= AGREE_X ? "gold" : "silver_disputed";
    appendFileSync(OUT, JSON.stringify({ key: e.key, mint: e.mint, onset_t: e.onset_t, gecko_x: e.pump_x, gmgn_x: g === null ? null : +g.toFixed(2), tier }) + "\n");
    if (++i % 50 === 0) console.log(`  ${i}/${events.length}`);
  }
  const all = readFileSync(OUT, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const n = (t: string) => all.filter((x) => x.tier === t).length;
  console.log(`tiers: gold ${n("gold")} · silver (GMGN disagrees) ${n("silver_disputed")} · silver (GMGN has no candles) ${n("silver_unreadable")} · total ${all.length}`);
}

if (process.argv[1]?.endsWith("crosscheck.ts")) main();
