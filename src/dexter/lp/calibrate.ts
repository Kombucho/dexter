import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ohlcv, pool } from "./meteora";

/**
 * CALIBRATION against real LP outcomes (data/lp/positions.jsonl from lp/harvest.ts).
 *
 *   fees   FEE_K for the paper bot: realised fees per SOL per hour of real SOL-sided positions, divided by the
 *          pool's headline fee/TVL per hour. Only positions closed in the last 24h are used, so the pool's current
 *          24h fee/TVL describes the same period (there is no TVL history to do better).
 *   setup  what the pool looked like when each real position opened (Meteora 1h candles only, so it's the same
 *          information the live picker has): 6h range (chop), 24h change (trend), 1h/24h volume ratio (flow),
 *          volume level. Written to data/lp/setups.csv for the picker backtest (lab/lpround.py).
 */
const DIR = path.join(process.cwd(), "data", "lp");
const OUT = path.join(DIR, "setups.csv");
const MIN_DEP = 0.2;

interface Row { owner: string; pool: string; mint: string; symbol: string; bin_step: number; base_fee: number; position: string; opened: number; closed: number; hold_h: number; bins: number; dep_sol: number; dep_token_share: number | null; fees_sol: number; pnl_sol: number; pnl_pct: number }

function rows(): Row[] {
  const seen = new Set<string>();
  const out: Row[] = [];
  for (const l of readFileSync(path.join(DIR, "positions.jsonl"), "utf8").split("\n")) {
    if (!l) continue;
    const r = JSON.parse(l) as Row;
    if (seen.has(r.position) || r.pnl_pct === null || !r.closed || r.dep_sol < MIN_DEP || r.dep_token_share !== 0) continue;
    seen.add(r.position);
    out.push(r);
  }
  return out;
}

async function feeK(rs: Row[]) {
  const now = Math.max(...rs.map((r) => r.closed));
  const recent = rs.filter((r) => r.closed > now - 86400 && r.hold_h >= 1);
  const pools = [...new Set(recent.map((r) => r.pool))];
  const rate = new Map<string, number>();
  for (const p of pools) {
    const x = await pool(p).catch(() => null);
    // fee_tvl_ratio is in PERCENT (SOL-USDC: 0.32 while fees÷TVL = 0.0032).
    if (x && x.tvl > 1000) rate.set(p, x.fee_tvl_ratio["24h"] / 100 / 24);
  }
  const ks = recent
    .filter((r) => rate.get(r.pool))
    .map((r) => r.fees_sol / r.dep_sol / r.hold_h / rate.get(r.pool)!)
    .filter((k) => Number.isFinite(k))
    .sort((a, b) => a - b);
  const q = (f: number) => ks[Math.floor(ks.length * f)];
  console.log(`FEE_K from ${ks.length} real positions closed in the last 24h (${rate.size} pools): median ${q(0.5)?.toFixed(4)} · p25 ${q(0.25)?.toFixed(4)} · p75 ${q(0.75)?.toFixed(4)}`);
  return q(0.5);
}

async function setups(rs: Row[]) {
  // One setup per pool-hour (bots open dozens of positions per hour; their features are identical).
  const byKey = new Map<string, Row[]>();
  for (const r of rs) {
    if (r.hold_h < 0.25) continue;
    const k = `${r.pool}:${Math.floor(r.opened / 3600)}`;
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }
  const done = new Set(existsSync(OUT) ? readFileSync(OUT, "utf8").split("\n").slice(1).map((l) => l.split(",")[0]) : []);
  if (!existsSync(OUT)) writeFileSync(OUT, "key,pool,opened,n,wallets,hold_h,bins,bin_step,base_fee,pnl_pct,fee_pct,range_6h,change_24h,change_1h,vol_1h,vol_24h,vol_ratio,upper_wick_6h\n");
  let i = 0;
  // 8 in flight: each setup is one slow API round trip; pacing in meteora.ts still spaces the starts.
  const todo = [...byKey].filter(([k]) => !done.has(k));
  const work = async ([k, g]: [string, Row[]]) => {
    const t = Math.floor(g[0].opened / 3600) * 3600;
    const cs = (await ohlcv(g[0].pool, "1h", t - 25 * 3600, t).catch(() => [])).filter((c) => c.timestamp < t && c.close > 0);
    if (cs.length < 8) return;
    const last6 = cs.slice(-6);
    const closes6 = last6.map((c) => c.close);
    const vol24 = cs.slice(-24).reduce((s, c) => s + c.volume, 0);
    const vol1 = cs.at(-1)!.volume;
    const dep = g.reduce((s, r) => s + r.dep_sol, 0);
    const pnl = g.reduce((s, r) => s + r.pnl_sol, 0);
    const fees = g.reduce((s, r) => s + r.fees_sol, 0);
    const line = [
      k, g[0].pool, t, g.length, new Set(g.map((r) => r.owner)).size,
      (g.reduce((s, r) => s + r.hold_h, 0) / g.length).toFixed(2), Math.round(g.reduce((s, r) => s + r.bins, 0) / g.length), g[0].bin_step, g[0].base_fee,
      ((pnl / dep) * 100).toFixed(3), ((fees / dep) * 100).toFixed(3),
      (Math.max(...closes6) / Math.min(...closes6)).toFixed(3), (cs.at(-1)!.close / cs[0].close).toFixed(3), (cs.at(-1)!.close / cs.at(-2)!.close).toFixed(3),
      Math.round(vol1), Math.round(vol24), vol24 > 0 ? ((vol1 * 24) / vol24).toFixed(3) : "",
      (Math.max(...last6.map((c) => c.high)) / Math.max(...closes6)).toFixed(3),
    ].join(",");
    appendFileSync(OUT, line + "\n");
    if (++i % 500 === 0) console.log(`  ${i}/${todo.length} setups`);
  };
  for (let b = 0; b < todo.length; b += 8) await Promise.all(todo.slice(b, b + 8).map(work));
  console.log(`setups: ${byKey.size} pool-hours from ${rs.length} SOL-sided positions ≥${MIN_DEP} SOL`);
}

async function main() {
  const rs = rows();
  if (process.argv.includes("fees")) return void (await feeK(rs));
  await feeK(rs);
  await setups(rs);
}

if (process.argv[1]?.endsWith("calibrate.ts")) main();
