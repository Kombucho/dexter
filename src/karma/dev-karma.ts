import type { KV } from "./cache";
import { db } from "./db";
import { pumpFetch } from "./callouts";
import { gradeFromKarma, posteriorSd, shrink } from "./engine/rules";
import { DEV_PRIORS, GRADE_TITLES, SCORING } from "./scoring.config";
import type { Grade } from "./types";
import { getLaunchCheck } from "./sources/launch-check";
import { creatorCoins } from "./sources/pumpfun";
import type { SolanaRpc } from "./sources/solana";

/**
 * Dev Karma: how a pump.fun dev treats the people who buy their launches.
 *
 * A caller's record is their calls; a dev's record is their launches. pump.fun lists every coin a wallet
 * created and, through user-positions, the dev's own bag on each: bought how much, holds how much, in profit
 * or not. Two axes move the grade, shrunk toward the dev population exactly like caller trust:
 *   dumped:  the dev sold ≥80% of their bag in profit and the coin is now ≥80% under its all-time high
 *   bundled: other wallets ended the creation block holding ≥20% of supply (the launch check)
 * Graduation rate is shown beside it and never scored: shipping one winner doesn't excuse dumping on the rest.
 */

const DAY_MS = DEV_PRIORS.settleMs;
const MODEL = DEV_PRIORS.version;
const FRESH_S = 6 * 3600;
const BUNDLE_SETTLE_S = 180;
/** 5 pages of 50: pump.fun serves 250 coins per creator, unordered. */
const MAX_LAUNCH_PAGES = 5;

interface PumpCoin { mint: string; name?: string; symbol?: string; created_timestamp: number; complete: boolean; usd_market_cap: number | null; ath_market_cap: number | null }
interface PumpPos { coinMint: string; isExited: boolean; amountHeld: number; amountBought: number; pnlUsd: number | null; realizedPnlUsd: number | null }

export interface DevLaunch {
  mint: string;
  name: string | null;
  symbol: string | null;
  created: number;
  settled: boolean;
  graduated: boolean;
  mcap_usd: number | null;
  ath_usd: number | null;
  /** Now vs all-time high, 0–1. */
  vs_ath: number | null;
  dev_bought: boolean;
  dev_sold_frac: number | null;
  dev_pnl_usd: number | null;
  dumped: boolean;
  /** Launch check, on the latest few settled launches only. */
  block0_others_pct: number | null;
  bundled: boolean | null;
}

/** One launch, read against the dev's own position on it. Shared with scripts/dev-calibrate.ts. */
export function classifyLaunch(c: PumpCoin, p: PumpPos | undefined, nowMs: number): DevLaunch {
  const settled = nowMs - c.created_timestamp >= DAY_MS;
  const vsAth = c.ath_market_cap && c.usd_market_cap != null && c.ath_market_cap > 0 ? Math.min(1, c.usd_market_cap / c.ath_market_cap) : null;
  const bought = !!p && p.amountBought > 0;
  const soldFrac = bought ? (p!.isExited ? 1 : Math.max(0, Math.min(1, 1 - p!.amountHeld / p!.amountBought))) : null;
  const pnl = p ? (p.realizedPnlUsd ?? p.pnlUsd ?? null) : null;
  const dumped = settled && bought && (soldFrac ?? 0) >= 0.8 && (pnl ?? 0) > 0 && vsAth !== null && vsAth <= 0.2;
  return {
    mint: c.mint, name: c.name ?? null, symbol: c.symbol ?? null, created: Math.floor(c.created_timestamp / 1000), settled,
    graduated: !!c.complete, mcap_usd: c.usd_market_cap ?? null, ath_usd: c.ath_market_cap ?? null, vs_ath: vsAth,
    dev_bought: bought, dev_sold_frac: soldFrac, dev_pnl_usd: pnl, dumped, block0_others_pct: null, bundled: null,
  };
}

export interface DevReport {
  wallet: string;
  model: string;
  computed_at: number;
  launches: number;
  /** We read at most 5 pages (350 launches); a capped dev has more. */
  capped: boolean;
  settled: number;
  /** Graduated launches among every launch read (not just settled ones). */
  graduated: number;
  dumps: number;
  /** Settled launches where the dev held a bag (the dump axis's denominator). */
  bought: number;
  bundles: number;
  /** Launches the launch check covered (the bundle axis's denominator). */
  checked: number;
  /** null when there's nothing settled to grade yet. */
  trust: {
    karma: number;
    karma_low: number;
    karma_high: number;
    grade: Grade;
    title: string;
    floored: boolean;
    dump_rate: number;
    bundle_rate: number;
    dump_vs_market: number;
    bundle_vs_market: number;
    graduation_rate: number;
    evidence_weight: number;
    confidence: "low" | "medium" | "high";
    verdict: string;
  } | null;
  recent: DevLaunch[];
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/**
 * Dev karma is graded against the dev norm, as caller karma is against the caller norm. The raw score of a dev
 * who dumps and bundles at exactly the norm's rates is ~74/100, which on the caller scale would read S, though
 * an average pump.fun dev is nothing to trust. So the raw score is mapped onto the shared scale by anchors set
 * at multiples of the norm: ≤0.25× its rates on both axes is S, ≤0.5× A, ≤0.75× B, ≤1.5× C (the norm sits mid-C),
 * ≤2.5× D, worse is F. Anchors move with the priors, so a recalibration re-grades on its own.
 */
const rawAtNorm = (k: number) => {
  const { dump, bundle, weights } = DEV_PRIORS;
  return 100 * (1 - clamp01(k * dump.p)) ** weights.dumpExp * (1 - clamp01(k * bundle.p)) ** weights.bundleExp;
};
const NORM_MULTIPLES = { S: 0.25, A: 0.5, B: 0.75, C: 1.5, D: 2.5 } as const;
function onSharedScale(raw: number): number {
  const g = SCORING.trustGrades;
  const pts: Array<[number, number]> = [
    [0, 0],
    [rawAtNorm(NORM_MULTIPLES.D), g.D],
    [rawAtNorm(NORM_MULTIPLES.C), g.C],
    [rawAtNorm(NORM_MULTIPLES.B), g.B],
    [rawAtNorm(NORM_MULTIPLES.A), g.A],
    [rawAtNorm(NORM_MULTIPLES.S), g.S],
    [100, 100],
  ];
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1];
    const [x1, y1] = pts[i];
    if (raw <= x1) return y0 + ((raw - x0) / (x1 - x0)) * (y1 - y0);
  }
  return 100;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function devTrust(m: { dumps: number; bought: number; bundles: number; checked: number; graduated: number; settled: number }): DevReport["trust"] {
  if (m.bought + m.checked === 0) return null;
  const P = DEV_PRIORS;
  const dObs = m.bought ? m.dumps / m.bought : P.dump.p;
  const bObs = m.checked ? m.bundles / m.checked : P.bundle.p;
  const d = shrink(dObs, m.bought, P.dump);
  const b = shrink(bObs, m.checked, P.bundle);
  const { dumpExp, bundleExp } = P.weights;
  const rawKarma = 100 * (1 - clamp01(d)) ** dumpExp * (1 - clamp01(b)) ** bundleExp;
  const karma = Math.round(onSharedScale(rawKarma));

  // 95% band by the delta method, as for callers: each axis's posterior variance through the score's slope.
  const sdD = posteriorSd(m.bought, P.dump);
  const sdB = posteriorSd(m.checked, P.bundle);
  const dk_dd = -100 * dumpExp * (1 - d) ** (dumpExp - 1) * (1 - b) ** bundleExp;
  const dk_db = -100 * bundleExp * (1 - d) ** dumpExp * (1 - b) ** (bundleExp - 1);
  const sdK = Math.sqrt((dk_dd * sdD) ** 2 + (dk_db * sdB) ** 2);

  // Integrity floor: dumping on buyers well above the dev norm caps the grade, whatever bundling looks like.
  const raw = gradeFromKarma(karma);
  const f = SCORING.integrityFloor;
  const breached = d / P.dump.p >= f.dumpVsMarket || b / P.bundle.p >= f.rugVsMarket;
  const order: Grade[] = ["S", "A", "B", "C", "D", "F"];
  const grade = breached && order.indexOf(raw) < order.indexOf(f.cappedGrade) ? f.cappedGrade : raw;

  const noise = (P.dump.p * (1 - P.dump.p)) / Math.max(m.bought, 1);
  const evidence = m.bought ? P.dump.tau ** 2 / (P.dump.tau ** 2 + noise) : 0;
  const dx = d / P.dump.p;
  const bx = b / P.bundle.p;
  const verdict =
    dx >= 1.4
      ? `Sold into ${plural(m.dumps, "launch", "launches")} that then died, of ${m.bought} they held. ${dx.toFixed(1)}× the dev norm.`
      : bx >= 1.5
        ? `${plural(m.bundles, "launch", "launches")} of ${m.checked} checked had insiders holding ≥${P.bundleShare}% out of the creation block.`
        : dx <= 0.7 && bx <= 0.7
          ? `${plural(m.dumps, "dump", "dumps")}, ${plural(m.bundles, "bundled launch", "bundled launches")}. Cleaner than the dev norm on both.`
          : `${plural(m.dumps, "dump", "dumps")} in ${m.bought} held launches, ${plural(m.bundles, "bundled", "bundled")} of ${m.checked} checked. About the dev norm.`;

  return {
    karma,
    karma_low: Math.round(onSharedScale(Math.max(0, rawKarma - 1.96 * sdK))),
    karma_high: Math.round(onSharedScale(Math.min(100, rawKarma + 1.96 * sdK))),
    grade,
    title: GRADE_TITLES[grade],
    floored: grade !== raw,
    dump_rate: d,
    bundle_rate: b,
    dump_vs_market: dx,
    bundle_vs_market: bx,
    graduation_rate: m.settled ? m.graduated / m.settled : 0,
    evidence_weight: evidence,
    confidence: evidence >= 0.7 ? "high" : evidence >= 0.45 ? "medium" : "low",
    verdict,
  };
}

async function pumpJson<T>(url: string): Promise<T | null> {
  const res = await pumpFetch(url);
  if (!res?.ok) return null;
  return (await res.json().catch(() => null)) as T | null;
}

/**
 * Score a wallet as a dev. Null when pump.fun lists no launches for it (not a dev). Throws when pump.fun can't be
 * read: an outage (or a Cloudflare challenge) must never be stored as "not a dev".
 */
export async function scoreDev(rpc: SolanaRpc, wallet: string, cache: KV, nowMs = Date.now()): Promise<DevReport | null> {
  // Every launch, newest first (sources/pumpfun creatorCoins). An unreadable list throws: never "not a dev".
  const got = await creatorCoins(wallet, pumpFetch, MAX_LAUNCH_PAGES);
  if (!got) throw new Error("pump.fun creator list unavailable");
  const coins = got.coins as PumpCoin[];
  if (!coins.length) return null;

  const settledCoins = coins.filter((c) => nowMs - c.created_timestamp >= DAY_MS);
  const pos = new Map<string, PumpPos>();
  for (let i = 0; i < settledCoins.length; i += 40) {
    const qs = settledCoins.slice(i, i + 40).map((c) => `mints=${c.mint}`).join("&");
    const r = await pumpJson<{ positions?: PumpPos[] }>(`https://frontend-api-v3.pump.fun/user-positions/${wallet}?${qs}&updatesLimit=0`);
    for (const p of r?.positions ?? []) pos.set(p.coinMint, p);
  }
  const launches = coins.map((c) => classifyLaunch(c, pos.get(c.mint), nowMs)).sort((a, b) => b.created - a.created);

  // Bundle axis: the launch check on the latest few launches. Unlike dumping, bundling is decided in the creation
  // block, so a launch counts here once its 2-minute exit window has closed, not after a day.
  const toCheck = launches.filter((l) => nowMs / 1000 - l.created >= BUNDLE_SETTLE_S).slice(0, DEV_PRIORS.bundleChecks);
  for (const l of toCheck) {
    const lc = await getLaunchCheck(rpc, l.mint, cache).catch(() => null);
    if (!lc?.creation) continue;
    l.block0_others_pct = lc.others_pct;
    l.bundled = lc.others_pct >= DEV_PRIORS.bundleShare;
  }

  const settled = launches.filter((l) => l.settled);
  const checked = launches.filter((l) => l.bundled !== null);
  const counts = {
    settled: settled.length,
    graduated: settled.filter((l) => l.graduated).length,
    dumps: settled.filter((l) => l.dumped).length,
    bought: settled.filter((l) => l.dev_bought).length,
    bundles: checked.filter((l) => l.bundled).length,
    checked: checked.length,
  };
  return {
    wallet, model: MODEL, computed_at: Math.floor(nowMs / 1000), launches: got.total, capped: got.total > coins.length,
    // Graduations shown over every launch, so the count matches the launches it sits beside ("4 of 71"); the trust
    // grade keeps its settled-only rate. Settled-only here read "2 of 71" beside a coin card's "4 of 71 migrated".
    ...counts, graduated: launches.filter((l) => l.graduated).length, trust: devTrust(counts), recent: launches.slice(0, 12),
  };
}

// ── storage: every dev anyone looks up is kept, like caller reports ────────────────────────────────

const KEY = (wallet: string) => `devrep:${wallet}`;
type Stored = DevReport | { wallet: string; model: string; computed_at: number; not_a_dev: true };

export async function getStoredDev(wallet: string): Promise<Stored | null> {
  const c = db();
  if (!c) return null;
  const { data } = await c.from("wallet_facts").select("v").eq("key", KEY(wallet)).maybeSingle().then((r) => r, () => ({ data: null }));
  return (data?.v as Stored | undefined) ?? null;
}

async function putStoredDev(v: Stored): Promise<void> {
  const c = db();
  if (!c) return;
  await c.from("wallet_facts").upsert({ key: KEY(v.wallet), v, exp: null, updated_at: new Date().toISOString() }, { onConflict: "key" }).then(
    () => undefined,
    () => undefined,
  );
}

/** The dev read for a wallet: stored if fresh, else scored now and stored. `not_a_dev` is remembered too. */
export async function devReport(rpc: SolanaRpc, wallet: string, cache: KV): Promise<DevReport | null> {
  const now = Math.floor(Date.now() / 1000);
  const stored = await getStoredDev(wallet);
  if (stored && stored.model === MODEL && now - stored.computed_at < FRESH_S) return "not_a_dev" in stored ? null : stored;
  const r = await scoreDev(rpc, wallet, cache);
  await putStoredDev(r ?? { wallet, model: MODEL, computed_at: now, not_a_dev: true });
  return r;
}
