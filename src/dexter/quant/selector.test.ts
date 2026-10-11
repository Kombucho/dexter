import { test } from "node:test";
import assert from "node:assert/strict";
import { armClears, pickCapital, selectorSentence, type ArmRecord } from "./selector";

const ok = (arm: ArmRecord["arm"], mean = 0.01): ArmRecord => ({
  arm, deployedDays: 4, mean, ciLo: 0.001, maxDrawdown: -0.04, worstDecile: -0.02, positiveShare: 0.75,
});

test("nothing clear sits in SOL", () => {
  assert.equal(pickCapital([]), "sol");
  assert.equal(pickCapital([{ ...ok("lp_spot_1h"), mean: -0.01, ciLo: -0.02 }]), "sol");
  assert.equal(pickCapital([{ ...ok("lp_bid_ask_1h"), ciLo: 0 }]), "sol");
  assert.equal(pickCapital([{ ...ok("lp_bid_ask_1h"), maxDrawdown: -0.11 }]), "sol");
  assert.equal(pickCapital([{ ...ok("lp_bid_ask_1h"), worstDecile: -0.06 }]), "sol");
  assert.equal(pickCapital([{ ...ok("lp_bid_ask_1h"), deployedDays: 2 }]), "sol");
  assert.equal(pickCapital([{ ...ok("lp_bid_ask_1h"), positiveShare: 0.49 }]), "sol");
  assert.equal(armClears({ ...ok("lp_spot_1h"), mean: 0 }), false);
});

test("the single clearing arm is the choice, and a tie stays in SOL", () => {
  assert.equal(pickCapital([ok("lp_bid_ask_1h", 0.02), { ...ok("lp_spot_1h"), mean: -0.01 }]), "lp_bid_ask_1h");
  assert.equal(pickCapital([ok("lp_bid_ask_1h", 0.01), ok("lp_spot_1h", 0.02)]), "lp_spot_1h");
  assert.equal(pickCapital([ok("lp_bid_ask_1h", 0.02), ok("lp_spot_1h", 0.02)]), "sol");
  assert.equal(selectorSentence("sol"), "selector: sit in SOL");
  assert.equal(selectorSentence("lp_longer_calm"), "selector: longer SOL-below on a calm pool, Bid-Ask");
});
