import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

/**
 * HOURLY POOL HISTORY for the fee-capture study (PR #3, request 3): for every pool in the SOL-only position harvest, the
 * hours its positions were open, from Meteora's data API `/pools/{address}/volume/history?timeframe=1h` (free; at most
 * ~3 days a call). `fees_usd` is what the pool actually charged that hour, dynamic fee included, which the simulator's
 * base-fee estimate is not. Historical TVL is not served by any endpoint we have (the API's TVL is today's number;
 * rebuilding it means replaying every bin deposit and withdrawal on chain), so `tvl_usd` is null.
 *
 * Input: data/lp/positions_sol_only.jsonl.gz (or POSITIONS=<path>). Output: data/quant/pool-tvl/<pool>.json =
 * [{t, tvl_usd, fees_usd, protocol_fees_usd, volume_usd}]. Resumable: a pool with a file is skipped.
 */
const API = "https://dlmm.datapi.meteora.ag";
const WINDOW_H = 72;
const SPACING_MS = 150; // ~6 req/s, well under the API's 30/s
let next = 0;
async function get<T>(p: string): Promise<T | null> {
  for (let a = 0; a < 4; a++) {
    const wait = next - Date.now();
    next = Math.max(next, Date.now()) + SPACING_MS;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const r = await fetch(API + p, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (r?.ok) return (await r.json().catch(() => null)) as T | null;
    if (r && r.status < 500 && r.status !== 429) return null;
    next = Math.max(next, Date.now() + 5_000 * (a + 1));
  }
  return null;
}

/** Contiguous runs of hours (unix s, hour-aligned) during which any position in the pool was open. */
export function openRuns(positions: { opened: number; closed: number | null }[]) {
  const hours = new Set<number>();
  for (const p of positions) {
    if (!p.closed) continue;
    for (let h = Math.floor(p.opened / 3600); h <= Math.floor(p.closed / 3600) && h - Math.floor(p.opened / 3600) < 24 * 60; h++) hours.add(h * 3600);
  }
  const sorted = [...hours].sort((a, b) => a - b), runs: [number, number][] = [];
  for (const t of sorted) { const last = runs[runs.length - 1]; if (last && t - last[1] === 3600) last[1] = t; else runs.push([t, t]); }
  return runs;
}

async function main() {
  const src = process.env.POSITIONS ?? path.join(process.cwd(), "data", "lp", "positions_sol_only.jsonl.gz");
  const out = path.join(process.cwd(), "data", "quant", "pool-tvl");
  mkdirSync(out, { recursive: true });
  const byPool = new Map<string, { opened: number; closed: number | null }[]>();
  for (const l of gunzipSync(readFileSync(src)).toString().split("\n")) {
    if (!l) continue;
    const o = JSON.parse(l) as { pool: string; opened: number; closed: number | null };
    (byPool.get(o.pool) ?? byPool.set(o.pool, []).get(o.pool)!).push(o);
  }
  const todo = [...byPool].filter(([p]) => !existsSync(path.join(out, `${p}.json`)));
  console.log(`pool history: ${byPool.size} pools, ${todo.length} to fetch`);
  let n = 0, calls = 0;
  const t0 = Date.now();
  for (const [pool, ps] of todo) {
    const rows = new Map<number, { t: number; tvl_usd: null; fees_usd: number; protocol_fees_usd: number; volume_usd: number }>();
    for (const [a, b] of openRuns(ps))
      for (let s = a; s <= b; s += WINDOW_H * 3600) {
        const e = Math.min(b + 3599, s + WINDOW_H * 3600 - 1);
        const j = await get<{ data?: { timestamp: number; volume: number; fees: number; protocol_fees: number }[] }>(`/pools/${pool}/volume/history?timeframe=1h&start_time=${s}&end_time=${e}`);
        calls++;
        for (const d of j?.data ?? []) rows.set(d.timestamp, { t: d.timestamp, tvl_usd: null, fees_usd: +d.fees.toFixed(4), protocol_fees_usd: +d.protocol_fees.toFixed(4), volume_usd: +d.volume.toFixed(2) });
      }
    writeFileSync(path.join(out, `${pool}.json`), JSON.stringify([...rows.values()].sort((x, y) => x.t - y.t)));
    if (++n % 50 === 0) console.log(`  ${n}/${todo.length} pools · ${calls} calls · ~${Math.round(((Date.now() - t0) / n) * (todo.length - n) / 60000)} min left`);
  }
  console.log(`pool history: done, ${n} pools, ${calls} calls`);
}
if (process.argv[1]?.endsWith("poolhistory.ts")) main();
