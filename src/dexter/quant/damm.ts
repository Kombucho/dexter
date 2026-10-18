import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { belowFloor, floorWhy } from "./floor";

/**
 * DAMM V2 1-HOUR IN-AND-OUT (Pedro, 14 Oct): "I'm looking for 1h max in and out strategies with DAMM v2 on Meteora".
 * A DAMM v2 pool is worth opening (or joining) on a coin when:
 *   1. volume is high against the liquidity already there (each dollar of ours earns a bigger share of the fees),
 *   2. no good DAMM v2 pool exists yet, or the existing ones have a low fee tier (Jupiter routes through a new one).
 *      Pedro, 14 Oct: never open a new pool when a DAMM v2 pool already exists: join the existing one, whatever its fee.
 *      A new pool is only opened on a coin with no live DAMM v2 SOL pool at all.
 *   3. the coin is established: past launch, not heavily bundled, clean dev, a steady trend rather than a pump,
 *   4. we'd be fine holding it: a full-range pool sells the winner on the way up and buys the loser on the way down.
 *
 * The 1h arithmetic. A full-range constant-product position marked in SOL is worth sqrt(r) of what went in, r = the
 * coin's price ratio over the hour (r = 0.7, a 30% drop: 0.837, -16%; r = 1.3: +14%), plus the fees it earned. So one
 * hour is worth it when fee yield f > 1 - sqrt(r), and the coin may fall to r = (1 - f)^2 before we lose SOL.
 * f for joining an existing pool = that pool's LP fees in the last hour / its TVL (protocol cut removed): our dollar
 * earns what the pool's average dollar earned. f for a NEW pool is an upper bound: all-venue 1h volume x our fee / all-
 * venue liquidity, i.e. Jupiter routing to us pro rata to depth, which a higher-fee pool will not get.
 *
 * Coins: the newest sweep file (data/quant/<time>.json: Jev's drop P, bundles, dev, 1h flow) plus the DAMM v2 pools with
 * the highest 1h fee/TVL right now (those carry no read, "unread").
 */
const DAMM = "https://damm-v2.datapi.meteora.ag";
const SOL = "So11111111111111111111111111111111111111112";
export const RULE = {
  minPoolTvl: 10_000, // a DAMM v2 pool under this is not "a good pool": it can't take Jupiter's flow
  livePoolTvl: 1_000, // a pool under this is abandoned: joining it is the same as opening one
  goodFeePct: 1, // base fee at or above this counts as a decent tier
  minTurnover1h: 0.5, // all-venue 1h volume / all-venue liquidity
  minF: 0.005, // 0.5% of capital in fees in the hour (IL at sigma 15%/h is ~0.3%)
  maxPump1h: 40, maxDump1h: -20, // "steady trend rather than a pump": the last hour's move, %
  maxBundledPct: 20, maxDropP: 0.25, minAgeH: 1,
};

type Pool = { address: string; name: string; token_x: { address: string; symbol: string; market_cap?: number }; token_y: { address: string; symbol: string }; tvl: number; pool_config: { base_fee_pct: number; collect_fee_mode: number; dynamic_fee_initialized: boolean; has_fee_scheduler: boolean; is_fee_scheduler_active: boolean; concentrated_liquidity: boolean }; volume: Record<string, number>; fees: Record<string, number>; protocol_fees: Record<string, number>; created_at: number; is_blacklisted: boolean; launchpad?: string };
const num = (x: unknown) => (Number.isFinite(Number(x)) ? Number(x) : 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function json<T>(url: string): Promise<T | null> {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (r?.ok) return (await r.json()) as T;
    await sleep(800 * (i + 1));
  }
  return null;
}
const lpF = (p: Pool) => (p.tvl > 0 ? (num(p.fees?.["1h"]) - num(p.protocol_fees?.["1h"])) / p.tvl : 0);
const coinOf = (p: Pool) => (p.token_y.address === SOL ? p.token_x : p.token_y);

async function dammPools(mint: string) {
  const r = await json<{ data: Pool[] }>(`${DAMM}/pools?query=${mint}&page_size=50`);
  return (r?.data ?? []).filter((p) => !p.is_blacklisted && [p.token_x.address, p.token_y.address].includes(mint) && [p.token_x.address, p.token_y.address].includes(SOL));
}
async function dexAll(mint: string) {
  const pairs = (await json<any[]>(`https://api.dexscreener.com/tokens/v1/solana/${mint}`)) ?? [];
  const sol = pairs.filter((p) => p.baseToken?.address === mint || p.quoteToken?.address === mint);
  const vol1h = sol.reduce((s, p) => s + num(p.volume?.h1), 0), liq = sol.reduce((s, p) => s + num(p.liquidity?.usd), 0);
  const top = [...sol].sort((a, b) => num(b.liquidity?.usd) - num(a.liquidity?.usd))[0];
  return { vol1h, liq, venues: sol.length, h1: num(top?.priceChange?.h1), m5: num(top?.priceChange?.m5), mcap: num(top?.marketCap), symbol: top?.baseToken?.symbol as string | undefined, created: num(top?.pairCreatedAt) };
}

function latestSweep(): any[] {
  const dir = "data/quant";
  const f = readdirSync(dir).filter((x) => /^\d{4}-\d\d-\d\dT\d{4}\.json$/.test(x)).sort().pop();
  return f ? JSON.parse(readFileSync(path.join(dir, f), "utf8")) : [];
}

export async function dammScan(topPools = 40) {
  const reads = new Map<string, any>();
  for (const r of latestSweep()) {
    const mint = r.dossier?.mint ?? r.mint;
    // a coin can have a screen row and a spot read: the spot read (Jev's drop P, the full dossier) wins
    if (mint && (!reads.has(mint) || r.kind === "spot")) reads.set(mint, r);
  }
  // the DAMM v2 pools paying the most per dollar in the last hour, with enough depth to matter
  const hot = await json<{ data: Pool[] }>(`${DAMM}/pools?page_size=${topPools}&sort_by=fee_tvl_ratio_1h:desc&filter_by=${encodeURIComponent(`tvl>=${RULE.minPoolTvl} && volume_1h>=20000 && is_blacklisted=false`)}`);
  // and the busiest DAMM v2 pools by 1h volume (a 0.01% launch pool trading 30x its TVL shows here, not above)
  const busy = await json<{ data: Pool[] }>(`${DAMM}/pools?page_size=${topPools}&sort_by=volume_1h:desc&filter_by=${encodeURIComponent(`tvl>=${RULE.minPoolTvl} && is_blacklisted=false`)}`);
  const mints = new Set<string>([...reads.keys()]);
  for (const p of [...(hot?.data ?? []), ...(busy?.data ?? [])]) if ([p.token_x.address, p.token_y.address].includes(SOL)) mints.add(coinOf(p).address);
  for (const stable of ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJFrF4H2FYD4KCoNkY11McCe8BenwNYB"]) mints.delete(stable);
  console.log(`damm: ${reads.size} coins from the last sweep + ${(hot?.data ?? []).length} hot + ${(busy?.data ?? []).length} busiest DAMM v2 pools → ${mints.size} coins`);

  const rows: any[] = [];
  for (const mint of mints) {
    const [pools, dex] = await Promise.all([dammPools(mint), dexAll(mint)]);
    await sleep(250); // DexScreener allows ~300/min
    const r = reads.get(mint), d = r?.dossier;
    const good = pools.filter((p) => p.tvl >= RULE.minPoolTvl && p.pool_config.base_fee_pct >= RULE.goodFeePct);
    // the pool we'd join: the live one paying the most per dollar in the last hour
    const best = [...pools].filter((p) => p.tvl >= RULE.livePoolTvl).sort((a, b) => lpF(b) - lpF(a))[0];
    const dammTvl = pools.reduce((s, p) => s + p.tvl, 0), dammVol1h = pools.reduce((s, p) => s + num(p.volume?.["1h"]), 0);
    // DexScreener misses some DAMM v2 launch pools (NUBI, TXGYM 14 Oct: no pairs): the DAMM v2 pools stand in then
    if (dex.liq <= 0 && dammTvl > 0) { dex.liq = dammTvl; dex.vol1h = dammVol1h; }
    const turnover = dex.liq > 0 ? dex.vol1h / dex.liq : 0;
    const fJoin = best ? lpF(best) : 0;
    const fNew = turnover * 0.02 * 0.8; // a new 2% pool, 20% protocol cut, pro-rata routing: an upper bound
    const gap = !best; // no live DAMM v2 pool: the only case where we open one
    const f = gap ? fNew : fJoin;
    // the coin, from the sweep read when there is one
    const age = num(d?.age_hours) || (dex.created ? (Date.now() - dex.created) / 3600_000 : 0);
    const bundled = num(d?.launch_forensics?.bundled_pct ?? r?.launch_forensics?.bundled_pct) || 100 * num(d?.holders_structure?.gmgn_bundler_pct ?? r?.gmgn?.bundler);
    const dropP = r?.p_drop_calibrated ?? r?.jev?.drop_1h?.noul ?? null;
    const devStatus = d?.dev?.status ?? (r?.gmgn?.dev_sold_out ? "sold_out" : undefined);
    const devHolds = num(d?.holders_structure?.gmgn_dev_team_hold_rate ?? r?.gmgn?.dev_team);
    const h1 = dex.h1 || num(d?.price_change?.h1 ?? r?.price_change?.h1);
    const why: string[] = [];
    if (belowFloor(dex.mcap || num(d?.mcap_usd))) why.push(floorWhy(dex.mcap || num(d?.mcap_usd)));
    if (turnover < RULE.minTurnover1h) why.push(`turnover ${turnover.toFixed(2)}/h`);
    if (f < RULE.minF) why.push(`fees ${(100 * f).toFixed(2)}%/h`);
    if (age < RULE.minAgeH) why.push(`${age.toFixed(1)}h old`);
    if (bundled > RULE.maxBundledPct) why.push(`bundled ${bundled.toFixed(0)}%`);
    if (devHolds > 0.05) why.push(`dev team holds ${(100 * devHolds).toFixed(0)}%`);
    if (h1 > RULE.maxPump1h) why.push(`pumping +${h1.toFixed(0)}%/1h`);
    if (h1 < RULE.maxDump1h) why.push(`dumping ${h1.toFixed(0)}%/1h`);
    if (dropP !== null && dropP > RULE.maxDropP) why.push(`Jev drop P ${dropP}`);
    if (!r) why.push("unread");
    rows.push({
      symbol: d?.symbol ?? r?.symbol ?? dex.symbol ?? (best ? coinOf(best).symbol : mint.slice(0, 6)), mint,
      mcap: dex.mcap || num(d?.mcap_usd), age_h: +age.toFixed(1), h1_pct: +h1.toFixed(1), m5_pct: dex.m5,
      all: { vol1h: Math.round(dex.vol1h), liq: Math.round(dex.liq), venues: dex.venues, turnover1h: +turnover.toFixed(2) },
      damm: { pools: pools.length, tvl: Math.round(dammTvl), vol1h: Math.round(dammVol1h), good: good.length, fees: pools.filter((p) => p.tvl >= 1000).map((p) => p.pool_config.base_fee_pct).sort((a, b) => b - a),
        best: best && { address: best.address, tvl: Math.round(best.tvl), fee_pct: best.pool_config.base_fee_pct, vol1h: Math.round(num(best.volume["1h"])), lp_f1h: +(100 * fJoin).toFixed(2), sol_fees_only: best.pool_config.collect_fee_mode === 1, dynamic: best.pool_config.dynamic_fee_initialized, scheduler_on: best.pool_config.is_fee_scheduler_active } },
      move: gap ? "open new 2% pool" : "join best pool", f_pct: +(100 * f).toFixed(2), breakeven_drop_pct: +(100 * (1 - (1 - f) ** 2)).toFixed(1),
      coin: { bundled_pct: +bundled.toFixed(0), dev: devStatus, dev_team_hold: +devHolds.toFixed(3), jev_drop_p: dropP },
      lp: why.length === 0, why,
    });
  }
  rows.sort((a, b) => Number(b.lp) - Number(a.lp) || b.f_pct - a.f_pct);
  const out = `data/quant/damm-${new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "T")}.json`;
  writeFileSync(out, JSON.stringify({ at: Date.now(), rule: RULE, rows }, null, 1));
  for (const x of rows.slice(0, 40)) {
    console.log(`${x.lp ? "LP yes" : "LP no "} ${String(x.symbol).padEnd(10)} ${x.mint.slice(0, 6)}… mcap $${Math.round(x.mcap / 1000)}k ${x.age_h}h 1h ${x.h1_pct}% · all-venue vol1h $${Math.round(x.all.vol1h / 1000)}k / liq $${Math.round(x.all.liq / 1000)}k (${x.all.turnover1h}/h) · DAMM v2 ${x.damm.pools} pools $${Math.round(x.damm.tvl / 1000)}k fees ${x.damm.fees.join("/") || "-"}% · ${x.move} f ${x.f_pct}%/h, survives −${x.breakeven_drop_pct}% · ${x.why.join(", ") || "clean"}`);
  }
  console.log(`saved ${out}`);
  return rows;
}

if (path.basename(process.argv[1] ?? "") === "damm.ts") dammScan(Number(process.argv[2]) || 40);
