import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { lpOwners, pools, portfolio, positionsPnl, WSOL, type Pool, type PositionPnl } from "./meteora";

/**
 * LP GROUND TRUTH: real closed DLMM positions with their outcome, from the wallets that LP meme pools.
 *
 *   seeds     the SEED_POOLS busiest SOL-quoted DLMM pools right now (meme side, not SOL/stables)
 *   owners    wallets holding positions in them (on-chain), ≤ OWNERS_PER_POOL per pool
 *   history   each owner's 30-day portfolio → every SOL-quoted pool they LP'd → every closed position there
 * Each row: owner, pool, open/close time, range (bins, prices), deposits by side (SOL-only = SOL-sided),
 * fees, withdrawals, PnL in SOL. Owners are harvested once (resumable via data/lp/owners_done.txt).
 *
 * Bias kept in view: owners are found through pools that are busy NOW, so the sample leans to active LPers;
 * their whole 30-day history is taken (losing pools included), which keeps the outcomes honest.
 */
const DIR = path.join(process.cwd(), "data", "lp");
const OUT = path.join(DIR, "positions.jsonl");
const DONE = path.join(DIR, "owners_done.txt");
const SEED_POOLS = Number(process.env.SEED_POOLS ?? 150);
const OWNERS_PER_POOL = Number(process.env.OWNERS_PER_POOL ?? 60);
const POOLS_PER_OWNER = Number(process.env.POOLS_PER_OWNER ?? 40);

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const side = (x: unknown, k: "tokenX" | "tokenY") => num((x as Record<string, { amountSol?: string }>)?.[k]?.amountSol) ?? 0;
const total = (x: unknown) => num((x as { total?: { sol?: string } })?.total?.sol) ?? 0;

function flatten(owner: string, poolAddr: string, meta: { tokenX: string; tokenXMint: string; binStep: string; baseFee: string }, p: PositionPnl) {
  const depX = side(p.allTimeDeposits, "tokenX");
  const depY = side(p.allTimeDeposits, "tokenY");
  return {
    owner,
    pool: poolAddr,
    mint: meta.tokenXMint,
    symbol: meta.tokenX,
    bin_step: Number(meta.binStep),
    base_fee: Number(meta.baseFee),
    position: p.positionAddress,
    opened: p.createdAt,
    closed: p.closedAt,
    hold_h: p.closedAt ? +((p.closedAt - p.createdAt) / 3600).toFixed(2) : null,
    bins: p.upperBinId - p.lowerBinId + 1,
    min_price: num(p.minPrice),
    max_price: num(p.maxPrice),
    dep_sol: +(depX + depY).toFixed(6),
    dep_token_share: depX + depY > 0 ? +(depX / (depX + depY)).toFixed(3) : null, // 0 = SOL-sided, 1 = token-sided
    fees_sol: total(p.allTimeFees),
    wd_sol: total(p.allTimeWithdrawals),
    pnl_sol: num(p.pnlSol),
    pnl_pct: num(p.pnlSolPctChange),
  };
}

async function main() {
  mkdirSync(DIR, { recursive: true });
  const done = new Set(existsSync(DONE) ? readFileSync(DONE, "utf8").split("\n").filter(Boolean) : []);
  // Seeds: busiest SOL-quoted pools, several sort orders so it isn't only today's top fee pools.
  const seeds = new Map<string, Pool>();
  for (const sortBy of ["volume_24h:desc", "fee_24h:desc", "fee_tvl_ratio_24h:desc"])
    for (let page = 1; seeds.size < SEED_POOLS && page <= 5; page++) {
      const r = await pools({ sortBy, filterBy: `tvl>=5000 && volume_24h>=100000 && is_blacklisted=false && token_y=${WSOL}`, pageSize: 100, page });
      for (const p of r.data) if (seeds.size < SEED_POOLS && !seeds.has(p.address)) seeds.set(p.address, p);
      if (r.data.length < 100) break;
    }
  console.log(`seeds: ${seeds.size} SOL-quoted DLMM pools`);
  let owners = 0;
  let rows = 0;
  for (const [addr, p] of seeds) {
    const os = [...(await lpOwners(addr).catch(() => new Map<string, number>()))].sort((a, b) => b[1] - a[1]).slice(0, OWNERS_PER_POOL).map(([o]) => o);
    for (const o of os) {
      if (done.has(o)) continue;
      done.add(o);
      try {
        const pf = (await portfolio(o, 30)).filter((x) => x.tokenYMint === WSOL).sort((a, b) => b.lastClosedAt - a.lastClosedAt).slice(0, POOLS_PER_OWNER);
        const lines: string[] = [];
        for (const pp of pf) {
          const ps = await positionsPnl(pp.poolAddress, o, "closed").catch(() => []);
          for (const x of ps) if (x.isClosed) lines.push(JSON.stringify(flatten(o, pp.poolAddress, pp, x)));
        }
        if (lines.length) appendFileSync(OUT, lines.join("\n") + "\n");
        rows += lines.length;
      } catch (e) {
        console.log(`  ${o.slice(0, 8)} failed: ${(e as Error).message.slice(0, 80)}`);
      }
      appendFileSync(DONE, o + "\n");
      if (++owners % 25 === 0) console.log(`  ${owners} owners · ${rows} closed positions · at pool ${p.name}`);
    }
  }
  console.log(`done: ${owners} owners, ${rows} closed positions`);
}

if (process.argv[1]?.endsWith("harvest.ts")) main();
