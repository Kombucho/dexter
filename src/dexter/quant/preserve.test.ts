import assert from "node:assert/strict";
import { test } from "node:test";
import { applyGate, beatsBaseline, preservationCard, regimeOpen, retireAfterCalls } from "./preserve";

test("sitting in SOL has no drawdown and does not count as a positive day", () => {
  const c = preservationCard([0, 0, 0, 0, 0]);
  assert.equal(c.max_drawdown, 0);
  assert.equal(c.positive_day_share, 0);
  assert.equal(c.mean_per_deployed_day, null);
  assert.equal(beatsBaseline(c).ok, false);
});

test("a small green book with a bounded loss is adoptable, a deep hole is not", () => {
  const good = preservationCard([0.002, 0.001, 0.002, 0.001, 0.002]);
  assert.equal(beatsBaseline(good).ok, true);
  assert.ok(good.max_drawdown > -0.01);
  const hole = preservationCard([-0.2, 0.01, 0.01, 0.01, 0.01]);
  assert.equal(beatsBaseline(hole).ok, false);
  assert.ok(hole.max_drawdown < -0.19);
  assert.ok(hole.worst_decile <= -0.05);
});

test("a bad week closes the gate and the later loss is not taken", () => {
  assert.equal(regimeOpen([0.01, 0.01, 0.01, 0.01]), true);
  assert.equal(regimeOpen([-0.02, -0.01, -0.01, -0.01, -0.01]), false);
  const gated = applyGate([-0.02, -0.02, -0.02, -0.02, -0.02, -0.2]);
  assert.equal(gated[5], 0);
  assert.ok(preservationCard(gated).max_drawdown > preservationCard([-0.02, -0.02, -0.02, -0.02, -0.02, -0.2]).max_drawdown);
});

test("a positive average whose interval includes a loss is not adopted", () => {
  const c = preservationCard([0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, -0.02]);
  assert.ok((c.mean_per_deployed_day ?? 0) > 0);
  assert.ok(c.mean_ci90 && c.mean_ci90[0] <= 0);
  assert.equal(beatsBaseline(c).ok, false);
});

test("a rule retires only after 20 scored calls that do not beat SOL", () => {
  assert.equal(retireAfterCalls(-0.05, 19).retired, false);
  assert.equal(retireAfterCalls(-0.05, 20).retired, true);
  assert.equal(retireAfterCalls(0.01, 20).retired, false);
});
