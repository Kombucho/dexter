/**
 * Freeze a threshold on validation, confirm it on test, then score rules, Jev, and hold
 * on the test coins. Jev takes nothing unless train+validation calibration clears the gate.
 */

import { evaluate, type EvalCandidate, type EvalReport, type PolicyName, type PolicyOutcome } from "./eval";
import type { Depth } from "./fill";
import { calibrationAllowsGate, calibrationStats, gateJevAction } from "./hygiene";
import { oneSignalPerTrigger, takeReturn, type TradePrint, type UpsideLabel } from "./label";
import { sweepDelays, type SweepPoint } from "./sweep";
import { applyKillSwitch, confirmThreshold, selectThreshold, splitByLaunch, type ThresholdChoice } from "./threshold";

export interface SignalView {
  mint: string;
  trigger: string;
  t0: number;
  launchT: number;
  rulesScore: number | null;
  dumpGate: boolean | null;
  pJev: number | null;
  y: 0 | 1 | null;
  endMultiple: number | null;
  costFrac: number | null;
  priceable: boolean;
  latencyMs: number | null;
  label: UpsideLabel | null;
  trades: TradePrint[];
  depth: Depth | null;
}

export interface PolicyFreeze {
  threshold: number | null;
  choice: ThresholdChoice | null;
  confirmed: boolean;
  testPicks: number;
  testHitRate: number | null;
}

export type JevStatus = "missing" | "uncalibrated" | "ready";

export interface Assembly {
  nTest: number;
  nVal: number;
  nTrain: number;
  rules: PolicyFreeze;
  jev: PolicyFreeze;
  /** missing: no probability on any row. uncalibrated: answers exist and the gate failed. ready: the gate passed. */
  jevStatus: JevStatus;
  jevCalibrated: boolean;
  report: EvalReport;
  sweep: SweepPoint[];
  priceableShare: number;
}

function resolved(r: SignalView): r is SignalView & { y: 0 | 1 } {
  return r.y === 0 || r.y === 1;
}

function freeze(rows: SignalView[], scoreOf: (r: SignalView) => number | null, gateOf: (r: SignalView) => boolean | null, opts: { targetHit: number; minPicks: number }): { choice: ThresholdChoice | null; confirmed: boolean; testPicks: number; testHitRate: number | null; threshold: number | null } {
  const { val, test } = splitByLaunch(rows);
  const toPick = (r: SignalView) => {
    const score = scoreOf(r);
    return score === null ? null : { score, y: r.y as 0 | 1, gate: gateOf(r) };
  };
  const choice = selectThreshold(val.filter(resolved).map(toPick).filter((x): x is NonNullable<typeof x> => x !== null), opts);
  if (!choice) return { choice: null, confirmed: false, testPicks: 0, testHitRate: null, threshold: null };
  const conf = confirmThreshold(test.filter(resolved).map(toPick).filter((x): x is NonNullable<typeof x> => x !== null), choice.threshold, opts);
  return { choice, confirmed: conf.confirmed, testPicks: conf.picks, testHitRate: conf.hitRate, threshold: choice.threshold };
}

function outcome(take: boolean, p: number | null, row: SignalView): PolicyOutcome {
  const filled = take && row.priceable && row.costFrac !== null && row.label !== null;
  return {
    take: filled,
    p,
    ret: filled ? takeReturn(row.label as UpsideLabel, row.costFrac as number) : null,
    cost: filled ? row.costFrac : null,
    latencyMs: row.latencyMs,
  };
}

export function assembleEval(input: SignalView[], opts: { targetHit: number; minPicks: number; primary?: PolicyName; bootstrap?: number; seed?: number }): Assembly {
  const rows = oneSignalPerTrigger(input);
  const split = splitByLaunch(rows);
  const rulesF = freeze(rows, (r) => r.rulesScore, (r) => r.dumpGate, opts);
  const jevF = freeze(rows, (r) => r.pJev, () => null, opts);
  const calPairs = [...split.train, ...split.val]
    .filter((r): r is SignalView & { y: 0 | 1; pJev: number } => resolved(r) && r.pJev !== null)
    .map((r) => ({ p: r.pJev, y: r.y }));
  const calibrated = calibrationAllowsGate(calibrationStats(calPairs));
  const answered = rows.some((r) => r.pJev !== null && Number.isFinite(r.pJev));
  const jevStatus: JevStatus = !answered ? "missing" : calibrated ? "ready" : "uncalibrated";
  const jevGate = gateJevAction(jevStatus === "ready");
  const test = split.test.filter(resolved).sort((a, b) => a.t0 - b.t0);
  const val = split.val.filter(resolved).sort((a, b) => a.t0 - b.t0);

  const selected = (r: SignalView, threshold: number | null, score: number | null, gate: boolean | null, extra = true) =>
    threshold !== null && score !== null && score >= threshold && gate !== false && extra;

  const seed = (threshold: number | null, scoreOf: (r: SignalView) => number | null, gateOf: (r: SignalView) => boolean | null, extra: boolean) =>
    val
      .filter((r) => selected(r, threshold, scoreOf(r), gateOf(r), extra))
      .sort((a, b) => b.t0 - a.t0)
      .map((r) => ({ y: r.y }));

  const rulesRows = test.map((r) => ({
    t0: r.t0,
    y: r.y,
    score: r.rulesScore ?? 0,
    selected: selected(r, rulesF.threshold, r.rulesScore, r.dumpGate),
  }));
  const jevRows = test.map((r) => ({
    t0: r.t0,
    y: r.y,
    score: r.pJev ?? 0,
    selected: selected(r, jevF.threshold, r.pJev, null, jevGate.shadowTake),
  }));
  const rulesWalk = applyKillSwitch(rulesRows, seed(rulesF.threshold, (r) => r.rulesScore, (r) => r.dumpGate, true), opts);
  const jevWalk = applyKillSwitch(jevRows, seed(jevF.threshold, (r) => r.pJev, () => null, jevGate.shadowTake), opts);
  const candidates: EvalCandidate[] = test.map((r, i) => ({
    id: `${r.mint}:${r.trigger}`,
    y: r.y,
    endMultiple: r.endMultiple,
    rulesScore: r.rulesScore,
    rules: outcome(rulesWalk[i].take, null, r),
    jev: outcome(jevWalk[i].take, r.pJev, r),
    hold: { take: false, p: null, ret: null, cost: null, latencyMs: null },
  }));
  const priceableShare = test.length ? test.filter((r) => r.priceable).length / test.length : 0;
  const requested = opts.primary ?? "jev";
  // A missing Jev arm is not a policy that took nothing. Score rules against hold instead.
  const primary = jevStatus === "missing" && requested === "jev" ? "rules" : requested;
  const baselines = jevStatus === "missing" ? (["hold"] as PolicyName[]) : undefined;
  const report = evaluate(candidates, { primary, baselines, bootstrap: opts.bootstrap, seed: opts.seed, priceableShare });
  const sweepSelected = primary === "rules" ? rulesWalk : jevWalk;
  const sweep = sweepDelays(
    test.map((r, i) => ({ t0: r.t0, trades: r.trades, depth: r.depth, selected: sweepSelected[i].selected })),
  );
  return {
    nTest: test.length,
    nVal: split.val.length,
    nTrain: split.train.length,
    rules: { threshold: rulesF.threshold, choice: rulesF.choice, confirmed: rulesF.confirmed, testPicks: rulesF.testPicks, testHitRate: rulesF.testHitRate },
    jev: { threshold: jevF.threshold, choice: jevF.choice, confirmed: jevStatus === "missing" ? false : jevF.confirmed, testPicks: jevF.testPicks, testHitRate: jevF.testHitRate },
    jevStatus,
    jevCalibrated: calibrated,
    report,
    sweep,
    priceableShare,
  };
}
