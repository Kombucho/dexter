import { pumpApiOn } from "./sources/pump-http";
import type { KV } from "./cache";
import { db } from "./db";
import { fetchWalletTrades, positionsFromTrades, pumpFetch } from "./callouts";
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
 *   dumped:  on a launch that drew buyers, the dev sold ≥80% of their bag in profit and the coin is now ≥80% under
 *            its all-time high
 *   bundled: other wallets ended the creation block holding ≥20% of supply (the launch check)
 * A launch drew buyers once its ATH passed DEV_PRIORS.drewBuyersAth. A launch nobody bought can't be dumped on, so a
 * dev is graded only on enough held launches that drew buyers (DEV_PRIORS.minJudged); launchpads, launch factories and
 * deploy services aren't one person's record and get a standing instead of a letter (devStanding).
 * Graduation rate is shown beside it and never scored.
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
  /** Settled, and its all-time high reached DEV_PRIORS.drewBuyersAth: there were buyers to sell into. */
  drew_buyers: boolean;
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
  // pump.fun serves some launches (its "Mayhem" coins) with no creation time: unknown age, never settled.
  const settled = !!c.created_timestamp && nowMs - c.created_timestamp >= DAY_MS;
  const vsAth = c.ath_market_cap && c.usd_market_cap != null && c.ath_market_cap > 0 ? Math.min(1, c.usd_market_cap / c.ath_market_cap) : null;
  const bought = !!p && p.amountBought > 0;
  const soldFrac = bought ? (p!.isExited ? 1 : Math.max(0, Math.min(1, 1 - p!.amountHeld / p!.amountBought))) : null;
  const pnl = p ? (p.realizedPnlUsd ?? p.pnlUsd ?? null) : null;
  const soldOut = bought && (soldFrac ?? 0) >= 0.8;
  // Buyers were there if the coin passed drewBuyersAth, or if the dev sold out at a real profit: that money came from them.
  const drew = settled && ((c.ath_market_cap ?? 0) >= DEV_PRIORS.drewBuyersAth || (soldOut && (pnl ?? 0) >= DEV_PRIORS.drewBuyersDevProfit));
  // A dump: the dev sold out at a profit and the coin didn't go on: it fell 80%+ from its high, or it's back under
  // drewBuyersAth. A small coin that peaked at $9k reads 60% of its high forever with nobody trading; it is still dead.
  const dead = (vsAth !== null && vsAth <= 0.2) || (c.usd_market_cap ?? 0) < DEV_PRIORS.drewBuyersAth;
  const dumped = drew && soldOut && (pnl ?? 0) > 0 && dead;
  return {
    mint: c.mint, name: c.name ?? null, symbol: c.symbol ?? null, created: Math.floor(c.created_timestamp / 1000), settled,
    graduated: !!c.complete, mcap_usd: c.usd_market_cap ?? null, ath_usd: c.ath_market_cap ?? null, vs_ath: vsAth,
    drew_buyers: drew, dev_bought: bought, dev_sold_frac: soldFrac, dev_pnl_usd: pnl, dumped, block0_others_pct: null, bundled: null,
  };
}

export interface DevReport {
  wallet: string;
  model: string;
  computed_at: number;
  launches: number;
  /** We read at most 5 pages (350 launches); a capped dev has more. */
  capped: boolean;
  /** Launches actually read: the base of `graduated` (rules.launchBase). Absent on reports stored before 2026-10-21. */
  read?: number;
  settled: number;
  /** Graduated launches among every launch read (not just settled ones). */
  graduated: number;
  /** Settled launches that drew buyers (the ship axis). Absent on v1 reports. */
  drew?: number;
  dumps: number;
  /** Settled launches that drew buyers and where the dev held a bag (the dump axis's denominator). */
  bought: number;
  bundles: number;
  /** Launches the launch check covered (the bundle axis's denominator). */
  checked: number;
  /** Why this dev has no letter, when it hasn't (then `trust` is null). Absent on reports before dev-v3. */
  standing?: DevStanding | null;
  /** null when the dev isn't graded: see `standing`. */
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

export interface DevStanding {
  kind: "launchpad" | "factory" | "service" | "too_few";
  /** A short label for chips and tabs. */
  label: string;
  /** One plain sentence: what we saw and why there's no letter. */
  text: string;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/**
 * Dev karma sits on the shared scale by anchors on the shrunk dump rate (DEV_PRIORS.dumpAnchors): sold into buyers on
 * ≤20% of launches that had them is S, ≤40% A, ≤60% B, ≤80% C, ≤93% D, more is F. Since dev-v4 a dump includes a
 * profitable sell-out on a coin that then went nowhere, and the dev norm is ~82%: most pump.fun devs do it nearly every
 * time, so the letter is absolute, not relative to them. Bundling at the norm is folded into every anchor.
 */
const rawAt = (d: number) => {
  const { bundle, weights } = DEV_PRIORS;
  return 100 * (1 - clamp01(d)) ** weights.dumpExp * (1 - bundle.p) ** weights.bundleExp;
};
/** dev-v4: anchors are dump rates, not multiples of a norm that is itself ~82% (DEV_PRIORS.dumpAnchors). */
function onSharedScale(raw: number): number {
  const g = SCORING.trustGrades;
  const pts: Array<[number, number]> = [
    [0, 0],
    [rawAt(DEV_PRIORS.dumpAnchors.D), g.D],
    [rawAt(DEV_PRIORS.dumpAnchors.C), g.C],
    [rawAt(DEV_PRIORS.dumpAnchors.B), g.B],
    [rawAt(DEV_PRIORS.dumpAnchors.A), g.A],
    [rawAt(DEV_PRIORS.dumpAnchors.S), g.S],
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

const ORDER: Grade[] = ["S", "A", "B", "C", "D", "F"];
const worse = (a: Grade, b: Grade): Grade => (ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b);

/**
 * Whether this wallet's launches are one person's record with enough in it to grade. Null means grade it.
 * `launches` is pump.fun's exact total; `read`/`migrated` the sample Karma read (rules.launchBase).
 */
export function devStanding(m: { launches: number; read: number; migrated: number; settled: number; drew: number; bought: number }): DevStanding | null {
  const P = DEV_PRIORS;
  const n = m.launches.toLocaleString("en-US");
  if (m.launches >= P.launchpad.minLaunches && m.read && m.migrated / m.read >= P.launchpad.migrated) {
    return { kind: "launchpad", label: "launchpad", text: `${m.migrated} of ${m.read} launches checked migrated: a launchpad, not one person's record. Not graded.` };
  }
  const sx = shrink(m.settled ? m.drew / m.settled : P.ship.p, m.settled, P.ship) / P.ship.p;
  if (m.settled >= P.factory.minSettled && sx < P.factory.belowNorm) {
    return {
      kind: "factory",
      label: "launch factory",
      text: m.drew
        ? `Launch factory: only ${m.drew} of ${m.settled} launches drew buyers. Not graded: a record almost nobody bought proves nothing.`
        : `Launch factory: none of ${m.settled} launches drew buyers. Not graded: nobody bought, so there was nobody to sell into.`,
    };
  }
  if (m.launches >= P.serviceLaunches) {
    return { kind: "service", label: "launch service", text: `${n} launches: a deploy service or a bot, not one person's record. Not graded.` };
  }
  if (m.bought < P.minJudged) {
    return {
      kind: "too_few",
      label: "too few to judge",
      text: m.settled
        ? `${m.drew} of ${m.settled} launches drew buyers, ${m.bought} with the dev holding a bag. Too few to judge: a grade needs ${P.minJudged}.`
        : "Launches too fresh to judge yet.",
    };
  }
  return null;
}

/** The letter, for a dev devStanding says to grade. */
export function devTrust(m: { dumps: number; bought: number; bundles: number; checked: number; graduated: number; settled: number; drew: number }): DevReport["trust"] {
  if (!m.bought) return null;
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
  const grade = breached ? worse(raw, f.cappedGrade) : raw;

  const noise = (P.dump.p * (1 - P.dump.p)) / Math.max(m.bought, 1);
  const evidence = m.bought ? P.dump.tau ** 2 / (P.dump.tau ** 2 + noise) : 0;
  const dx = d / P.dump.p;
  const bx = b / P.bundle.p;
  const drewLine = `${m.drew} of ${m.settled} launches drew buyers`;
  // The dump norm is ~82%, so the words follow the letter's anchors, not multiples of the norm.
  const A = P.dumpAnchors;
  const verdict =
    d > A.C
      ? `Sold out at a profit on ${m.dumps} of ${m.bought} launches that had buyers, and the coin died after.`
      : bx >= 1.5
        ? `${plural(m.bundles, "launch", "launches")} of ${m.checked} checked had insiders holding ≥${P.bundleShare}% out of the creation block.`
        : d <= A.B
          ? `${drewLine}; sold into ${m.dumps} of ${m.bought} held. Most devs do it about 4 times in 5.`
          : `${drewLine}; sold into ${m.dumps} of ${m.bought} held, ${plural(m.bundles, "bundled", "bundled")} of ${m.checked} checked.`;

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
  const got = await creatorCoins(wallet, pumpFetch, MAX_LAUNCH_PAGES, cache);
  if (!got) throw new Error("pump.fun creator list unavailable");
  const coins = got.coins as PumpCoin[];
  if (!coins.length) return null;

  // The dev's bag on every settled launch: a profitable sell-out under drewBuyersAth still means buyers paid the dev.
  const settledCoins = coins.filter((c) => !!c.created_timestamp && nowMs - c.created_timestamp >= DAY_MS);
  const pos = new Map<string, PumpPos>();
  // With the key on, the dev's book comes from the chain only (chosen while API data was kept 24h at most; API data
  // is kept since 3 Nov 2026, so the API positions could come back here).
  for (let i = 0; !pumpApiOn() && i < settledCoins.length; i += 40) {
    const qs = settledCoins.slice(i, i + 40).map((c) => `mints=${c.mint}`).join("&");
    const r = await pumpJson<{ positions?: PumpPos[] }>(`https://frontend-api-v3.pump.fun/user-positions/${wallet}?${qs}&updatesLimit=0`);
    for (const p of r?.positions ?? []) pos.set(p.coinMint, p);
  }
  // pump.fun's positions refused (Cloudflare since 22 Oct 2026): the dev's own book on each launch, rebuilt from its
  // on-chain trades back to the oldest settled launch (the durable wtrades log, so a re-score reads only what's new).
  if (!pos.size && settledCoins.length) {
    const since = Math.floor(Math.min(...settledCoins.map((c) => c.created_timestamp)) / 1000);
    const want = new Set(settledCoins.map((c) => c.mint));
    const trades = await fetchWalletTrades(wallet, since, undefined, cache).catch(() => null);
    for (const [m, p] of trades ? positionsFromTrades(trades.filter((t) => want.has(t.mint))) : []) {
      pos.set(m, { coinMint: m, isExited: p.isExited, amountHeld: p.amountHeld, amountBought: p.amountBought, pnlUsd: p.realizedPnlUsd, realizedPnlUsd: p.realizedPnlUsd });
    }
  }
  const launches = coins.map((c) => classifyLaunch(c, pos.get(c.mint), nowMs)).sort((a, b) => b.created - a.created);

  // Bundle axis: the launch check on the latest few launches. Unlike dumping, bundling is decided in the creation
  // block, so a launch counts here once its 2-minute exit window has closed, not after a day.
  const toCheck = launches.filter((l) => l.created > 0 && nowMs / 1000 - l.created >= BUNDLE_SETTLE_S).slice(0, DEV_PRIORS.bundleChecks);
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
    drew: settled.filter((l) => l.drew_buyers).length,
    dumps: settled.filter((l) => l.dumped).length,
    bought: settled.filter((l) => l.drew_buyers && l.dev_bought).length,
    bundles: checked.filter((l) => l.bundled).length,
    checked: checked.length,
  };
  const standing = devStanding({ launches: got.total, read: coins.length, migrated: launches.filter((l) => l.graduated).length, ...counts });
  return {
    wallet, model: MODEL, computed_at: Math.floor(nowMs / 1000), launches: got.total, capped: got.total > coins.length, read: coins.length,
    // Graduations shown over every launch, so the count matches the launches it sits beside ("4 of 71"); the trust
    // grade keeps its settled-only rate. Settled-only here read "2 of 71" beside a coin card's "4 of 71 migrated".
    ...counts, graduated: launches.filter((l) => l.graduated).length, standing, trust: standing ? null : devTrust(counts), recent: launches.slice(0, 12),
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
