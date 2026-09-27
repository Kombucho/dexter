import { INFRA_OWNERS } from "../../karma/constants";
import { excludedFunders } from "../../karma/registry";
import { SCORING } from "../../karma/scoring.config";
import { resolveHolderClusters } from "../../karma/sources/holder-clusters";
import { readHolderEntries } from "../../karma/sources/holder-entry";
import { cache, rpc } from "../rpc";
import { curveAddress, readCurves } from "../chain/curve";
import { dexPrices, solUsd } from "../feeds/dexscreener";
import { gmgnSnapshot } from "../feeds/gmgn";
import { db, now } from "../store";

/**
 * The loading read: who holds this coin, how they got it, and whether we've met them before.
 * This is the expensive stage (~40-70 Helius calls), so only triggered coins reach it.
 *
 * Built on Karma's lenses: the entry lens (snipers, wallets born to buy, bags routed in by transfer)
 * and the all-ages funder clusters. What Dexter adds is memory: every cohort wallet is written down,
 * and a cohort wallet that already sat in the cohort of a coin that later ran is a "repeat loader".
 *
 * Why memory matters more than any single-coin feature: sniper-cohort presence alone barely predicts
 * anything (RED-COHORT, arXiv 2607.02795: +6% SOL inflow, not significant) and 98.6% of pump.fun
 * coins are rugs or pump-and-dumps (Solidus). "Loaded" is common; "loaded by people whose last load
 * ran" is not. Fresh-wallet heuristics are also being defeated (aged wallets are sold on marketplaces,
 * interval bundlers space their buys), but a burned wallet stays burned in our book.
 */
export { cache, rpc };

export interface ReadFeatures {
  mint: string;
  age_s: number | null;
  mcap_usd: number;
  on_curve: boolean;
  holders_seen: number;
  top10_pct: number;
  dev_pct: number;
  cohort_pct: number;
  cohort_count: number;
  sniper_pct: number;
  fresh_at_entry_pct: number;
  routed_pct: number;
  cluster_pct: number;
  clusters: { funder: string; members: number; pct: number }[];
  /** Cohort wallets that were cohort on an earlier coin, and how many of those coins ran (≥3x peak). */
  repeat_wallets: number;
  repeat_winners: number;
  repeat_coins: string[];
  entry_gaps_cv: number | null;
  /** gmgn_* decision-time fields (feeds/gmgn.ts gmgnSnapshot), when GMGN answered. */
  [gmgn: `gmgn_${string}`]: number | boolean | null;
}

interface Holder {
  wallet: string;
  account: string;
  pct: number;
}

async function topHolders(mint: string, extraInfra: Set<string>): Promise<{ holders: Holder[]; count: number }> {
  const [supply, page] = await Promise.all([
    rpc.call<{ value: { amount: string } }>("getTokenSupply", [mint]),
    rpc.call<{ total?: number; token_accounts?: { address: string; owner: string; amount: number | string }[] }>("getTokenAccounts", { mint, limit: 1000, page: 1 }),
  ]);
  const total = BigInt(supply.value.amount);
  const byOwner = new Map<string, { amt: bigint; account: string; best: bigint }>();
  for (const a of page.token_accounts ?? []) {
    const amt = BigInt(String(a.amount));
    const e = byOwner.get(a.owner) ?? { amt: 0n, account: a.address, best: 0n };
    e.amt += amt;
    if (amt > e.best) {
      e.best = amt;
      e.account = a.address;
    }
    byOwner.set(a.owner, e);
  }
  // DAS pages are NOT sorted by balance: on a 1,000+ holder coin page 1 is an arbitrary slice (KNOTS read
  // as "top10 2.7%" with its 4.2% holder missing). The true top 20 accounts always come from the chain.
  if ((page.token_accounts?.length ?? 0) >= 1000) {
    const largest = await rpc.call<{ value: { address: string; amount: string }[] }>("getTokenLargestAccounts", [mint]);
    const infos = await rpc.call<{ value: ({ data: { parsed?: { info?: { owner?: string } } } } | null)[] }>("getMultipleAccounts", [
      largest.value.map((v) => v.address),
      { encoding: "jsonParsed" },
    ]);
    largest.value.forEach((v, i) => {
      const owner = infos.value[i]?.data?.parsed?.info?.owner;
      if (!owner) return;
      const amt = BigInt(v.amount);
      const e = byOwner.get(owner);
      // An owner's DAS sum may already include this account; keep the larger view, never double count.
      if (!e || e.amt < amt) byOwner.set(owner, { amt, account: v.address, best: amt });
    });
  }
  const sorted = [...byOwner].sort((a, b) => (b[1].amt > a[1].amt ? 1 : -1)).slice(0, 60);
  // Program-owned holders (curve, AMM pools, lockers) are infrastructure, not people.
  const owners = sorted.map(([o]) => o);
  const info = await rpc.call<{ value: ({ owner: string } | null)[] }>("getMultipleAccounts", [owners, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
  const holders: Holder[] = [];
  sorted.forEach(([owner, e], i) => {
    const prog = info.value[i]?.owner ?? "11111111111111111111111111111111";
    if (prog !== "11111111111111111111111111111111" || INFRA_OWNERS.has(owner) || extraInfra.has(owner)) return;
    holders.push({ wallet: owner, account: e.account, pct: total > 0n ? Number((e.amt * 1_000_000n) / total) / 10_000 : 0 });
  });
  return { holders, count: page.total ?? byOwner.size };
}

/** Coefficient of variation of the gaps between cohort entries. Interval bundlers (Proxima-style) buy on
 *  a clock, so their gaps are unnaturally even (low CV); organic buyers arrive in bursts (high CV). */
function gapsCv(times: number[]): number | null {
  const t = [...times].sort((a, b) => a - b);
  if (t.length < 4) return null;
  const gaps = t.slice(1).map((x, i) => x - t[i]).filter((g) => g > 0);
  if (gaps.length < 3) return null;
  const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length;
  const sd = Math.sqrt(gaps.reduce((s, g) => s + (g - mean) ** 2, 0) / gaps.length);
  return mean > 0 ? sd / mean : null;
}

/** Market cap right now: the curve while it's live, DexScreener once graduated. */
export async function mcapNow(mints: string[]): Promise<Map<string, { mcap_usd: number; on_curve: boolean }>> {
  const out = new Map<string, { mcap_usd: number; on_curve: boolean }>();
  const sol = await solUsd();
  const pumpMints = mints.filter((m) => m.endsWith("pump"));
  const curves = await Promise.all(pumpMints.map((m) => curveAddress(m)));
  const states = await readCurves(curves).catch(() => new Map());
  const needDex: string[] = [];
  for (const m of mints) {
    const i = pumpMints.indexOf(m);
    const s = i >= 0 ? states.get(curves[i]) : undefined;
    if (s && !s.complete) out.set(m, { mcap_usd: s.mcap_sol * sol, on_curve: true });
    else needDex.push(m);
  }
  if (needDex.length) for (const [m, p] of await dexPrices(needDex)) out.set(m, { mcap_usd: p.mcap_usd, on_curve: false });
  return out;
}

export async function loadingRead(mint: string, trigger: string): Promise<{ id: number; features: ReadFeatures; score: number; verdict: string }> {
  const d = db();
  const coin = d.prepare("select created_t, creator from coins where mint = ?").get(mint) as { created_t: number | null; creator: string | null } | undefined;
  const infra = new Set<string>();
  if (mint.endsWith("pump")) infra.add(await curveAddress(mint));

  const [{ holders, count }, price] = await Promise.all([topHolders(mint, infra), mcapNow([mint])]);
  const p = price.get(mint) ?? { mcap_usd: 0, on_curve: false };
  let createdT = coin?.created_t ?? null;
  if (createdT === null) createdT = (await dexPrices([mint])).get(mint)?.created_t ?? null;

  const excluded = excludedFunders();
  const [entry, clusters] = await Promise.all([
    readHolderEntries(rpc, cache, SCORING, mint, holders.map((h) => ({ wallet: h.wallet, account: h.account, pct_supply: h.pct })), createdT, excluded),
    resolveHolderClusters(rpc, cache, SCORING, holders.slice(0, 25).map((h) => ({ wallet: h.wallet, pct_supply: h.pct })), excluded),
  ]);

  const creator = coin?.creator ?? null;
  const devPct = creator ? holders.find((h) => h.wallet === creator)?.pct ?? 0 : 0;
  const sniperS = SCORING.coin.entrySniperSeconds;
  const routedFrom = new Set((entry?.routers ?? []).map((r) => r.from));
  const roleOf = (w: string): string | null => {
    const e = entry?.entries.find((x) => x.wallet === w);
    if (!e) return null;
    if (w === creator) return "dev";
    if (e.after_launch_s !== null && e.after_launch_s <= sniperS) return "sniper";
    if (e.fresh_at_entry) return "fresh";
    if (e.via === "transfer" && e.from && routedFrom.has(e.from)) return "routed";
    return null;
  };
  const clusterMembers = new Set(clusters.flatMap((c) => c.members));
  const cohort = holders
    .map((h) => ({ ...h, role: roleOf(h.wallet) ?? (clusterMembers.has(h.wallet) ? "cluster" : null) }))
    .filter((h): h is Holder & { role: string } => h.role !== null);

  // Memory: have these wallets loaded before, and did those coins run?
  const wallets = cohort.map((c) => c.wallet);
  let repeatWallets = 0;
  let repeatWinners = 0;
  const repeatCoins = new Set<string>();
  if (wallets.length) {
    const rows = d
      .prepare(
        `select c.wallet, c.mint, max(o.peak_mcap_usd / nullif(r.mcap_usd, 0)) as best
         from cohort c join reads r on r.id = c.read_id left join outcomes o on o.read_id = r.id
         where c.mint != ? and c.wallet in (${wallets.map(() => "?").join(",")})
         group by c.wallet, c.mint`,
      )
      .all(mint, ...wallets) as { wallet: string; mint: string; best: number | null }[];
    const seen = new Set<string>();
    for (const r of rows) {
      if (!seen.has(r.wallet)) {
        seen.add(r.wallet);
        repeatWallets++;
      }
      repeatCoins.add(r.mint);
      if ((r.best ?? 0) >= 3) repeatWinners++;
    }
  }

  const f: ReadFeatures = {
    mint,
    age_s: createdT ? now() - createdT : null,
    mcap_usd: Math.round(p.mcap_usd),
    on_curve: p.on_curve,
    holders_seen: count,
    top10_pct: +holders.slice(0, 10).reduce((s, h) => s + h.pct, 0).toFixed(2),
    dev_pct: +devPct.toFixed(2),
    cohort_pct: +cohort.reduce((s, h) => s + h.pct, 0).toFixed(2),
    cohort_count: cohort.length,
    sniper_pct: +(entry?.sniper_pct ?? 0).toFixed(2),
    fresh_at_entry_pct: +(entry?.fresh_at_entry_pct ?? 0).toFixed(2),
    routed_pct: +(entry?.routed_pct ?? 0).toFixed(2),
    cluster_pct: +clusters.reduce((s, c) => s + c.pct_total, 0).toFixed(2),
    clusters: clusters.slice(0, 5).map((c) => ({ funder: c.funder, members: c.member_count, pct: +c.pct_total.toFixed(2) })),
    repeat_wallets: repeatWallets,
    repeat_winners: repeatWinners,
    repeat_coins: [...repeatCoins].slice(0, 10),
    entry_gaps_cv: gapsCv((entry?.entries ?? []).filter((e) => cohort.some((c) => c.wallet === e.wallet) && e.entry_t).map((e) => e.entry_t as number)),
  };
  // GMGN's read of the same coin at the same moment: decision-time, so it's a fair feature once graded.
  // Never blocks a read: GMGN down or rate-limited just leaves the fields out.
  Object.assign(f, await gmgnSnapshot(mint).catch(() => ({})));
  const { score, verdict } = scoreRead(f);

  const res = d
    .prepare("insert into reads (mint, t, trigger, age_s, mcap_usd, score, verdict, features) values (?,?,?,?,?,?,?,?)")
    .run(mint, now(), trigger, f.age_s, f.mcap_usd, score, verdict, JSON.stringify(f));
  const id = Number(res.lastInsertRowid);
  const ins = d.prepare("insert or ignore into cohort (read_id, mint, wallet, account, role, pct) values (?,?,?,?,?,?)");
  for (const c of cohort) ins.run(id, mint, c.wallet, c.account, c.role, c.pct);
  d.prepare("insert or ignore into tracks (read_id, t, cohort_pct, mcap_usd) values (?,?,?,?)").run(id, now(), f.cohort_pct, f.mcap_usd);
  return { id, features: f, score, verdict };
}

/**
 * v0 score, deliberately simple and printed in full so it can be argued with. The weights are priors,
 * not findings: `dexter stats` grades every read against what the price did next, and these numbers
 * get replaced by whatever that ledger says. Until then treat the score as a sort order, nothing more.
 *
 *   LOADING   insider-shaped supply is large (cohort ≥ 15%, or snipers still holding ≥ 8%, Karma's bar) and
 *             the coin is still small (< $250k). KNOTS at minute 19: 4 wallets, 11.7%, $92k: snipers route.
 *   REPEAT    any cohort wallet loaded a previous coin that ran ≥ 3x: the strongest prior we have
 *   CROWDED   a cohort that big on a coin already past $1M is the exit, not the entry
 *   THIN      nothing insider-shaped: an organic or unreadable book
 */
export function scoreRead(f: ReadFeatures): { score: number; verdict: string } {
  let s = 0;
  s += Math.min(f.cohort_pct, 40) * 1.0;
  s += Math.min(f.cluster_pct, 20) * 0.5;
  s += Math.min(f.routed_pct, 15) * 0.8;
  s += f.repeat_winners * 15 + (f.repeat_wallets - f.repeat_winners) * 2;
  if (f.entry_gaps_cv !== null && f.entry_gaps_cv < 0.5) s += 8; // clockwork buying
  if (f.dev_pct > 10) s -= 5; // a dev sitting on a big bag is a dump in waiting
  const small = f.mcap_usd > 0 && f.mcap_usd < 250_000;
  if (!small) s *= f.mcap_usd > 1_000_000 ? 0.3 : 0.6;
  const loaded = f.cohort_pct >= 15 || f.sniper_pct >= 8;
  const verdict =
    f.repeat_winners > 0 ? "REPEAT" : loaded && small ? "LOADING" : loaded && f.mcap_usd > 1_000_000 ? "CROWDED" : f.cohort_pct >= 5 ? "WATCH" : "THIN";
  return { score: Math.round(s), verdict };
}
