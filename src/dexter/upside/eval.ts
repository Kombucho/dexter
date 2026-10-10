/**
 * THREE-WAY EVALUATION. Rules/model, Jev, and hold are scored on the same candidates.
 * A skip is 0 in the per-candidate mean and is left out of the per-trade mean.
 * Confidence intervals are paired bootstrap differences. The primary is PROVEN only
 * when its interval against both baselines sits above 0, REJECTED when the interval
 * against hold sits below 0, and UNPROVEN otherwise.
 *
 * The paired-bootstrap layout follows the idea in DemidovVladimir/tengu-cluster (MIT).
 * This file is a reimplementation; no source from that project is copied.
 */

import { scorePairs, type Pair } from "../../karma/quant/grade";

export type PolicyName = "rules" | "jev" | "hold";
export type Verdict = "PROVEN" | "REJECTED" | "UNPROVEN";

export interface PolicyOutcome {
  take: boolean;
  /** Probability of the upside event, when the policy has one. */
  p: number | null;
  /** Net return if taken. Ignored when take is false. */
  ret: number | null;
  cost: number | null;
  latencyMs: number | null;
}

export interface EvalCandidate {
  id: string;
  y: 0 | 1;
  endMultiple: number | null;
  /** Ranking score for the rules policy (higher = more upside). Used for AUC. */
  rulesScore: number | null;
  rules: PolicyOutcome;
  jev: PolicyOutcome;
  hold?: PolicyOutcome;
}

export interface Interval {
  mean: number;
  lo: number;
  hi: number;
}

export interface PolicyReport {
  name: PolicyName;
  perCandidateMean: number;
  perTradeMean: number | null;
  takeRate: number;
  takes: number;
  meanCost: number | null;
  meanLatencyMs: number | null;
  brier: number | null;
  bss: number | null;
  calibration: { bucket: string; n: number; predicted: number; actual: number }[] | null;
  auc: number | null;
  medianEndMultiple: number | null;
}

export interface EvalReport {
  n: number;
  primary: PolicyName;
  verdict: Verdict;
  vs: Record<string, Interval>;
  policies: Record<PolicyName, PolicyReport>;
  priceableShare: number | null;
}

/** Top tenth by score. Precision over the slice base rate. Null scores are left out. */
export function topDecile(scores: (number | null)[], ys: (0 | 1)[]): { n: number; precision: number | null; baseRate: number; lift: number | null } {
  const pairs: { s: number; y: 0 | 1 }[] = [];
  scores.forEach((s, i) => {
    if (s === null || !Number.isFinite(s)) return;
    pairs.push({ s, y: ys[i] });
  });
  if (!pairs.length) return { n: 0, precision: null, baseRate: 0, lift: null };
  const baseRate = pairs.filter((p) => p.y === 1).length / pairs.length;
  const k = Math.max(1, Math.ceil(pairs.length / 10));
  const top = [...pairs].sort((a, b) => b.s - a.s || 0).slice(0, k);
  const precision = top.filter((p) => p.y === 1).length / top.length;
  return { n: top.length, precision, baseRate, lift: baseRate > 0 ? precision / baseRate : null };
}

const HOLD: PolicyOutcome = { take: false, p: null, ret: null, cost: null, latencyMs: null };

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pnlOf(p: PolicyOutcome): number {
  if (!p.take || p.ret === null || !Number.isFinite(p.ret)) return 0;
  return p.ret;
}

export function pairedBootstrap(diff: number[], opts: { n?: number; seed?: number; ci?: number }): Interval {
  const n = opts.n ?? 2000;
  const ci = opts.ci ?? 0.95;
  const rng = mulberry32(opts.seed ?? 1);
  const m = diff.length;
  if (!m) return { mean: 0, lo: 0, hi: 0 };
  const mean = diff.reduce((s, x) => s + x, 0) / m;
  const means: number[] = [];
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < m; j++) s += diff[Math.floor(rng() * m)];
    means.push(s / m);
  }
  means.sort((a, b) => a - b);
  const alpha = (1 - ci) / 2;
  const lo = means[Math.min(n - 1, Math.max(0, Math.floor(alpha * n)))];
  const hi = means[Math.min(n - 1, Math.max(0, Math.ceil((1 - alpha) * n) - 1))];
  return { mean, lo, hi };
}

/** Mann-Whitney AUC. Ties count as half. Null when either class is empty. */
export function auc(scores: (number | null)[], ys: (0 | 1)[]): number | null {
  const pos: number[] = [];
  const neg: number[] = [];
  scores.forEach((s, i) => {
    if (s === null || !Number.isFinite(s)) return;
    if (ys[i] === 1) pos.push(s);
    else neg.push(s);
  });
  if (!pos.length || !neg.length) return null;
  let wins = 0;
  for (const p of pos) {
    for (const n of neg) {
      if (p > n) wins += 1;
      else if (p === n) wins += 0.5;
    }
  }
  return wins / (pos.length * neg.length);
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function policyOf(c: EvalCandidate, name: PolicyName): PolicyOutcome {
  if (name === "hold") return c.hold ?? HOLD;
  return c[name];
}

function reportPolicy(name: PolicyName, rows: EvalCandidate[]): PolicyReport {
  const ps = rows.map((r) => policyOf(r, name));
  const pnls = ps.map(pnlOf);
  const takes = ps.filter((p) => p.take && p.ret !== null && Number.isFinite(p.ret));
  const pairs: Pair[] = [];
  rows.forEach((r, i) => {
    const p = ps[i].p;
    if (p === null || !Number.isFinite(p)) return;
    pairs.push({ p: Math.min(1, Math.max(0, p)), y: r.y });
  });
  const scored = scorePairs(pairs);
  const scores = name === "rules" ? rows.map((r) => r.rulesScore) : name === "jev" ? ps.map((p) => p.p) : rows.map(() => null);
  const ends = rows.filter((_, i) => ps[i].take).map((r) => r.endMultiple).filter((x): x is number => x !== null && Number.isFinite(x));
  const costs = takes.map((p) => p.cost).filter((x): x is number => x !== null && Number.isFinite(x));
  const lats = takes.map((p) => p.latencyMs).filter((x): x is number => x !== null && Number.isFinite(x));
  return {
    name,
    perCandidateMean: pnls.reduce((s, x) => s + x, 0) / (pnls.length || 1),
    perTradeMean: takes.length ? takes.reduce((s, p) => s + (p.ret as number), 0) / takes.length : null,
    takeRate: rows.length ? takes.length / rows.length : 0,
    takes: takes.length,
    meanCost: costs.length ? costs.reduce((s, x) => s + x, 0) / costs.length : null,
    meanLatencyMs: lats.length ? lats.reduce((s, x) => s + x, 0) / lats.length : null,
    brier: scored.brier,
    bss: scored.bss,
    calibration: scored.calibration,
    auc: auc(scores, rows.map((r) => r.y)),
    medianEndMultiple: median(ends),
  };
}

/** PROVEN when every baseline interval is above 0. REJECTED when the hold interval is below 0. */
export function verdictOf(against: Record<string, Interval>): Verdict {
  const hold = against.hold;
  if (hold && hold.hi < 0) return "REJECTED";
  const baselines = Object.values(against);
  if (baselines.length >= 2 && baselines.every((v) => v.lo > 0)) return "PROVEN";
  return "UNPROVEN";
}

/**
 * `baselines` are compared in order. The last one must be hold: REJECTED is
 * defined against hold. PROVEN requires every baseline interval's lower bound > 0.
 */
export function evaluate(
  rows: EvalCandidate[],
  opts: { primary?: PolicyName; baselines?: PolicyName[]; bootstrap?: number; seed?: number; ci?: number; priceableShare?: number | null } = {},
): EvalReport {
  const primary = opts.primary ?? "jev";
  const baselines = opts.baselines ?? (primary === "rules" ? (["jev", "hold"] as PolicyName[]) : (["rules", "hold"] as PolicyName[]));
  const primaryPnl = rows.map((r) => pnlOf(policyOf(r, primary)));
  const vs: Record<string, Interval> = {};
  for (const b of baselines) {
    const diff = primaryPnl.map((p, i) => p - pnlOf(policyOf(rows[i], b)));
    vs[b] = pairedBootstrap(diff, { n: opts.bootstrap, seed: opts.seed, ci: opts.ci });
  }
  const policies = {
    rules: reportPolicy("rules", rows),
    jev: reportPolicy("jev", rows),
    hold: reportPolicy("hold", rows),
  };
  return {
    n: rows.length,
    primary,
    verdict: verdictOf(vs),
    vs,
    policies,
    priceableShare: opts.priceableShare ?? null,
  };
}
