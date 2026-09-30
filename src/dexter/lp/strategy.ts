import { gmgnSnapshot } from "../feeds/gmgn";
import { get as blGet, screen as blScreen } from "./blacklist";
import { ohlcv, pools, WSOL, type Pool } from "./meteora";
import { blacklistedSellers, topHolders } from "./postmortem";
import { rpc } from "../rpc";

/**
 * THE STRATEGY, shared by paper (lp/paper.ts) and live (lp/live/runner.ts) so both run the same brain:
 * which pools to LP (features → score → blacklist screen → rug veto), when Jev wants out, and the hard safety exits
 * that never wait for Jev. Position valuation differs (paper models bins, live reads the chain), so it stays out.
 */
export const BINS = 69; // Meteora's default Spot width
export const MAX_HOLD_H = 24;
// Calibrated 28 Sep 2026 on 1,662 real SOL-sided positions (lp/calibrate.ts): they earn ~0.30x the pool's
// headline fee/TVL (p25 0.07, p75 0.84) because of time out of range and liquidity spread across bins.
export const FEE_K = Number(process.env.FEE_K ?? 0.3);
// Measured 28 Sep 2026 (live 0.05 SOL test + account cleanup): a full open/close round trip costs ~0.00015 SOL
// once rent is reclaimed. Paper charges that fixed cost plus a 0.3% allowance for swapping leftover tokens.
export const COST_FIXED_SOL = 0.0002;
export const COST_SOL = 0.003; // per SOL of size
// The swap allowance applies only to what is still held as token at close (exit-lab: a flat 0.3% alone exceeded
// the median real LP return, and positions that end all-SOL swap nothing).
export const costOf = (size: number, tokenShare = 1) => COST_FIXED_SOL + COST_SOL * size * Math.min(1, Math.max(0, tokenShare));
// Soft exits (Jev, fee fade, out-of-range above) wait this long: short holds earn less than a round trip costs
// (real LPs: +0.1-0.3% under 6h vs +0.5-0.7% for 6-24h). Hard safety exits never wait.
export const MIN_HOLD_H = 6;
// Pedro's universe for LPing: established coins, real flow. SOL must be token Y (the executor's tested side).
export const FILTER = `tvl>=10000 && volume_24h>=200000 && is_blacklisted=false && token_y=${WSOL}`;
export const MIN_MCAP = 300_000;
export const MAX_MCAP = 20_000_000;
export const BAD_LOSS = -0.15; // a closed position losing ≥15% of its size gets a post-mortem

export const feeRate30m = (x: Pool) => (x.tvl > 0 ? x.fees["30m"] / x.tvl : 0); // fees per $ of TVL per 30 min

/** Candidate features: live pool stats + 24h of 1h candles from Meteora. */
export async function features(x: Pool) {
  const now = Math.floor(Date.now() / 1000);
  const cs = await ohlcv(x.address, "1h", now - 25 * 3600).catch(() => []);
  const closes = cs.map((c) => c.close).filter((c) => c > 0);
  const last6 = closes.slice(-6);
  return {
    mcap: x.token_x.market_cap ?? null,
    tvl: Math.round(x.tvl),
    fee_rate_30m: +feeRate30m(x).toFixed(5),
    fee_tvl_24h_pct: +x.fee_tvl_ratio["24h"].toFixed(3), // API field is in percent
    vol_decay: x.volume["24h"] > 0 ? +((x.volume["1h"] * 24) / x.volume["24h"]).toFixed(2) : null,
    range_6h: last6.length >= 4 ? +(Math.max(...last6) / Math.min(...last6)).toFixed(2) : null,
    change_24h: closes.length >= 12 ? +(closes.at(-1)! / closes[0]).toFixed(2) : null,
    change_1h: closes.length >= 2 ? +(closes.at(-1)! / closes.at(-2)!).toFixed(2) : null,
    bin_step: x.pool_config.bin_step,
    base_fee: x.pool_config.base_fee_pct,
    launchpad: x.launchpad || null,
    smart_lps: 0 as number, // filled by pickPool when the smart-LP map is given
  };
}
export type Features = Awaited<ReturnType<typeof features>>;

/** v0 picker, straight from the strategists: fee yield, sideways chop, flow not dying, no falling knife. */
export function score(f: Features) {
  let s = f.fee_rate_30m;
  if (f.range_6h !== null && f.range_6h <= 1.5) s *= 1.5; // chop = LP heaven
  if (f.change_24h !== null && f.change_24h < 0.7) s *= 0.3; // one-way dump
  if (f.vol_decay !== null && f.vol_decay < 0.5) s *= 0.5; // flow fading
  return s;
}

/** v0 rug veto from GMGN's holder stats (thresholds are starting guesses; the lab replaces them). */
/**
 * TOKEN-2022 TRAPS (28 Sep: SNDK "Sand Kitten" charged 3% on every transfer; a two-sided open paid it on the swap,
 * the deposit, the withdrawal and the swap back: −0.096 SOL). Any mint with a transfer fee, a transfer hook, a
 * permanent delegate (someone can move holders' tokens), or that is non-transferable, is never LP'd, either shape.
 */
const TRAP_EXTENSIONS = new Set(["transferFeeConfig", "transferHook", "permanentDelegate", "nonTransferable", "confidentialTransferMint", "pausableConfig"]);
const trapCache = new Map<string, string[]>();
type MintAccount = { value: { owner: string; data: { parsed?: { info?: { mintAuthority?: string | null; freezeAuthority?: string | null; extensions?: { extension: string; state?: { newerTransferFee?: { transferFeeBasisPoints?: number }; uri?: string } }[] } } } } | null };
/**
 * null = UNVERIFIED (both RPCs failed): callers must treat it as unsafe, never as "no traps". Until 29 Sep a failed
 * read returned [] and was cached, so an RPC outage (Helius out of credits) marked every token safe for good.
 */
export async function tokenTraps(mint: string): Promise<string[] | null> {
  if (trapCache.has(mint)) return trapCache.get(mint)!;
  const params = [mint, { encoding: "jsonParsed" }];
  let r = await rpc.call<MintAccount>("getAccountInfo", params).catch(() => null);
  if (!r)
    r = await fetch(process.env.SOLANA_FALLBACK_RPC_URL || "https://api.mainnet-beta.solana.com", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params }), signal: AbortSignal.timeout(10_000) })
      .then(async (x) => (x.ok ? ((await x.json()) as { result?: MintAccount }).result ?? null : null))
      .catch(() => null);
  if (!r?.value?.data?.parsed?.info) return null; // unverified: not cached, the next call tries again
  const info = r.value.data.parsed.info;
  const exts = info?.extensions ?? [];
  const traps = exts
    .filter((e) => TRAP_EXTENSIONS.has(e.extension)) // even a 0% fee config can be raised by its authority
    .map((e) => (e.extension === "transferFeeConfig" ? `transferFee_${e.state?.newerTransferFee?.transferFeeBasisPoints ?? "?"}bps` : e.extension));
  // Mint / freeze authority still live (29 Sep, from memecoin-claude's mandatory checks): someone can print supply or
  // freeze holders' accounts. Both are revoked on a normal pump.fun / graduated memecoin.
  if (info?.mintAuthority) traps.push("mintAuthority");
  if (info?.freezeAuthority) traps.push("freezeAuthority");
  trapCache.set(mint, traps);
  return traps;
}

/**
 * Fresh (uncached) Token-2022 transfer fee of a mint: the fee now and the scheduled one (a raise takes effect 2 epochs
 * after it's set). Dexter re-reads it hourly on fee coins it holds and sells if a raise is scheduled.
 */
export async function transferFeeSchedule(mint: string): Promise<{ bps: number; nextBps: number; nextEpoch: number } | null> {
  const params = [mint, { encoding: "jsonParsed" }];
  const r = await fetch(process.env.SOLANA_FALLBACK_RPC_URL || "https://api.mainnet-beta.solana.com", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params }), signal: AbortSignal.timeout(10_000) })
    .then(async (x) => (x.ok ? ((await x.json()) as { result?: { value: { data: { parsed?: { info?: { extensions?: { extension: string; state?: Record<string, { epoch?: number; transferFeeBasisPoints?: number }> }[] } } } } | null } }).result ?? null : null))
    .catch(() => null);
  const ext = r?.value?.data?.parsed?.info?.extensions?.find((e) => e.extension === "transferFeeConfig");
  if (!r?.value) return null;
  if (!ext) return { bps: 0, nextBps: 0, nextEpoch: 0 };
  return { bps: ext.state?.olderTransferFee?.transferFeeBasisPoints ?? 0, nextBps: ext.state?.newerTransferFee?.transferFeeBasisPoints ?? 0, nextEpoch: ext.state?.newerTransferFee?.epoch ?? 0 };
}

export async function rugVeto(mint: string): Promise<{ veto: boolean; stats: Record<string, unknown> }> {
  const traps = await tokenTraps(mint);
  if (traps === null) return { veto: true, stats: { token_unverified: true } };
  if (traps.length) return { veto: true, stats: { token2022_traps: traps } };
  const g = await gmgnSnapshot(mint).catch(() => null);
  if (!g) return { veto: false, stats: { gmgn: "unavailable" } };
  // GMGN's bundler % is high on nearly every busy coin (GP: 46% with 23k holders), so it isn't a veto.
  const bad = (g.gmgn_top10_rate as number) > 0.35 || (g.gmgn_dev_team_hold_rate as number) > 0.1;
  return { veto: bad, stats: g };
}

export interface Candidate { x: Pool; f: Features; s: number; holders?: string[] }

/**
 * One pick: eligible pools (Pedro's mcap band, nothing already held by pool or mint), top 30 by fee/TVL scored,
 * then down the ranking through the blacklist screen and the rug veto. `scored` is returned too (paper's control).
 */
/**
 * `smart` (optional): pool → number of top LPs positioned there now (lp/smartlp.ts). With `minSmart`, only pools
 * where at least that many sit are eligible, and each one present raises the score by 50%.
 */
export async function pickPool(held: Set<string>, log: (e: Record<string, unknown>) => void, opts: { smart?: Map<string, number>; minSmart?: number; minBaseFee?: number } = {}): Promise<{ scored: Candidate[]; pick: Candidate | null; veto: Record<string, unknown> }> {
  const r = await pools({ sortBy: "fee_tvl_ratio_1h:desc", filterBy: FILTER, pageSize: 100 }).catch(() => null);
  if (!r) return { scored: [], pick: null, veto: {} };
  const smartOf = (a: string) => opts.smart?.get(a) ?? 0;
  const eligible = r.data.filter((x) => !held.has(x.address) && !held.has(x.token_x.address) && (x.token_x.market_cap ?? 0) >= MIN_MCAP && (x.token_x.market_cap ?? 0) <= MAX_MCAP && smartOf(x.address) >= (opts.minSmart ?? 0) && x.pool_config.base_fee_pct >= (opts.minBaseFee ?? 0));
  if (!eligible.length) return { scored: [], pick: null, veto: {} };
  const scored: Candidate[] = [];
  for (const x of eligible.slice(0, 30)) {
    const f = await features(x);
    scored.push({ x, f: { ...f, smart_lps: smartOf(x.address) }, s: score(f) * (1 + 0.5 * smartOf(x.address)) });
  }
  scored.sort((a, b) => b.s - a.s);
  const seen = new Set<string>();
  for (const c of scored.slice(0, 8)) {
    if (seen.has(c.x.token_x.address)) continue;
    seen.add(c.x.token_x.address);
    const holders = await topHolders(c.x.token_x.address).catch(() => []);
    const bl = blScreen(null, holders);
    if (bl.veto) {
      log({ ev: "veto_blacklist", name: c.x.name, hits: bl.hits.map((h) => ({ a: h.address, level: h.level, roles: h.roles })) });
      continue;
    }
    c.holders = holders;
    const v = await rugVeto(c.x.token_x.address);
    if (!v.veto) return { scored, pick: c, veto: v.stats };
    log({ ev: "veto", name: c.x.name, stats: v.stats });
  }
  return { scored, pick: null, veto: {} };
}

/**
 * Up to `n` vetted candidates (same filter, score, blacklist screen and rug veto as pickPool), best score first.
 * The conviction picker hands these to Jev instead of taking the top score blindly.
 */
export async function vettedCandidates(held: Set<string>, log: (e: Record<string, unknown>) => void, opts: { minBaseFee?: number; n?: number; minAgeH?: number } = {}): Promise<Candidate[]> {
  const r = await pools({ sortBy: "fee_tvl_ratio_1h:desc", filterBy: FILTER, pageSize: 100 }).catch(() => null);
  if (!r) return [];
  // minAgeH: the POOL's age (Meteora created_at, ms), free. A pool is never older than its coin, so every pool that
  // passes has a coin at least that old; old coins in newly made pools are missed (the dossier logs the real age).
  const nowMs = Date.now();
  const eligible = r.data.filter((x) => !held.has(x.address) && !held.has(x.token_x.address) && (x.token_x.market_cap ?? 0) >= MIN_MCAP && (x.token_x.market_cap ?? 0) <= MAX_MCAP && x.pool_config.base_fee_pct >= (opts.minBaseFee ?? 0) && (!opts.minAgeH || (nowMs - x.created_at) / 3.6e6 >= opts.minAgeH));
  const scored: Candidate[] = [];
  for (const x of eligible.slice(0, 30)) {
    const f = await features(x);
    scored.push({ x, f, s: score(f) });
  }
  scored.sort((a, b) => b.s - a.s);
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const c of scored) {
    if (out.length >= (opts.n ?? 6)) break;
    if (seen.has(c.x.token_x.address)) continue;
    seen.add(c.x.token_x.address);
    const holders = await topHolders(c.x.token_x.address).catch(() => []);
    const bl = blScreen(null, holders);
    if (bl.veto) {
      log({ ev: "veto_blacklist", name: c.x.name, hits: bl.hits.map((h) => ({ a: h.address, level: h.level, roles: h.roles })) });
      continue;
    }
    c.holders = holders;
    const v = await rugVeto(c.x.token_x.address);
    if (v.veto) {
      log({ ev: "veto", name: c.x.name, stats: v.stats });
      continue;
    }
    out.push(c);
  }
  return out;
}

/** Jev's exit call: "close now?" as a calibrated probability; closes at ≥ 0.6. No key or no answer = hold. */
export async function jevClose(position: Record<string, unknown>): Promise<{ close: boolean; p: number | null }> {
  if (!process.env.JEV_API_KEY) return { close: false, p: null };
  const r = await fetch("https://openrouter.ai/api/alpha/decisions", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.JEV_API_KEY}`, "content-type": "application/json", "x-title": "Dexter LP exits" },
    body: JSON.stringify({
      model: "typesafe/jev-1.13",
      state: {
        strategy: "SOL-sided Spot liquidity on a Meteora DLMM meme pool: earns fees while price is inside the range, holds the token if price falls through the range (impermanent loss). Closing banks current value + fees.",
        position,
      },
      questions: { close: { type: "noul", instructions: "Should this LP position be closed now to maximise expected final PnL (fees earned minus impermanent loss), considering fee flow, drawdown, trend and time held?" } },
    }),
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!r?.ok) return { close: false, p: null };
  const j = (await r.json()) as { answers: { close?: { noul?: number } } };
  const pr = j.answers.close?.noul ?? null;
  return { close: pr !== null && pr >= 0.6, p: pr };
}

/** The last 2h of 1h candles: a −40% hour is a crash; also the 1h change Jev sees. */
// Hard gates, loosened (Pedro, 28 Sep: "memecoins swing hard"): per-position stop and 1h crash exit are env-set.
const POSITION_STOP = Number(process.env.LP_POSITION_STOP ?? 0.35); // close when value+fees < (1 − this) × size
const CRASH_1H = Number(process.env.LP_CRASH_1H ?? 0.4); // close when the last hour fell more than this

export async function crashCheck(poolAddr: string) {
  const h1 = await ohlcv(poolAddr, "1h", Math.floor(Date.now() / 1000) - 2 * 3600).catch(() => []);
  return {
    crash: h1.length >= 2 && h1.at(-1)!.close / h1.at(-2)!.open < 1 - CRASH_1H,
    change_1h: h1.length >= 2 ? +(h1.at(-1)!.close / h1.at(-2)!.close).toFixed(3) : null,
  };
}

/**
 * Hard safety exits, in priority order; they never wait for Jev. `checkBlacklist` gates the (costlier) scan for
 * ban-level wallets selling in the pool over the last 30 minutes.
 */
export async function hardExit(i: { price: number; rangeLow: number; valuePlusFees: number; size: number; riskStop: boolean; crash: boolean; checkBlacklist: boolean; pool: string; mint: string; hours: number; maxHoldH?: number }): Promise<string | null> {
  if (i.price < i.rangeLow) return "below_range";
  if (i.valuePlusFees < i.size * (1 - POSITION_STOP)) return `stop_-${Math.round(POSITION_STOP * 100)}%`;
  if (i.riskStop) return "treasury_risk_stop";
  if (i.crash) return "crash_1h";
  if (i.checkBlacklist && (await blacklistedSellers(i.pool, i.mint, Math.floor(Date.now() / 1000) - 1800, (w) => blGet(w)?.level === "ban").catch(() => [])).length) return "blacklist_seller";
  if (i.hours >= (i.maxHoldH ?? MAX_HOLD_H)) return "time_limit";
  return null;
}
