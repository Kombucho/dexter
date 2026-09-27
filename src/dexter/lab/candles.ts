import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { kline } from "../feeds/gmgn";

/**
 * Permanent hourly candle store for every lab coin (data/lab/candles/<mint>.json), so the whole quiet-window
 * population (~128k windows) can be featurised from candles alone: stage 1 of the two-stage model.
 * GMGN keeps the newest 100 candles per call, so history is paged in 96h slices. Resumable: a coin's file is
 * extended from its last candle, never refetched. Candles are prices only; pump LABELS still come from the
 * on-chain-verified events in gt_zones.jsonl (GMGN candles print phantom pumps).
 */
export const CANDLES = path.join(process.cwd(), "data", "lab", "candles");
export type C = { t: number; o: number; h: number; l: number; c: number; v: number };

export function loadCandles(mint: string): C[] | null {
  const f = path.join(CANDLES, `${mint}.json`);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as C[]) : null;
}

async function fetchRange(mint: string, from: number, to: number): Promise<C[]> {
  const out: C[] = [];
  for (let a = from; a < to; a += 96 * 3600) {
    const page = await kline(mint, "1h", a, Math.min(to, a + 96 * 3600)).catch(() => []);
    for (const k of page) out.push({ t: k.time > 1e12 ? Math.floor(k.time / 1000) : k.time, o: Number(k.open), h: Number(k.high), l: Number(k.low), c: Number(k.close), v: Number(k.volume) }); // volume = USD
  }
  return out;
}

async function main() {
  mkdirSync(CANDLES, { recursive: true });
  const coins = readFileSync(path.join(process.cwd(), "data", "lab", process.env.ZONES_OUT ?? "gt_zones.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { mint: string; first_t?: number; hours: number });
  const now = Math.floor(Date.now() / 1000);
  const end = now - (now % 3600);
  let i = 0;
  for (const c of coins) {
    i++;
    if (!c.first_t || c.hours < 12) continue;
    const have = loadCandles(c.mint) ?? [];
    const from = have.length ? have.at(-1)!.t + 3600 : c.first_t;
    if (from >= end - 3600) continue;
    const add = await fetchRange(c.mint, from, end);
    const seen = new Set<number>();
    const all = [...have, ...add].filter((k) => k.c > 0 && !seen.has(k.t) && (seen.add(k.t), true)).sort((a, b) => a.t - b.t);
    writeFileSync(path.join(CANDLES, `${c.mint}.json`), JSON.stringify(all));
    if (i % 50 === 0) console.log(`  ${i}/${coins.length} coins`);
  }
  console.log(`done: ${i} coins`);
}

if (process.argv[1]?.endsWith("candles.ts")) main();
