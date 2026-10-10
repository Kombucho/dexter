/**
 * JEV QUESTION HYGIENE.
 * One judgment per question. Score questions carry more than two anchors.
 * Jev is handed numbers code already computed; it is not asked to do arithmetic.
 * A Jev probability gates a shadow take only after a calibration check.
 * Live orders are never allowed on this path.
 */

import { scorePairs, type Pair } from "../../karma/quant/grade";
import type { Rubric, RubricQuestion } from "../../karma/quant/types";

const FORBIDDEN_STATE = /^(y|label|outcome|future|path|mfe|mae|end_multiple|barrier_hit|max_runup|max_drawdown)$/i;
const ARITHMETIC_ASK = /\b(calculate|compute|sum up|multiply|divide|arithmetic)\b/i;

export function checkQuestion(name: string, q: RubricQuestion): string[] {
  const errors: string[] = [];
  const marks = q.instructions.split("?").length - 1;
  if (marks > 1) errors.push(`${name}: one judgment per question (${marks} question marks)`);
  if (ARITHMETIC_ASK.test(q.instructions)) errors.push(`${name}: asks Jev to compute a number`);
  if (q.type === "score" && q.criteria.length < 3) errors.push(`${name}: score questions need more than two anchors (found ${q.criteria.length})`);
  if (q.type === "noul" && q.criteria) {
    if (!q.criteria.true || !q.criteria.false) errors.push(`${name}: noul criteria need both anchors`);
  }
  return errors;
}

export function checkRubric(r: Rubric): string[] {
  const errors: string[] = [];
  for (const [name, q] of Object.entries(r.questions)) errors.push(...checkQuestion(name, q));
  for (const [name, t] of Object.entries(r.targets)) {
    if (!r.questions[name]) errors.push(`${name}: target without a question`);
    if (t.kind === "barrier" && r.questions[name]?.type !== "noul") errors.push(`${name}: barrier target must be a single noul`);
  }
  return errors;
}

/** Reject state that smuggles the label or a future path in for Jev to "compute". */
export function checkState(state: unknown, path = ""): string[] {
  if (!state || typeof state !== "object") return [];
  const errors: string[] = [];
  for (const [k, v] of Object.entries(state as Record<string, unknown>)) {
    const here = path ? `${path}.${k}` : k;
    if (FORBIDDEN_STATE.test(k)) errors.push(`${here}: label or future path is not a Jev input`);
    if (v && typeof v === "object") errors.push(...checkState(v, here));
  }
  return errors;
}

export interface CalibrationStats {
  n: number;
  brier: number | null;
  bss: number | null;
  /** Largest |predicted − actual| among buckets with at least `minBucket` rows. Null when none qualify. */
  maxAbsGap: number | null;
}

export function calibrationStats(pairs: Pair[], minBucket = 5): CalibrationStats {
  const g = scorePairs(pairs);
  const gaps = (g.calibration ?? []).filter((b) => b.n >= minBucket).map((b) => Math.abs(b.predicted - b.actual));
  return { n: g.n, brier: g.brier, bss: g.bss, maxAbsGap: gaps.length ? Math.max(...gaps) : null };
}

export function calibrationAllowsGate(c: CalibrationStats, opts: { minN?: number; minBss?: number; maxGap?: number } = {}): boolean {
  const minN = opts.minN ?? 30;
  const minBss = opts.minBss ?? 0;
  const maxGap = opts.maxGap ?? 0.15;
  return c.n >= minN && c.bss !== null && c.bss > minBss && c.maxAbsGap !== null && c.maxAbsGap <= maxGap;
}

/** Live stays closed. A shadow take is allowed only when the calibration check passed. */
export function gateJevAction(calibrated: boolean): { live: false; shadowTake: boolean } {
  return { live: false, shadowTake: calibrated };
}
