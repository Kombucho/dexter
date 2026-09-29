import { gmgnCohorts, gmgnSnapshot, tokenInfo, type Cohort } from "../feeds/gmgn";
import { rpc } from "../rpc";
import { get as blGet, screen as blScreen } from "./blacklist";
import { describe, describeDump, loadingScore } from "./loading";
import type { Pool } from "./meteora";
import { poolFlows } from "./postmortem";
import { presence, topLps } from "./smartlp";
import { feeRate30m, type Features } from "./strategy";

/**
 * DOSSIER: everything Dexter knows about one pool, in one compact JSON, for Jev to judge (Pedro, 28 Sep: "Jev should
 * decide, based on the whole data, where to open an LP"). Every source is optional: a failure becomes null, never a
 * crash, and the dossier says what's missing.
 *
 *   pool       fee tier, fee rate 30m/1h/24h per $ of TVL, TVL, volume trend, chop (6h range), 24h/1h change
 *   loading    the accumulation-zone read (lp/loading.ts, the pre-pump lab's model: ~3x lift, a tilt not a gate),
 *              flagged when the coin is < 7 days old (outside its training universe) or read from pool volume
 *   smart      how many of the most consistent real LPs sit in this pool now (lp/smartlp.ts)
 *   holders    GMGN holder stats (count, top-10 share, dev/team hold, bundlers, smart/KOL wallets) + blacklist screen
 *   flow_2h    net token flow per wallet in the pool over the last 2h: buyers vs sellers, the biggest of each as %
 *              of supply, whether the creator or a ban-level wallet is selling, LPs pulling liquidity
 *   callouts   pump.fun callouts in the last 24h/72h (one page, no retries: pump.fun is geo-blocked outside the US)
 *   top10      the 10 largest holders' balances (kept for since-entry deltas in conviction checks)
 */
export interface Dossier {
  id: string;
  name: string;
  pool: string;
  mint: string;
  pool_stats: Record<string, number | string | null>;
  // expected2x: historical ≥2x-in-24h rate for this percentile band (base 2.6%); the model is a ~3x tilt, one input
  // for Jev, not a gate. young: coin < 7 days old, outside the training universe → downweight pctl. source
  // "meteora_pool": features from pool volume (biased high), not token-wide GMGN candles.
  // dump: pctl + historical share of hours in that band that closed ≤0.7x within 12h (base ~4.4%, top 5% ~28%).
  loading: { score: number; pctl: number; expected2x: number | null; dump_pctl?: number; dumped12h?: number | null; dump_text?: string | null; quiet: boolean; source: string; age_h: number | null; young: boolean; text: string } | null;
  smart_lps: number | null;
  holders: Record<string, number | boolean | null> | null;
  blacklist: { veto: boolean; hits: number; bans: number };
  flow_2h: Record<string, number | boolean> | null;
  // Same labelled flow over the window since the previous decision (exit checks): signals match the decision cadence.
  flow_recent?: Record<string, number | boolean> | null;
  // GMGN's labelled cohorts (smart money, bundlers, KOLs): holding % of supply, USD bought/sold, sold out (checks only).
  gmgn_cohorts?: Record<"smart" | "bundlers" | "kols", Cohort | null> | null;
  callouts: { c24: number; c72: number; x_callers_24h: number; truncated: boolean } | null;
  age_h: number | null;
  top10: { owner: string; ui: number; account?: string }[];
  missing: string[];
}

const pct = (x: number) => +(x * 100).toFixed(3);

const SYSTEM = "11111111111111111111111111111111";
/** Owners that are programs' accounts (AMM pools, vaults, bonding curves), not people. */
export async function programOwned(owners: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const uniq = [...new Set(owners)];
  if (!uniq.length) return out;
  const r = await rpc.call<{ value: ({ owner: string } | null)[] }>("getMultipleAccounts", [uniq, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]).catch(() => ({ value: [] as ({ owner: string } | null)[] }));
  uniq.forEach((o, i) => {
    const a = r.value[i];
    if (a && a.owner !== SYSTEM) out.add(o);
  });
  return out;
}

/**
 * The 10 largest PEOPLE holding the token (owner wallets + their token account), with balances. Program-owned
 * holders are dropped (Pedro, 28 Sep: FROINK's #1 "holder" was its PumpSwap pool; people buying there looked like
 * a top holder selling 22 SOL).
 */
export async function topHolderBalances(mint: string): Promise<{ owner: string; ui: number; account: string }[]> {
  const r = await rpc.call<{ value: { address: string; uiAmount: number | null }[] }>("getTokenLargestAccounts", [mint]).catch(() => ({ value: [] }));
  const accts = r.value.slice(0, 20);
  if (!accts.length) return [];
  const m = await rpc
    .call<{ value: ({ data: { parsed?: { info?: { owner?: string } } } } | null)[] }>("getMultipleAccounts", [accts.map((a) => a.address), { encoding: "jsonParsed" }])
    .catch(() => ({ value: [] }));
  const rows = accts.map((a, i) => ({ owner: m.value[i]?.data?.parsed?.info?.owner ?? a.address, ui: a.uiAmount ?? 0, account: a.address }));
  const programs = await programOwned(rows.map((h) => h.owner));
  return rows.filter((h) => !programs.has(h.owner)).slice(0, 10);
}

/**
 * Insiders' current balances, read straight from their token accounts: exact, one call, and independent of how busy
 * the pool is (FROINK: ~2,600 txs/min of arbitrage; scanning trades can't keep up). Closed account = 0.
 * `resolve` fills token accounts for baselines saved before accounts were stored, and flags program-owned holders.
 */
export async function insiderBalances(mint: string, holders: { owner: string; ui: number; account?: string; program?: boolean }[]): Promise<Map<string, number>> {
  const missing = holders.filter((h) => !h.account && !h.program);
  if (missing.length) {
    const programs = await programOwned(missing.map((h) => h.owner));
    for (const h of missing) {
      if (programs.has(h.owner)) {
        h.program = true;
        continue;
      }
      const r = await rpc.call<{ value: { pubkey: string; account: { data: { parsed: { info: { tokenAmount: { uiAmount: number | null } } } } } }[] }>("getTokenAccountsByOwner", [h.owner, { mint }, { encoding: "jsonParsed" }]).catch(() => ({ value: [] }));
      const best = r.value.sort((a, b) => (b.account.data.parsed.info.tokenAmount.uiAmount ?? 0) - (a.account.data.parsed.info.tokenAmount.uiAmount ?? 0))[0];
      if (best) h.account = best.pubkey;
    }
  }
  const people = holders.filter((h) => h.account && !h.program);
  const out = new Map<string, number>();
  if (!people.length) return out;
  const r = await rpc.call<{ value: ({ data: { parsed?: { info?: { tokenAmount?: { uiAmount: number | null } } } } } | null)[] }>("getMultipleAccounts", [people.map((h) => h.account!), { encoding: "jsonParsed" }]);
  people.forEach((h, i) => out.set(h.owner, r.value[i]?.data?.parsed?.info?.tokenAmount?.uiAmount ?? 0));
  return out;
}

/** pump.fun callouts, ONE page (newest 50), 10s timeout, no retries: a dossier must never stall on it. */
async function callouts(mint: string): Promise<Dossier["callouts"]> {
  const r = await fetch(`https://frontend-api-v3.pump.fun/mint-positions/${mint}?sortBy=LATEST&withThesis=true&limit=50&page=0`, {
    headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36", Origin: "https://pump.fun", Referer: "https://pump.fun/" },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!r?.ok) return null;
  const j = (await r.json().catch(() => null)) as { positions?: { walletAddress: string; xUsername?: string | null; callout?: { calloutTimestamp?: string } }[]; hasMore?: boolean } | null;
  if (!j) return null;
  const now = Date.now() / 1000;
  const cs = (j.positions ?? []).map((p) => ({ t: p.callout?.calloutTimestamp ? Date.parse(p.callout.calloutTimestamp) / 1000 : 0, w: p.walletAddress, x: p.xUsername })).filter((c) => c.t > 0);
  const within = (h: number) => cs.filter((c) => c.t >= now - h * 3600);
  const oldest = cs.length ? Math.min(...cs.map((c) => c.t)) : now;
  return { c24: within(24).length, c72: within(72).length, x_callers_24h: new Set(within(24).filter((c) => c.x).map((c) => c.w)).size, truncated: !!j.hasMore && oldest > now - 72 * 3600 };
}

type Flows = Awaited<ReturnType<typeof poolFlows>>;
/** Label a raw pool flow by SIZE (SOL) and by WHO traded: top holders, smart LPs, creator, blacklisted, retail. */
function labelFlow(flows: Flows, pool: string, top10: { owner: string }[], creator: string | null, supply: number, entryHolders: string[] = []): Record<string, number | boolean> {
  const net = [...flows.net].filter(([w]) => w !== pool);
  const buys = net.filter(([, d]) => d > 0);
  const sells = net.filter(([, d]) => d < 0);
  const bought = buys.reduce((a, [, d]) => a + d, 0);
  const sold = -sells.reduce((a, [, d]) => a + d, 0);
  // Size, not headcount (Pedro, 28 Sep): SOL actually spent buying vs received selling, and WHO is selling.
  const solOf = (w: string) => flows.solNet.get(w) ?? 0;
  const solIn = buys.reduce((a, [w]) => a + Math.max(0, -solOf(w)), 0);
  const solOut = sells.reduce((a, [w]) => a + Math.max(0, solOf(w)), 0);
  // Top holders = today's top 10 AND the top 10 at entry: an insider who sold enough to drop out of the top 10 is
  // still an insider, not retail (FROINK, 28 Sep: 5 of the 10 entry holders had left the top 10).
  const topHolders = new Set([...top10.map((h) => h.owner), ...entryHolders]);
  const smart = new Set(topLps());
  const soldBy = (f: (w: string) => boolean) => +sells.filter(([w]) => f(w)).reduce((a, [w]) => a + Math.max(0, solOf(w)), 0).toFixed(3);
  return {
    txs: flows.txs,
    complete: flows.complete,
    lp_txs_excluded: flows.lpTxs,
    buyers: buys.length,
    sellers: sells.length,
    sol_bought: +solIn.toFixed(3),
    sol_sold: +solOut.toFixed(3),
    net_sol: +(solIn - solOut).toFixed(3),
    sold_sol_by_top_holders: soldBy((w) => topHolders.has(w)),
    sold_sol_by_smart_lps: soldBy((w) => smart.has(w)),
    sold_sol_by_creator: soldBy((w) => w === creator),
    sold_sol_by_blacklisted: soldBy((w) => !!blGet(w)),
    sold_sol_by_retail: +(solOut - soldBy((w) => topHolders.has(w) || smart.has(w) || w === creator || !!blGet(w))).toFixed(3),
    net_pct_supply: pct((bought - sold) / supply),
    top_buyer_pct_supply: buys.length ? pct(Math.max(...buys.map(([, d]) => d)) / supply) : 0,
    top_seller_pct_supply: sells.length ? pct(-Math.min(...sells.map(([, d]) => d)) / supply) : 0,
    creator_selling: !!creator && sells.some(([w]) => w === creator),
    banned_selling: sells.filter(([w]) => blGet(w)?.level === "ban").length,
    lp_pullers: [...flows.pullers.values()].filter((n) => n >= 2).length,
  };
}

/** `recentFrom`: also label the flow since that time (the previous decision), as `flow_recent`. */
export async function buildDossier(x: Pool, f: Features, score: number, opts: { recentFrom?: number; entryHolders?: string[]; cohorts?: boolean } = {}): Promise<Dossier> {
  const missing: string[] = [];
  const now = Math.floor(Date.now() / 1000);
  const mint = x.token_x.address;
  const opt = async <T>(name: string, p: Promise<T>): Promise<T | null> => {
    try {
      return await p;
    } catch {
      missing.push(name);
      return null;
    }
  };
  // Token info first: gmgnSnapshot reads the same GMGN record, so it then comes from cache (two concurrent
  // gmgn-cli calls per coin tripped GMGN's rate limit in the first dry run).
  const info = await opt("token_info", tokenInfo(mint, "sol", 3600));
  const [load, smart, gm, top10, flows, calls, recent, cohorts] = await Promise.all([
    opt("loading", loadingScore(x.address, mint)),
    opt("smart_lps", presence()),
    opt("gmgn", gmgnSnapshot(mint)),
    opt("top10", topHolderBalances(mint)),
    opt("flow_2h", poolFlows(x.address, mint, now - 2 * 3600, now)),
    opt("callouts", callouts(mint)),
    opts.recentFrom ? opt("flow_recent", poolFlows(x.address, mint, opts.recentFrom, now, { full: true, maxPages: 5 })) : Promise.resolve(null),
    opts.cohorts ? opt("gmgn_cohorts", gmgnCohorts(mint)) : Promise.resolve(null),
  ]);
  if (load === null && !missing.includes("loading")) missing.push("loading(no read)");
  if (calls === null && !missing.includes("callouts")) missing.push("callouts(unreachable)");
  const supply = Number(info?.total_supply ?? 0) || 1e9;
  const creator = ((info?.dev as { creator_address?: string } | undefined)?.creator_address ?? null) as string | null;
  const flow = flows ? labelFlow(flows, x.address, top10 ?? [], creator, supply, opts.entryHolders) : null;
  const flowRecent = recent && opts.recentFrom ? { window_min: +((now - opts.recentFrom) / 60).toFixed(1), ...labelFlow(recent, x.address, top10 ?? [], creator, supply, opts.entryHolders) } : null;
  const bl = blScreen(creator, (top10 ?? []).map((h) => h.owner));
  return {
    id: x.address.slice(0, 6),
    name: x.name,
    pool: x.address,
    mint,
    pool_stats: {
      base_fee_pct: x.pool_config.base_fee_pct,
      bin_step: x.pool_config.bin_step,
      tvl: Math.round(x.tvl),
      mcap: x.token_x.market_cap ? Math.round(x.token_x.market_cap) : null,
      fee_rate_30m: +feeRate30m(x).toFixed(5),
      fee_rate_1h: x.tvl > 0 ? +(x.fees["1h"] / x.tvl).toFixed(5) : null,
      fee_rate_24h: x.tvl > 0 ? +(x.fees["24h"] / x.tvl).toFixed(4) : null,
      vol_1h: Math.round(x.volume["1h"]),
      vol_24h: Math.round(x.volume["24h"]),
      vol_trend_1h_vs_24h: f.vol_decay,
      range_6h: f.range_6h,
      change_24h: f.change_24h,
      change_1h: f.change_1h,
      score: +score.toFixed(5),
    },
    loading: load
      ? {
          score: +load.score.toFixed(3),
          pctl: +load.pctl.toFixed(1),
          expected2x: load.expected2x,
          dump_pctl: load.dump.pctl,
          dumped12h: load.dump.dumped12h,
          dump_text: describeDump(load),
          quiet: load.quiet,
          source: load.source,
          age_h: load.ageH,
          young: load.ageH !== null && load.ageH < 168,
          text: `${describe(load)}${load.ageH !== null && load.ageH < 168 ? " · CAUTION: coin <7 days old, outside the model's training universe, downweight" : ""}${load.source === "meteora_pool" ? " · pool-volume features (biased high)" : ""}`,
        }
      : null,
    smart_lps: smart ? (smart.get(x.address) ?? 0) : null,
    holders: gm
      ? {
          count: gm.gmgn_holders as number | null,
          top10_rate: gm.gmgn_top10_rate as number | null,
          dev_team_hold: gm.gmgn_dev_team_hold_rate as number | null,
          bundler_pct: gm.gmgn_bundler_pct as number | null,
          smart_wallets: gm.gmgn_smart_wallets as number | null,
          kol_wallets: gm.gmgn_kol_wallets as number | null,
          cto: gm.gmgn_cto as boolean | null,
        }
      : null,
    blacklist: { veto: bl.veto, hits: bl.hits.length, bans: bl.hits.filter((h) => h.level === "ban").length },
    flow_2h: flow,
    ...(opts.recentFrom ? { flow_recent: flowRecent } : {}),
    ...(opts.cohorts ? { gmgn_cohorts: cohorts } : {}),
    callouts: calls,
    age_h: info?.creation_timestamp ? +((now - info.creation_timestamp) / 3600).toFixed(1) : null,
    top10: top10 ?? [],
    missing,
  };
}

/** One line per candidate for Jev's choice criteria. */
export function summary(d: Dossier): string {
  const p = d.pool_stats;
  const parts = [
    `${d.name}: base fee ${p.base_fee_pct}%, fee rate ${(Number(p.fee_rate_30m) * 100).toFixed(2)}%/30m on $${Math.round(Number(p.tvl) / 1000)}k TVL, mcap $${Math.round(Number(p.mcap ?? 0) / 1000)}k`,
    `6h range ${p.range_6h ?? "?"}x, 24h ${p.change_24h ?? "?"}x`,
    d.loading ? `${d.loading.text}${d.loading.dump_text ? `; ${d.loading.dump_text}` : ""}` : "no loading read",
    `smart LPs ${d.smart_lps ?? "?"}`,
    d.holders ? `${d.holders.count ?? "?"} holders, top10 ${((Number(d.holders.top10_rate) || 0) * 100).toFixed(0)}%` : "no holder stats",
    d.flow_2h ? `2h swaps ${d.flow_2h.sol_bought} SOL bought / ${d.flow_2h.sol_sold} SOL sold (net ${d.flow_2h.net_sol}), top holders sold ${d.flow_2h.sold_sol_by_top_holders} SOL, net ${d.flow_2h.net_pct_supply}% supply${d.flow_2h.creator_selling ? ", CREATOR SELLING" : ""}${d.flow_2h.banned_selling ? `, ${d.flow_2h.banned_selling} banned sellers` : ""}` : "no flow",
    d.callouts ? `callouts 24h ${d.callouts.c24}` : "no callouts data",
  ];
  return parts.join(" · ");
}

/** Jev's Decisions API (TypeSafe via OpenRouter). Returns null on any failure: callers treat that as "no decision". */
export async function jevAsk(title: string, state: unknown, questions: Record<string, unknown>) {
  if (!process.env.JEV_API_KEY) return null;
  const r = await fetch("https://openrouter.ai/api/alpha/decisions", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.JEV_API_KEY}`, "content-type": "application/json", "x-title": title },
    body: JSON.stringify({ model: "typesafe/jev-1.13", state, questions }),
    signal: AbortSignal.timeout(45_000),
  }).catch(() => null);
  if (!r?.ok) return null;
  return (await r.json().catch(() => null)) as { answers: Record<string, { noul?: number; choice?: string; probabilities?: Record<string, number> }>; usage?: { cost?: number } } | null;
}
