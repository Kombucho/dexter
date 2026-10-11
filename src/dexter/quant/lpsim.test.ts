import { test } from "node:test";
import assert from "node:assert/strict";
import { LP, simulate, valueAt } from "./lpsim";

const bar = (c: number, v = 0) => ({ t: 0, h: c, l: c, c, v });

test("a flat price: positions unchanged, SOL-below earns the fee yield, token-above pays the entry", () => {
  const s = simulate([bar(1, 1000), bar(1, 1000)], 1, 10_000, 1);
  assert.equal(s.sol_below.position, 0);
  assert.equal(s.sol_below.fees, 0.002); // 1% x 2,000 volume / 10,000 TVL
  assert.equal(s.token_above.position, -LP.ENTRY_COST);
});

test("SOL-below never gains on the position: at the bottom it holds coins bought on the way down", () => {
  assert.equal(+valueAt(1, 1.5, "below").toFixed(6), 1); // price above: all SOL, nothing happened
  const bottom = valueAt(1, 0.5, "below");
  assert.ok(bottom < 1 && bottom > 0.5, `bottom ${bottom}`); // bought between 1 and 0.5, marked at 0.5
  assert.ok(valueAt(1, 0.4, "below") < bottom); // below the range: still all coin, losing with the price
});

test("token-above sells into the rise: capped gain at the top, plain holding below p0", () => {
  const top = valueAt(1, 2.5, "above");
  assert.ok(top > 1.5 && top < 2, `top ${top}`); // sold across 1..2, Bid-Ask heavier near 2
  assert.equal(+valueAt(1, 0.5, "above").toFixed(4), +((1 - LP.ENTRY_COST) * 0.5).toFixed(4)); // fell: just holding
});

test("fees only while the price trades inside the range", () => {
  const s = simulate([bar(3, 1e6), bar(3, 1e6)], 1, 10_000, 1); // gapped far above both ranges? token-above range ends at 2
  assert.equal(s.sol_below.fees, 0);
  assert.equal(s.token_above.fees, 0);
});
