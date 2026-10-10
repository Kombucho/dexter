import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, median, pnlOf, topDecile, type EvalCandidate, type PolicyOutcome } from "./eval";
import { formatAssembly } from "./pipeline";
import { assembleEval, type SignalView } from "./report";
import type { UpsideLabel } from "./label";

const skip: PolicyOutcome = { take: false, p: null, ret: null, cost: null, latencyMs: null };

function row(id: string, y: 0 | 1, jev: PolicyOutcome, rules: PolicyOutcome = skip, end = 1): EvalCandidate {
  return { id, y, endMultiple: end, rulesScore: rules.take ? 1 : 0, rules, jev };
}

test("skips are zero per candidate and absent from the per-trade mean", () => {
  const report = evaluate(
    [
      row("a", 1, { take: true, p: 0.8, ret: 0.2, cost: 0.01, latencyMs: 80 }, skip, 1.3),
      row("b", 0, { take: false, p: 0.2, ret: 0.9, cost: 0.5, latencyMs: 10 }, skip, 0.8),
    ],
    { bootstrap: 50, seed: 1 },
  );
  assert.equal(report.policies.jev.perCandidateMean, 0.1);
  assert.equal(report.policies.jev.perTradeMean, 0.2);
  assert.equal(report.policies.jev.takes, 1);
  assert.equal(report.policies.jev.takeRate, 0.5);
  assert.equal(report.policies.hold.perCandidateMean, 0);
  assert.equal(report.policies.jev.meanCost, 0.01);
  assert.equal(report.policies.jev.meanLatencyMs, 80);
  assert.ok(report.policies.jev.brier !== null);
  assert.equal(report.policies.jev.medianEndMultiple, 1.3);
  assert.equal(pnlOf(skip), 0);
});

test("PROVEN only when the interval beats both baselines", () => {
  const rows = Array.from({ length: 8 }, (_, i) => row(String(i), 1, { take: true, p: 0.7, ret: 0.2, cost: 0.02, latencyMs: 40 }, skip, 1.3));
  const report = evaluate(rows, { bootstrap: 200, seed: 2 });
  assert.equal(report.verdict, "PROVEN");
  assert.ok(report.vs.rules.lo > 0);
  assert.ok(report.vs.hold.lo > 0);
});

test("REJECTED when the interval against hold is below zero", () => {
  const rows = Array.from({ length: 8 }, (_, i) => row(String(i), 0, { take: true, p: 0.6, ret: -0.3, cost: 0.02, latencyMs: 40 }));
  const report = evaluate(rows, { bootstrap: 200, seed: 3 });
  assert.equal(report.verdict, "REJECTED");
  assert.ok(report.vs.hold.hi < 0);
});

test("UNPROVEN when it beats hold and ties the rules", () => {
  const take = (ret: number): PolicyOutcome => ({ take: true, p: 0.6, ret, cost: 0.01, latencyMs: 10 });
  const rows = Array.from({ length: 6 }, (_, i) => row(String(i), 1, take(0.2), take(0.2), 1.2));
  const report = evaluate(rows, { bootstrap: 100, seed: 4 });
  assert.equal(report.verdict, "UNPROVEN");
  assert.equal(report.vs.rules.lo, 0);
  assert.ok(report.vs.hold.lo > 0);
});

test("an uncalibrated Jev probability does not take", () => {
  const label: UpsideLabel = { y: 1, outcome: "up", time_to_hit_s: 30, mfe: 0.4, mae: 0, end_multiple: 1.3, entry: 1, priced_from: "trades" };
  const views: SignalView[] = [];
  for (let i = 0; i < 30; i++) {
    views.push({
      mint: `c${String(i).padStart(2, "0")}`,
      trigger: "read",
      t0: 1_000 + i,
      launchT: 1_000 + i,
      rulesScore: i >= 24 ? 0 : 1,
      dumpGate: true,
      pJev: 0.99,
      y: 1,
      endMultiple: 1.3,
      costFrac: 0.01,
      priceable: true,
      latencyMs: 20,
      label,
      trades: [{ t: 1_000 + i, price: 1 }, { t: 1_060 + i, price: 1.4 }],
      depth: { sol: 40, tokens: 1e9 },
    });
  }
  const asm = assembleEval(views, { targetHit: 0.5, minPicks: 3, bootstrap: 20, seed: 1 });
  assert.equal(asm.nTrain, 18);
  assert.equal(asm.nVal, 6);
  assert.equal(asm.nTest, 6);
  assert.equal(asm.jevCalibrated, false);
  assert.equal(asm.jevStatus, "uncalibrated");
  assert.equal(asm.report.policies.jev.takes, 0);
  assert.equal(asm.report.policies.hold.takes, 0);
  assert.equal(median([1.3, 0.9]), 1.1);
  assert.equal(topDecile([0.1, 0.2, 0.9, 0.8, 0.7, 0.05, 0.04, 0.03, 0.02, 0.01], [0, 0, 1, 1, 0, 0, 0, 0, 0, 0]).precision, 1);
});

test("a set with no Jev answers reports the arm as missing", () => {
  const label: UpsideLabel = { y: 0, outcome: "down", time_to_hit_s: 10, mfe: 0, mae: -0.2, end_multiple: 0.8, entry: 1, priced_from: "trades" };
  const views: SignalView[] = [];
  for (let i = 0; i < 30; i++) {
    views.push({
      mint: `m${String(i).padStart(2, "0")}`,
      trigger: "read",
      t0: 2_000 + i,
      launchT: 2_000 + i,
      rulesScore: i >= 24 ? 0.9 : 0.1,
      dumpGate: true,
      pJev: null,
      y: i >= 24 ? 1 : 0,
      endMultiple: 1,
      costFrac: 0.01,
      priceable: true,
      latencyMs: 5,
      label,
      trades: [{ t: 2_000 + i, price: 1 }],
      depth: { sol: 40, tokens: 1e9 },
    });
  }
  const asm = assembleEval(views, { targetHit: 0.5, minPicks: 3, bootstrap: 20, seed: 1 });
  assert.equal(asm.jevStatus, "missing");
  assert.equal(asm.report.primary, "rules");
  assert.equal(asm.report.vs.jev, undefined);
  assert.ok(asm.report.vs.hold);
  const text = formatAssembly(asm);
  assert.match(text, /MISSING/);
  assert.doesNotMatch(text, /jev\s+per-candidate/);
});
