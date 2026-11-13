import { GRADE_TITLES, SCORING, TRUST_PRIORS, TRUST_TRADER, TRUST_V5, type ScoringConfig, type TrustPrior } from "../scoring.config";

/** The v5 shape's numbers: callers (TRUST_V5) or traders graded on their own buys (TRUST_TRADER). */
type TrustSet = Omit<typeof TRUST_V5, "version" | "corpus" | "sold" | "bad" | "win" | "quiet"> & { sold: TrustPrior & { reliability: number }; bad: TrustPrior & { reliability: number }; win: TrustPrior & { reliability: number } };
import type { Confidence, Grade, Label, TokenResult, WalletScore } from "../types";

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** §5.4: the wallet took profit, meaningfully exited, and the price then fell hard on whoever still held. */
export function isDump(r: TokenResult, cfg: ScoringConfig): boolean {
  return (
    r.wallet_roi !== null &&
    r.wallet_roi > cfg.dump.minWalletRoi &&
    r.fraction_sold !== null &&
    r.fraction_sold >= cfg.dump.minFractionSold &&
    r.drawdown_after_exit !== null &&
    r.drawdown_after_exit <= cfg.dump.maxDrawdownAfterExit
  );
}

/** §5.5, first match wins. Only call on tokens with a copy_return_24h. */
export function labelFor(r: TokenResult, cfg: ScoringConfig): Label {
  if (r.max_drop_from_peak_24h !== null && r.max_drop_from_peak_24h <= cfg.rug.dropFromPeak) return "RUG";
  if (isDump(r, cfg)) return "DUMP";
  const ret = r.copy_return_24h ?? 0;
  if (ret >= cfg.win.minCopyReturn24h || (r.copy_peak_multiple ?? 0) >= cfg.win.minPeakMultiple) return "WIN";
  if (ret < cfg.loss.maxCopyReturn24h) return "LOSS";
  return "NEUTRAL";
}

export interface GradeInputs {
  hitRate: number;
  medianCopyReturn: number;
  dumpRate: number;
  rugRate: number;
  walletPnlSol: number;
}

/** §5.7. Dump and rug rates cap the grade no matter how profitable the wallet itself was. */
export function gradeFor(m: GradeInputs, cfg: ScoringConfig): Grade {
  const { F, D, S, A, B } = cfg.grades;
  if (m.rugRate >= F.minRugRate || m.dumpRate >= F.minDumpRate) return "F";
  if (m.dumpRate >= D.minDumpRate || (m.walletPnlSol > 0 && m.medianCopyReturn <= D.profitableMaxMedian)) return "D";
  if (m.hitRate >= S.minHitRate && m.medianCopyReturn >= S.minMedian && m.dumpRate <= S.maxDumpRate && m.rugRate <= S.maxRugRate)
    return "S";
  if (m.hitRate >= A.minHitRate && m.medianCopyReturn >= A.minMedian && m.dumpRate <= A.maxDumpRate && m.rugRate <= A.maxRugRate)
    return "A";
  if (m.hitRate >= B.minHitRate && m.dumpRate <= B.maxDumpRate) return "B";
  // The PRD's C band is hit rate 25–35%; hit rates under 25% with no dump/rug problem land here too
  return "C";
}

/**
 * Karma score, 0–10 (higher = safer to follow). Dumps weighted heaviest — profiting by
 * dumping on followers is the cardinal sin. v1 weights; calibrate against the full
 * population distribution before locking. Returns null for wallets below the sample floor.
 */
export function karmaScore(m: { hitRate: number; median: number; dumpRate: number; rugRate: number }): number {
  const raw = 5 + 3 * (m.hitRate - 0.3) + 2 * Math.max(-1, Math.min(1, m.median)) - 4 * m.dumpRate - 3 * m.rugRate;
  return Math.round(Math.max(0, Math.min(10, raw)) * 10) / 10;
}

// ── Opportunity model (v2) ──────────────────────────────────────────────────────
// Two independent axes instead of the naive buy-and-hold-24h read:
//   OPPORTUNITY — did the call give a reachable shot? (peak multiple within 24h)
//   INTEGRITY   — did the caller dump on followers? (caller exited into the collapse)
// A call can be a great opportunity AND a dump ("good pick, bad hands"); the two are
// tracked separately so the score rewards signal and punishes front-running.

/** Peak-reachable opportunity label for a follower with any exit discipline. */
export function opportunityLabel(peakMultiple: number | null): "WIN" | "NEUTRAL" | "LOSS" {
  if (peakMultiple === null) return "NEUTRAL";
  if (peakMultiple >= 2) return "WIN";      // a 2x+ was on the table within 24h
  if (peakMultiple < 1) return "LOSS";      // never even recovered entry — dead on arrival
  return "NEUTRAL";                          // drifted up but no real shot
}

// Three-axis weights. Tune against the full 607 distribution before final launch.
export const KARMA_V2 = { winCeil: 0.6, oppWeight: 0.4, integrityWeight: 0.6, dumpExp: 2, rugExp: 1.5 };

/**
 * Opportunity-model karma, 0–10, over three axes:
 *   OPPORTUNITY — winRate = fraction of calls that reached 2x within 24h (reward).
 *   INTEGRITY   — two penalties that compound:
 *     dumpRate = caller cashed out into the crash (predatory, weighted heaviest);
 *     rugRate  = the coin collapsed and hurt followers, whoever profited (reckless/complicit).
 * A rugger who exits at a loss on his visible wallet (extracting via dev supply or another
 * wallet) can't hide behind "I lost too" — the rug still tanks the score, because a follower
 * gets wrecked when the coin rugs regardless of who pocketed it.
 */
export function karmaOpportunity(m: { winRate: number; dumpRate: number; rugRate: number }): number {
  const clamp = (x: number) => Math.max(0, Math.min(1, x));
  const opp = Math.min(m.winRate / KARMA_V2.winCeil, 1);
  const integrity = Math.pow(1 - clamp(m.dumpRate), KARMA_V2.dumpExp) * Math.pow(1 - clamp(m.rugRate), KARMA_V2.rugExp);
  const k = 10 * (KARMA_V2.oppWeight * opp + KARMA_V2.integrityWeight * integrity);
  return Math.round(Math.max(0, Math.min(10, k)) * 10) / 10;
}

// ── Trust model (v4) ────────────────────────────────────────────────────────────
//
// Integrity and outcome are separate.
//   INTEGRITY  dumps and rugs. These persist (the v3 measurement) and stay the heavy penalties.
//              A coin that first ran to 1.5× is not a scored rug. That fairness rule is unchanged.
//   OUTCOME    did the settled calls lose, and did a 2× show up, each against its corpus rate.
//              The loss rate persists (split-half Spearman-Brown 0.59 on 422 wallets, 2026-10-14).
//              The 2× rate persists less (0.38 on the same split), so it weighs less. A caller
//              at every corpus rate gets an outcome factor of 1: the old market-rate anchor holds.
//              Typical return is shown and not scored. The corpus median is already a large loss,
//              so a string of small losses can look "better than average" while almost every call lost.
//
//   SHRINKAGE  same empirical-Bayes pull as v3, now on four rates. A thin record falls back to
//              the corpus rate in proportion to how thin it is. The karma band is the delta-method
//              width of that posterior, so a short sample stays visibly uncertain.

/** The coin collapsed ≥80% from its 24h peak: followers got wrecked, whoever pocketed it. */
export function isRugged(t: { rugged?: boolean; label?: string | null; max_drop_from_peak_24h?: number | null }): boolean {
  if (t.rugged !== undefined) return t.rugged;
  if (t.label === "RUG") return true;
  return t.max_drop_from_peak_24h != null && t.max_drop_from_peak_24h <= SCORING.rug.dropFromPeak;
}

/** The caller took profit, meaningfully exited, and the price then fell hard on whoever held. */
export function isDumped(t: { dumped?: boolean; label?: string | null }): boolean {
  return t.dumped !== undefined ? t.dumped : t.label === "DUMP";
}

/**
 * Provisional read for a call that has not settled yet.
 *
 * A call needs 24h of history before it can be scored, but memecoins are decided in minutes,
 * so a board that stays silent for a day is useless exactly when it matters most. This gives a
 * fast read off the 1h price, with one hard rule: it is DISPLAYED, NEVER SCORED.
 *
 * That rule is not caution, it is arithmetic. The priors (p, tau) and every threshold were
 * calibrated on settled 24h outcomes, and we measured what a 1h signal is worth: split-half
 * reliability 0.40 against the 24h definition's 0.53, agreeing with the settled verdict only
 * 58% of the time. At one hour a coin that is dipping and a coin that is dead look identical.
 * Feeding that into the same number would quietly degrade the one thing Karma sells.
 *
 * So the call shows up within the hour wearing a PROVISIONAL mark, and the re-score upgrades
 * it to the real verdict once 24h closes.
 */
export type ProvisionalRead = "collapsing" | "running" | "flat" | null;

export function provisionalRead(t: {
  status?: string;
  entry_time?: number | null;
  price_1h?: number | null;
  copy_entry_price?: number | null;
  entry_price?: number | null;
}, now: number): { read: ProvisionalRead; ageHours: number } | null {
  if (t.status !== "incomplete" || !t.entry_time) return null;
  const age = now - t.entry_time;
  // Younger than an hour there is no 1h price yet; past the settle window it is not provisional,
  // it is simply waiting on a re-score, and saying "provisional" there would be a lie.
  if (age < 3600 || age >= SCORING.settleSeconds) return null;
  const entry = t.copy_entry_price ?? t.entry_price;
  if (!entry || !t.price_1h) return null;
  const ret = t.price_1h / entry - 1;
  return { read: ret <= -0.5 ? "collapsing" : ret >= 1 ? "running" : "flat", ageHours: age / 3600 };
}

/** A 2× was reachable within 24h. Counted in the outcome term, at a lower weight than losses. */
export function hadTwoXShot(t: { copy_peak_multiple?: number | null }): boolean {
  return (t.copy_peak_multiple ?? 0) >= SCORING.win.minPeakMultiple;
}

/**
 * The call went quiet: nobody traded after it. The price at 1h equals the price at 24h and it never
 * rose 5% past the call. Followers didn't lose much on paper, but nothing happened: a miss, not a hold.
 * Measured 2026-10-15: 658 of 4,116 NEUTRAL calls in the corpus.
 */
export function isQuiet(t: { price_1h?: number | null; price_24h?: number | null; copy_peak_multiple?: number | null; label?: string | null }): boolean {
  return t.label !== "WIN" && t.price_1h != null && t.price_1h === t.price_24h && (t.copy_peak_multiple ?? 1) < 1.05;
}

/**
 * v5 money axis: following this call cost you or went nowhere. The coin collapsed with no fair window,
 * the 24h return was negative (and it wasn't a 2×), or the call went quiet. Independent of who sold.
 */
export function isBadForFollower(t: { label?: string | null; rugged?: boolean; max_drop_from_peak_24h?: number | null; copy_peak_multiple?: number | null; copy_return_24h?: number | null; price_1h?: number | null; price_24h?: number | null }): boolean {
  return isRuggedForTrust(t) || isQuiet(t) || (t.label !== "WIN" && (t.copy_return_24h ?? 0) < 0);
}

/**
 * A settled call the card paints as lost: the label is LOSS, and it is not also a dump or a rug.
 * Dumps and rugs already move the integrity term. Counting them again as losses would punish
 * the same call twice.
 */
export function isCallerLoss(t: { label?: string | null; dumped?: boolean; rugged?: boolean; max_drop_from_peak_24h?: number | null }): boolean {
  return t.label === "LOSS" && !isDumped(t) && !isRugged(t);
}

/**
 * The call gave followers a fair exit window: the price reached at least fairWindowMultiple× entry
 * within 24h, so anyone with a shred of exit discipline could have left whole or ahead before any
 * later collapse. A coin that offered this is not scored as a rug against the caller.
 */
export function gaveFairWindow(t: { copy_peak_multiple?: number | null }): boolean {
  return (t.copy_peak_multiple ?? 0) >= SCORING.win.fairWindowMultiple;
}

/**
 * Rug for TRUST-SCORING: the coin collapsed AND never gave a fair exit window. A collapse that
 * first ran to 1.5×+ wrecked only those who held through a real chance to leave, so it does not
 * count against the caller's scored rug RATE. The DISPLAY label (isRugged) is unchanged — receipts
 * still say RUG; only the scored rate uses this.
 */
export function isRuggedForTrust(t: { rugged?: boolean; label?: string | null; max_drop_from_peak_24h?: number | null; copy_peak_multiple?: number | null }): boolean {
  return isRugged(t) && !gaveFairWindow(t);
}

/**
 * Empirical-Bayes shrinkage: blend an observed rate with the population prior, weighted by how
 * much of the observed spread at this sample size is real rather than binomial noise.
 *
 *   w = tau² / (tau² + p(1−p)/n)
 *
 * tau² is the true between-caller variance; p(1−p)/n is the noise in one caller's estimate.
 * When the sample is thin, noise dominates, w → 0, and the estimate falls back to the market
 * average — which is the honest answer, because that is genuinely all we know. When the record
 * is long, w → 1 and the caller's own numbers speak for themselves. At n=10 a rug rate is
 * trusted about half; at n=30, about three quarters.
 */
export function shrink(observed: number, n: number, prior: TrustPrior): number {
  if (n <= 0) return prior.p;
  const noise = (prior.p * (1 - prior.p)) / n;
  const w = prior.tau ** 2 / (prior.tau ** 2 + noise);
  return w * observed + (1 - w) * prior.p;
}

/** Posterior SD of a shrunk rate — the width of what we actually know. Drives the karma band. */
export function posteriorSd(n: number, prior: TrustPrior): number {
  if (n <= 0) return prior.tau;
  return Math.sqrt(1 / (1 / prior.tau ** 2 + n / (prior.p * (1 - prior.p))));
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** Outcome factor. 1 when both rates sit on their priors. Clamped so neither axis can run away. */
function outcomeFactor(winRate: number, lossRate: number): number {
  const { winExp, lossExp, outcomeMin, outcomeMax } = TRUST_PRIORS.weights;
  const ratio =
    (Math.max(winRate, 1e-6) / TRUST_PRIORS.win.p) ** winExp /
    (Math.max(lossRate, 1e-6) / TRUST_PRIORS.loss.p) ** lossExp;
  return Math.min(outcomeMax, Math.max(outcomeMin, ratio));
}

/** The score shape, on already-shrunk rates. Separated so tests can hit it without shrinkage. */
function trustShape(dumpRate: number, rugRate: number, winRate: number, lossRate: number): number {
  const { dumpExp, rugExp } = TRUST_PRIORS.weights;
  const integrity = (1 - clamp01(dumpRate)) ** dumpExp * (1 - clamp01(rugRate)) ** rugExp;
  return 100 * integrity * outcomeFactor(winRate, lossRate);
}

/**
 * Karma, 0–100. Higher = less likely to hurt a follower.
 *
 * Integrity (dumps, rugs) multiplies an outcome factor (settled 2× rate over the loss rate,
 * each shrunk toward its corpus prior). Omit winRate or lossRate and that axis stays on the
 * prior, so a caller at the market's own rates still scores ~42.
 */
export function karmaTrust(m: { dumpRate: number; rugRate: number; n: number; winRate?: number; lossRate?: number }): number {
  const d = shrink(m.dumpRate, m.n, TRUST_PRIORS.dump);
  const r = shrink(m.rugRate, m.n, TRUST_PRIORS.rug);
  const w = shrink(m.winRate ?? TRUST_PRIORS.win.p, m.n, TRUST_PRIORS.win);
  const l = shrink(m.lossRate ?? TRUST_PRIORS.loss.p, m.n, TRUST_PRIORS.loss);
  return Math.round(Math.max(0, Math.min(100, trustShape(d, r, w, l))));
}

/** Grade from the trust score alone, using the frozen absolute cut points. */
export function gradeFromKarma(karma: number): Grade {
  const g = SCORING.trustGrades;
  if (karma >= g.S) return "S";
  if (karma >= g.A) return "A";
  if (karma >= g.B) return "B";
  if (karma >= g.C) return "C";
  if (karma >= g.D) return "D";
  return "F";
}

const GRADE_ORDER: Grade[] = ["S", "A", "B", "C", "D", "F"];

export type GradeFloor = "integrity" | "outcome" | "wipeout" | "record" | null;

/**
 * The published grade: the karma band, then the floors.
 *
 * Integrity first. A caller who cashes out into the crash well above the market rate is capped
 * at D no matter what the formula produced. Then outcome: a shrunk loss rate at least 3× the
 * corpus cannot wear S, A, or B. Rates passed here must already be shrunk. Omit lossRate and
 * only the integrity floors apply. Floors only cap, they never promote, and integrity wins
 * when both would apply.
 */
export function gradeWithFloor(
  karma: number,
  dumpRate: number,
  rugRate: number,
  lossRate?: number,
): { grade: Grade; floored: boolean; floor: GradeFloor } {
  let grade = gradeFromKarma(karma);
  const cap = (next: Grade, kind: GradeFloor) => {
    if (GRADE_ORDER.indexOf(grade) < GRADE_ORDER.indexOf(next)) grade = next;
    return grade === next ? kind : null;
  };
  const f = SCORING.integrityFloor;
  const integrity = dumpRate / TRUST_PRIORS.dump.p >= f.dumpVsMarket || rugRate / TRUST_PRIORS.rug.p >= f.rugVsMarket;
  let floor: GradeFloor = null;
  if (integrity) floor = cap(f.cappedGrade, "integrity");
  const o = SCORING.outcomeFloor;
  if (floor !== "integrity" && lossRate != null && lossRate / TRUST_PRIORS.loss.p >= o.lossVsMarket) {
    const applied = cap(o.cappedGrade, "outcome");
    if (applied) floor = applied;
  }
  const raw = gradeFromKarma(karma);
  return { grade, floored: grade !== raw, floor: grade !== raw ? floor : null };
}

export interface TrustBreakdown {
  karma: number;
  grade: Grade;
  title: string;
  n: number;
  /** Shrunk rates — what we actually believe about this caller. */
  dump_rate: number;
  rug_rate: number;
  /** Raw observed rates — what the receipts literally show. Both are displayed; they differ. */
  dump_rate_observed: number;
  rug_rate_observed: number;
  /** Rates as a multiple of the market. 1.0 = exactly average. The legible number. */
  dump_vs_market: number;
  rug_vs_market: number;
  /** 95% band on karma from the posterior SDs. A thin record gets a visibly wide band. */
  karma_low: number;
  karma_high: number;
  /** How much of the score is the caller's own record vs the population prior, 0–1. */
  evidence_weight: number;
  confidence: Confidence;
  /** The karma band would have graded higher; a floor capped it. Shown on the card. */
  grade_floored: boolean;
  /** Which floor capped the letter. Null when the formula's own band was published. */
  floor: GradeFloor;
  /** Shrunk settled-loss rate, the raw rate, and the raw rate as a multiple of the corpus. */
  loss_rate: number;
  loss_rate_observed: number;
  loss_vs_market: number;
  /** v5 money axis: shrunk rate of calls that cost the follower or went nowhere, raw rate, and vs the norm. */
  bad_rate: number;
  bad_rate_observed: number;
  bad_vs_market: number;
  /** Calls that went quiet (nobody traded after them). */
  quiet: number;
  /** Shrunk 2× rate and that rate against the corpus. The observed rate stays on `opportunity`. */
  win_rate: number;
  win_vs_market: number;
  /** Median settled copy return. Shown, not scored. Null when no return was measured. */
  typical_return: number | null;
  /** Observed 2× rate, for the card bar. The shrunk rate is `win_rate` and it does move karma. */
  opportunity: { two_x_rate: number; vs_market: number; reliability: number };
  verdict: string;
}

/**
 * Everything the card needs, in one object: integrity, outcome, the band around the score,
 * and a verdict that says those two things separately.
 *
 * `losses` omitted means "not measured", and the loss rate stays on the prior. Pass 0 when
 * the record really has no settled losses.
 */
// ── Trust model (v5): two axes ─────────────────────────────────────────────────
//
//   HONESTY  did they sell into you (timed, engine/exit.ts). The most persistent trait we measure.
//   MONEY    what following them did to your money: bad calls (no-window collapse, a loss, or the call went
//            quiet) against 2× shots. Rugs live here now: a caller who rode it down with you is a bad picker,
//            not a dumper, and the card says so.
// Neither rescues the other: honesty multiplies money, and selling into followers floors the letter on its own.

/** v5 money factor on shrunk rates: the bad-call rate and the 2× rate, each against the norm. 1 = a typical caller. */
export function moneyFactor(badRate: number, winRate: number, T: TrustSet = TRUST_V5): number {
  const { badExp, winExp, moneyMin, moneyMax } = T.weights;
  const bad = T.bad.p / Math.max(badRate, 1e-6);
  const win = Math.max(winRate, 1e-6) / T.win.p;
  return Math.min(moneyMax, Math.max(moneyMin, bad ** badExp * win ** winExp));
}

const anchorOf = (T: TrustSet) => T.normKarma / 100 / (1 - T.sold.p) ** T.weights.soldExp;

/** v5 karma on already-shrunk rates. A caller at every norm scores T.normKarma. */
export function trustShapeV5(soldRate: number, badRate: number, winRate: number, T: TrustSet = TRUST_V5): number {
  return 100 * anchorOf(T) * (1 - clamp01(soldRate)) ** T.weights.soldExp * moneyFactor(badRate, winRate, T);
}

/**
 * Letter from v5 karma, gated so each letter means what its sentence says: S needs clean honesty and clearly
 * better money, A needs above-norm money, B can't be below the norm on money. Then the floors: honesty (selling
 * into followers), wipeout (no 2× at all), record size.
 */
export function gradeV5(karma: number, soldRate: number, n: number, wins: number, money: number, T: TrustSet = TRUST_V5): { grade: Grade; floored: boolean; floor: GradeFloor } {
  const g = T.grades;
  const gate = T.gates;
  const sx0 = soldRate / T.sold.p;
  let raw: Grade = karma >= g.S ? "S" : karma >= g.A ? "A" : karma >= g.B ? "B" : karma >= g.C ? "C" : karma >= g.D ? "D" : "F";
  if (raw === "S" && !(sx0 <= gate.S.soldMax && money >= gate.S.moneyMin)) raw = "A";
  if (raw === "A" && !(money >= gate.A.moneyMin)) raw = "B";
  if (raw === "B" && !(money >= gate.B.moneyMin)) raw = "C";
  let grade = raw;
  let floor: GradeFloor = null;
  const cap = (next: Grade, kind: GradeFloor) => {
    if (GRADE_ORDER.indexOf(grade) < GRADE_ORDER.indexOf(next)) {
      grade = next;
      floor = kind;
    }
  };
  const sx = soldRate / T.sold.p;
  if (sx >= T.soldFloor.f) cap("F", "integrity");
  else if (sx >= T.soldFloor.d) cap("D", "integrity");
  if (wins === 0 && n >= T.wipeoutCalls) cap("C", "wipeout");
  if (n < T.minCalls.A) cap("B", "record");
  else if (n < T.minCalls.S) cap("A", "record");
  return { grade, floored: grade !== raw, floor };
}

export function trustBreakdown(m: {
  dumps: number;
  rugs: number;
  twoX: number;
  losses?: number;
  /** v5 money axis: calls that cost the follower or went nowhere. Omitted = on the prior. */
  bads?: number;
  quiet?: number;
  n: number;
  returns?: number[];
  /** Graded on their own trades (apes, Fomo): trader priors and trader words. */
  trader?: boolean;
}): TrustBreakdown {
  const { n } = m;
  const T: TrustSet = m.trader ? TRUST_TRADER : TRUST_V5;
  const obs = (k: number | undefined, p: number) => (k == null || !n ? p : k / n);
  const sObs = obs(m.dumps, T.sold.p);
  const rObs = obs(m.rugs, TRUST_PRIORS.rug.p);
  const wObs = obs(m.twoX, T.win.p);
  const lObs = obs(m.losses, TRUST_PRIORS.loss.p);
  const bObs = obs(m.bads, T.bad.p);

  const s = shrink(sObs, n, T.sold);
  const b = shrink(bObs, n, T.bad);
  const w = shrink(wObs, n, T.win);
  const r = shrink(rObs, n, TRUST_PRIORS.rug);
  const l = shrink(lObs, n, TRUST_PRIORS.loss);
  const karma = Math.round(Math.max(0, Math.min(100, trustShapeV5(s, b, w, T))));

  // Band by the delta method on the three scored rates (see v4 note: not a joint corner).
  const sd = (p: TrustPrior) => posteriorSd(n, p);
  const slope = (at: number, dev: number, vary: (x: number) => number) => {
    const eps = Math.max(Math.abs(dev) * 0.5, 1e-4);
    return (vary(at + eps) - vary(at - eps)) / (2 * eps);
  };
  const sdK = Math.hypot(
    slope(s, sd(T.sold), (x) => trustShapeV5(x, b, w, T)) * sd(T.sold),
    slope(b, sd(T.bad), (x) => trustShapeV5(s, x, w, T)) * sd(T.bad),
    slope(w, sd(T.win), (x) => trustShapeV5(s, b, x, T)) * sd(T.win),
  );
  const noise = (T.sold.p * (1 - T.sold.p)) / Math.max(n, 1);
  const evidence = n ? T.sold.tau ** 2 / (T.sold.tau ** 2 + noise) : 0;
  const { grade, floored, floor } = gradeV5(karma, s, n, m.twoX, moneyFactor(b, w, T), T);
  return {
    karma,
    grade,
    title: GRADE_TITLES[grade],
    grade_floored: floored,
    floor,
    n,
    dump_rate: s,
    rug_rate: r,
    dump_rate_observed: sObs,
    rug_rate_observed: rObs,
    dump_vs_market: s / T.sold.p,
    rug_vs_market: r / TRUST_PRIORS.rug.p,
    loss_rate: l,
    loss_rate_observed: lObs,
    loss_vs_market: l / TRUST_PRIORS.loss.p,
    bad_rate: b,
    bad_rate_observed: bObs,
    bad_vs_market: b / T.bad.p,
    quiet: m.quiet ?? 0,
    win_rate: w,
    win_vs_market: w / T.win.p,
    typical_return: median(m.returns ?? []),
    karma_low: Math.round(Math.max(0, karma - 1.96 * sdK)),
    karma_high: Math.round(Math.min(100, karma + 1.96 * sdK)),
    evidence_weight: evidence,
    confidence: evidence >= 0.7 ? "high" : evidence >= 0.45 ? "medium" : "low",
    opportunity: { two_x_rate: wObs, vs_market: wObs / T.win.p, reliability: T.win.reliability },
    verdict: verdictV5({ sold: m.dumps, bads: m.bads, rugs: m.rugs, quiet: m.quiet ?? 0, wins: m.twoX, n, sx: s / T.sold.p, bx: b / T.bad.p, grade, trader: !!m.trader, T }),
  };
}

/** One plain sentence per letter, honesty first, then what following them did to your money. Counts, no multiples. */
function verdictV5(m: { sold: number; bads?: number; rugs: number; quiet: number; wins: number; n: number; sx: number; bx: number; grade: Grade; trader?: boolean; T?: TrustSet }): string {
  const { sold, rugs, quiet, wins, n, sx } = m;
  const T = m.T ?? TRUST_V5;
  if (!n) return "No settled calls on record. Nothing to read.";
  const bads = m.bads ?? 0;
  const honesty =
    sx >= T.soldFloor.d
      ? `Sold into you on ${sold} of ${n} calls.`
      : sold === 0
        ? `Never sold into you in ${n} calls.`
        : sx <= 0.6
          ? `Rarely sold into you: ${sold} of ${n} calls.`
          : `Sold into you on ${sold} of ${n} calls, about the norm.`;
  if (m.trader) {
    const bads = m.bads ?? 0;
    const flips =
      sx >= T.soldFloor.d
        ? `Flipped into their copiers on ${sold} of ${n} buys.`
        : sold === 0
          ? `Never flipped into their copiers in ${n} buys.`
          : `Flipped into their copiers on ${sold} of ${n} buys.`;
    return `${flips} Copying them in and out lost money on ${bads} of ${n}${wins ? `, made 1.5× or more on ${wins}` : ", never made 1.5×"}.`;
  }
  const money =
    wins === 0
      ? `None of ${n} could have doubled${rugs ? `, ${rugs} died` : ""}${quiet ? `, ${quiet} went quiet` : ""}.`
      : `${bads} of ${n} cost followers money, ${wins} could have doubled.`;
  return `${honesty} ${money}`;
}

/** A record graded on the wallet's own trades: most settled rows carry an in-and-out copy return. */
export function isTraderRecord(toks: Array<{ trade_copy?: number | null }>): boolean {
  const k = toks.filter((t) => t.trade_copy != null).length;
  return k >= SCORING.minCallsToScore && k >= toks.length / 2;
}

type TrustToken = {
  trade_copy?: number | null;
  caller_exit?: { act: string } | null;
  linked_exit?: { act: string } | null;
  mint: string;
  status: string;
  entry_time?: number | null;
  label?: string | null;
  dumped?: boolean;
  rugged?: boolean;
  max_drop_from_peak_24h?: number | null;
  copy_peak_multiple?: number | null;
  copy_return_24h?: number | null;
  price_1h?: number | null;
  price_24h?: number | null;
};

function dedupeScored<T extends { mint: string; entry_time?: number | null }>(toks: T[]): T[] {
  const m = new Map<string, T>();
  for (const t of toks) {
    const prev = m.get(t.mint);
    if (!prev || (t.entry_time ?? 0) < (prev.entry_time ?? 0)) m.set(t.mint, t);
  }
  return [...m.values()];
}

/** The grade for a wallet's own tokens. Null below the call floor. Same counts the card uses. */
export function scoredTrust(tokens: TrustToken[]): TrustBreakdown | null {
  const toks = dedupeScored(tokens.filter((t) => t.status === "scored"));
  if (toks.length < SCORING.minCallsToScore) return null;
  // Traders (graded on their own buys): the money axis is what copying them in and out did.
  if (isTraderRecord(toks)) {
    const tr = toks.filter((t) => t.trade_copy != null);
    return trustBreakdown({
      trader: true,
      dumps: tr.filter((t) => t.linked_exit?.act === "sold_into" || (t.caller_exit ? t.caller_exit.act === "sold_into" : isDumped(t))).length,
      rugs: 0,
      twoX: tr.filter((t) => t.trade_copy! >= TRUST_TRADER.winMultiple).length,
      bads: tr.filter((t) => t.trade_copy! < 1).length,
      n: tr.length,
      returns: tr.map((t) => t.trade_copy! - 1),
    });
  }
  return trustBreakdown({
    dumps: toks.filter(isDumped).length,
    rugs: toks.filter(isRuggedForTrust).length,
    twoX: toks.filter(hadTwoXShot).length,
    losses: toks.filter(isCallerLoss).length,
    bads: toks.filter(isBadForFollower).length,
    quiet: toks.filter(isQuiet).length,
    n: toks.length,
    returns: toks.map((t) => t.copy_return_24h).filter((x): x is number => typeof x === "number"),
  });
}

function verdictFor(n: number, wins: number, dumps: number, rugs: number): string {
  if (n === 0) return "No scorable trades in the lookback window.";
  if (dumps > 0) return `Dumped on holders in ${dumps} of ${n} tokens.`;
  if (rugs > 0) return `Followers got rugged in ${rugs} of ${n} tokens.`;
  return `Copying their buys won ${wins} of ${n} times.`;
}

/** Longest run of consecutive WINs in entry order. */
function longestWinStreak(scored: TokenResult[]): number {
  const ordered = [...scored].sort((a, b) => (a.entry_time ?? 0) - (b.entry_time ?? 0));
  let best = 0;
  let run = 0;
  for (const t of ordered) {
    run = t.label === "WIN" ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
}

export function aggregate(wallet: string, tokens: TokenResult[], pending: number, cfg: ScoringConfig, now: number): WalletScore {
  const scored = tokens.filter((t) => t.status === "scored");
  const n = scored.length;
  const count = (l: Label) => scored.filter((t) => t.label === l).length;
  const [wins, losses, dumps, rugs, neutrals] = (["WIN", "LOSS", "DUMP", "RUG", "NEUTRAL"] as const).map(count);
  // Some scored tokens (pump.fun upside-only WINs) have a known peak but an unmeasured
  // 24h return — exclude their nulls from the median rather than coercing them to 0.
  const medianCopy = median(scored.map((t) => t.copy_return_24h).filter((x): x is number => x !== null));
  const pnl = scored.reduce((sum, t) => sum + (t.wallet_realized_pnl_sol ?? 0), 0);

  // Live-activity view: any status counts — a position too fresh to score is exactly the one worth flagging
  const active = tokens.filter((t) => t.last_trade_time !== null && now - t.last_trade_time <= cfg.activeWindowSeconds);
  const selling = active.filter((t) => t.last_trade_side === "sell");

  // The anti-DUMP: still in the position well past entry, most of the bag unsold, and it isn't a dead RUG bag
  const diamonds = tokens.filter(
    (t) =>
      t.position_open &&
      t.label !== "RUG" &&
      t.entry_time !== null &&
      now - t.entry_time >= cfg.diamondMinHoldSeconds &&
      (t.fraction_sold ?? 0) < cfg.diamondMaxFractionSold,
  );

  const unproven = n < cfg.unprovenMinTokens;
  const grade = unproven
    ? null
    : gradeFor({ hitRate: wins / n, medianCopyReturn: medianCopy ?? 0, dumpRate: dumps / n, rugRate: rugs / n, walletPnlSol: pnl }, cfg);

  const coverage = tokens.length ? n / tokens.length : 0;
  const confidence: Confidence =
    n >= 25 && coverage >= 0.8 ? "high" : n >= cfg.unprovenMinTokens && coverage >= 0.6 ? "medium" : "low";

  return {
    wallet,
    n_tokens: n,
    wins,
    losses,
    dumps,
    rugs,
    neutrals,
    follower_hit_rate: n ? wins / n : null,
    median_copy_return: medianCopy,
    dump_rate: n ? dumps / n : null,
    rug_rate: n ? rugs / n : null,
    wallet_realized_pnl_sol: pnl,
    longest_win_streak: longestWinStreak(scored),
    open_positions: tokens.filter((t) => t.position_open).length,
    active_now: active.map((t) => t.mint),
    selling_now: selling.map((t) => t.mint),
    diamond_hands: diamonds.map((t) => t.mint),
    unproven,
    karma_score: unproven
      ? null
      : karmaScore({ hitRate: wins / n, median: medianCopy ?? 0, dumpRate: dumps / n, rugRate: rugs / n }),
    grade,
    title: grade ? GRADE_TITLES[grade] : null,
    confidence,
    verdict: verdictFor(n, wins, dumps, rugs),
    coverage: {
      scored: n,
      incomplete: tokens.filter((t) => t.status === "incomplete").length,
      no_price_data: tokens.filter((t) => t.status === "no_price_data").length,
      pending,
    },
  };
}

/**
 * The launches a graduated (or alive) count covers. pump.fun hands back only a sample of a big dev's coins, in no fixed
 * order (100 on a coin scan, 5 pages on a dev page), and the count is taken over that sample: over every launch, a
 * launchpad migrating 95% of 5,000 coins would read as 2%, and the count drifted as new launches reshuffled the sample
 * (a 624-launch dev went 25, 24, 23 graduated). `read` is the sample size; a stored record without it and with
 * `capped` set gives null (the count is then only a floor).
 */
export function launchBase(launches: number, capped: boolean | undefined, read?: number | null): number | null {
  if (read != null && read > 0) return Math.min(read, launches);
  return capped ? null : launches;
}

/** "23 graduated", "23 of the 100 Karma checked graduated", or "at least 23 graduated" when the sample size is unknown. */
export function graduatedPhrase(dev: { launches: number; graduated: number | null; launches_capped?: boolean; launches_read?: number | null }): string {
  const g = dev.graduated ?? 0;
  const base = launchBase(dev.launches, dev.launches_capped, dev.launches_read);
  if (base === dev.launches) return g ? `${g} graduated` : "none graduated";
  if (base) return g ? `${g} of the ${base} Karma checked graduated` : `none of the ${base} Karma checked graduated`;
  return g ? `at least ${g} graduated` : "none graduated in the coins Karma checked";
}

/**
 * The dev launches coins as a pattern, not a project: 3+ launches with none graduated, or a launch factory
 * (devFactoryLaunches+ launches, whatever graduated). A launchpad that migrates nearly everything is neither.
 */
export function launchPattern(
  dev: { launches: number | null; graduated: number | null; launches_capped?: boolean; launches_read?: number | null } | null | undefined,
  cfg: ScoringConfig = SCORING,
): "factory" | "serial" | null {
  if (!dev || dev.launches === null) return null;
  const grad = dev.graduated ?? 0;
  const base = launchBase(dev.launches, dev.launches_capped, dev.launches_read) ?? dev.launches;
  if (dev.launches >= 20 && grad / base >= 0.85) return null; // a launchpad (isPlatformDeployer)
  if (dev.launches >= cfg.coin.devFactoryLaunches) return "factory";
  return dev.launches >= 3 && grad === 0 ? "serial" : null;
}
