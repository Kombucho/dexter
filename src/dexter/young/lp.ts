/**
 * DEXTER · YOUNG · LP (Pedro, 30 Oct: "Instead of aping in we open a ... position on meteora? We check the coins, check
 * if there are pools and collect fees like over and over" ... "Ideally, coins will go down and then up again, we close
 * positions when the roundtrip complete (so keep the -55% SL but for the LP so it would absorb much more?) and ... $50
 * with 4 positions open").
 *
 *   pool     the coin's busiest-paying Meteora DLMM pool with SOL as the quote (token Y): TVL >= MIN_TVL, base fee >=
 *            MIN_BASE_FEE_PCT, last hour's fees >= MIN_FEE_TVL_1H % of TVL. No pool like that = no position.
 *   open     $LP_USD of SOL, SOL-only BidAsk below the price (more SOL the deeper it goes: a dip buys the coin cheap
 *            and the rebound sells it back), bins down to RANGE_DOWN under the price (capped at MAX_BINS)
 *   close    round trip: the dip filled at least FILLED of the position with the coin and price came back up until the
 *            position is ROUND_TRIP_SOL SOL again (fees on both legs);
 *            idle:  never filled and price ran above the range for IDLE_MIN minutes (all SOL, earning nothing; the
 *                   scan may open a fresh one at the new price: "over and over");
 *            stop:  value (coin + SOL + fees) at or under (1 - SL) of the SOL deposited (rent aside), the coin sold back
 * Every send goes through lp/live (guard, program allowlist, LIVE=1 + data/lp/LIVE_ARMED). Chain operations run one at
 * a time (balance deltas measure what each one cost), and P&L is the wallet's SOL before the open against after
 * the close and the sale, rent refunds included.
 */
import { createRequire } from "node:module";
import { closePosition, getPositions, planPosition, simulate, type Built } from "../lp/live/executor";
import { send } from "../lp/live/send";
import { loadKeypair, botPubkey } from "../lp/live/wallet";
import { liveSell, solBalance, tokenRaw } from "../degen/live";
const require = createRequire(import.meta.url);
const { PublicKey } = require("@solana/web3.js") as typeof import("@solana/web3.js");

export const LP = {
  usd: Number(process.env.YOUNG_LP_USD ?? 50),
  maxOpen: Number(process.env.YOUNG_LP_MAX_OPEN ?? 4),
  sl: 0.55,
  rangeDown: 0.6, // the range reaches 60% under the price: it keeps absorbing down to where the -55% stop sits
  maxBins: 140,
  filled: 0.2,
  roundTripSol: 0.97,
  gapBins: 2, // the range starts 2 bins under the price (see executor planPosition)
  idleMin: 30,
  minTvl: 20_000,
  minBaseFeePct: 1,
  minFeeTvl1h: 0.1,
};
const API = "https://dlmm.datapi.meteora.ag";
const WSOL = "So11111111111111111111111111111111111111112";

export type LpPos = {
  mint: string; symbol: string; pool: string; position: string; opened: number; decimals: number;
  solIn: number; sizeSol: number; usdIn: number; bins: number; minBin: number; maxBin: number; baseFee: number; binStep: number;
  filled: number; aboveSince?: number; last?: { value: number; tokenShare: number; feesSol: number; at: number };
  closed?: number; reason?: string; solOut?: number; pnl_sol?: number; why?: Record<string, unknown>;
};

type Pool = { address: string; name: string; tvl: number; token_x: { address: string; decimals: number }; token_y: { address: string }; fee_tvl_ratio: Record<string, number>; pool_config: { base_fee_pct: number; bin_step: number }; volume: Record<string, number>; is_blacklisted?: boolean };

/** The pool a position would go into, or why none qualifies. */
export async function bestPool(mint: string): Promise<{ pool: Pool | null; why: string }> {
  const r = await fetch(`${API}/pools?filter_by=token_x%3D${mint}&page_size=20`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!r?.ok) return { pool: null, why: "meteora api down" };
  const all = (((await r.json()) as { data?: Pool[] }).data ?? []).filter((p) => p.token_x.address === mint && p.token_y.address === WSOL && !p.is_blacklisted);
  if (!all.length) return { pool: null, why: "no SOL DLMM pool" };
  const ok = all.filter((p) => p.tvl >= LP.minTvl && p.pool_config.base_fee_pct >= LP.minBaseFeePct && (p.fee_tvl_ratio["1h"] ?? 0) >= LP.minFeeTvl1h);
  if (!ok.length) {
    const b = all.sort((a, b) => b.tvl - a.tvl)[0];
    return { pool: null, why: `best pool tvl $${Math.round(b.tvl / 1e3)}k, fee ${b.pool_config.base_fee_pct}%, 1h fees ${(b.fee_tvl_ratio["1h"] ?? 0).toFixed(2)}% of tvl` };
  }
  return { pool: ok.sort((a, b) => (b.fee_tvl_ratio["1h"] ?? 0) - (a.fee_tvl_ratio["1h"] ?? 0))[0], why: "ok" };
}

/**
 * THE FLIPPED FUNNEL (Pedro, 30 Oct: "flipped funnel it is"): young trending coins almost never have a usable DLMM pool
 * (checked 30 Oct: SENSE, OREN, PARANOID, STANK, WALT, SI: none), so LP mode starts from Meteora's own pools, ranked
 * by the last hour's fees, and checks the coin after. One pool per coin (its best score).
 *
 * SCORE (Pedro: "borrow Fabriq's idea of a ranking score ... Don't forget to add this"): fees an hour (% of tvl) x
 * volume trend (last hour against the 24h hourly average, held to 0.5-2: a pool waking up beats one fading) x age
 * (a pool younger than SCORE_FULL_AGE_H counts in proportion: hours-old pools have no fee record yet).
 */
type PoolRow = Pool & { created_at: number };
const SCORE_FULL_AGE_H = 6;
export function poolScore(p: PoolRow) {
  const fee = p.fee_tvl_ratio["1h"] ?? 0;
  const trend = Math.min(2, Math.max(0.5, (p.volume["1h"] ?? 0) / Math.max((p.volume["24h"] ?? 0) / 24, 1)));
  const ageH = (Date.now() - p.created_at) / 3600_000;
  return { score: +(fee * trend * Math.min(1, ageH / SCORE_FULL_AGE_H)).toFixed(4), fee_1h: +fee.toFixed(3), trend: +trend.toFixed(2), pool_age_h: Math.round(ageH) };
}
export async function poolCandidates(): Promise<(PoolRow & { rank: ReturnType<typeof poolScore> })[]> {
  const r = await fetch(`${API}/pools?sort_by=fee_tvl_ratio_1h:desc&filter_by=tvl%3E%3D${LP.minTvl}&page_size=100`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!r?.ok) return [];
  const best = new Map<string, PoolRow & { rank: ReturnType<typeof poolScore> }>();
  for (const p of ((await r.json()) as { data?: PoolRow[] }).data ?? []) {
    if (p.token_y.address !== WSOL || p.is_blacklisted || p.pool_config.base_fee_pct < LP.minBaseFeePct || (p.fee_tvl_ratio["1h"] ?? 0) < LP.minFeeTvl1h) continue;
    const q = { ...p, rank: poolScore(p) };
    const had = best.get(p.token_x.address);
    if (!had || q.rank.score > had.rank.score) best.set(p.token_x.address, q);
  }
  return [...best.values()].sort((a, b) => b.rank.score - a.rank.score);
}

/** Bins from the price down to RANGE_DOWN under it: (1 + step)^-n = 1 - RANGE_DOWN. */
export const binsFor = (binStep: number) => Math.min(LP.maxBins, Math.max(10, Math.ceil(Math.log(1 - LP.rangeDown) / -Math.log(1 + binStep / 1e4))));

// one chain operation at a time: balance deltas must belong to the operation that measured them
let chain: Promise<unknown> = Promise.resolve();
const serial = <T>(f: () => Promise<T>): Promise<T> => { const p = chain.then(f, f); chain = p.catch(() => null); return p; };

const kp = () => { const k = loadKeypair(); if (!k) throw new Error("no bot keypair"); return k; };
const settle = () => new Promise((r) => setTimeout(r, 2_500));

/** Open $usd of SOL as a SOL-only BidAsk below the price. Rolls a half-built position back. */
export function openLp(mint: string, symbol: string, pool: Pool, solUsd: number, equitySol: number, openCount: number, dry = false): Promise<LpPos> {
  return serial(async () => {
    const sizeSol = +(LP.usd / solUsd).toFixed(4);
    const bins = binsFor(pool.pool_config.bin_step);
    const pub = dry ? botPubkey() : kp().publicKey;
    const plan = await planPosition(pool.address, sizeSol, pub, { equitySol, openCount }, { strategy: "bidask", tokenShare: 0, bins, gapBins: LP.gapBins });
    const { create, addLiquidity, detail } = await plan.finish(0n);
    if (dry) {
      const s = await simulate(create);
      return { mint, symbol, pool: pool.address, position: String(detail.position), opened: Date.now() / 1000, decimals: pool.token_x.decimals, solIn: sizeSol, sizeSol, usdIn: LP.usd, bins, minBin: Number(detail.minBinId), maxBin: Number(detail.maxBinId), baseFee: pool.pool_config.base_fee_pct, binStep: pool.pool_config.bin_step, filled: 0, why: { dry: true, simulation: s.simulation } };
    }
    const sol0 = await solBalance();
    await send(create, kp(), null, [mint]);
    try {
      for (const b of await addLiquidity()) await send(b, kp(), null, [mint]);
    } catch (e) {
      await settle();
      for (const b of await closePosition(pool.address, String(detail.position), kp().publicKey).catch(() => [] as Built[])) await send(b, kp(), null, [mint]).catch(() => null);
      const logs = (e as { logs?: string[]; transactionLogs?: string[] }).logs ?? (e as { transactionLogs?: string[] }).transactionLogs ?? [];
      throw new Error(`add liquidity failed, position rolled back: ${(e as Error).message.slice(0, 160)} | logs: ${logs.slice(-6).join(" / ").slice(0, 600)}`);
    }
    await settle();
    const solIn = sol0 - (await solBalance()); // size + rent + fees: the rent comes back on close
    return { mint, symbol, pool: pool.address, position: String(detail.position), opened: Date.now() / 1000, decimals: pool.token_x.decimals, solIn, sizeSol, usdIn: LP.usd, bins, minBin: Number(detail.minBinId), maxBin: Number(detail.maxBinId), baseFee: pool.pool_config.base_fee_pct, binStep: pool.pool_config.bin_step, filled: 0 };
  });
}

/** Close the position, sell whatever coin came back, return the SOL the wallet gained. */
export function closeLp(p: LpPos): Promise<number> {
  return serial(async () => {
    const sol0 = await solBalance();
    for (const b of await closePosition(p.pool, p.position, kp().publicKey)) await send(b, kp(), null, [p.mint]);
    await settle();
    const left = await tokenRaw(p.mint);
    if (left > 0n) await liveSell(p.mint, left).catch(() => null); // a coin with no route stays in the wallet; the SOL is what counts
    await settle();
    return (await solBalance()) - sol0;
  });
}

/** What every open position holds now, in SOL: coin at its price, SOL, unclaimed fees. Keyed by position address. */
export async function lpMarks(open: LpPos[], usd: Map<string, number>) {
  const out = new Map<string, { value: number; tokenShare: number; feesSol: number; above: boolean }>();
  if (!open.length) return out;
  const sol = usd.get(WSOL);
  if (!sol) return out;
  const chainPos = await getPositions(kp().publicKey);
  for (const p of open) {
    const c = chainPos.find((x) => x.position === p.position);
    const px = usd.get(p.mint);
    if (!c || !px) continue;
    const toSol = (raw: number) => ((raw / 10 ** p.decimals) * px) / sol;
    const tokenSol = toSol(Number(c.totalX)), solHeld = Number(c.totalY) / 1e9;
    const feesSol = toSol(Number(c.feeX)) + Number(c.feeY) / 1e9;
    const value = tokenSol + solHeld + feesSol;
    out.set(p.position, { value, tokenShare: value > 0 ? tokenSol / value : 0, feesSol, above: Number(c.totalX) === 0 });
  }
  return out;
}

export const poolPubkey = (s: string) => new PublicKey(s);
