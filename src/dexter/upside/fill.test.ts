import assert from "node:assert/strict";
import { test } from "node:test";
import { FILL_DELAYS_S, fillIsTakeable, priceableShare, quoteFill, quoteSweep } from "./fill";
import { sweepDelays } from "./sweep";

const depth = { sol: 30, tokens: 1_000_000_000 };

test("fill is the first trade at or after the delayed signal, inside the window", () => {
  const trades = [
    { t: 1029, price: 2 },
    { t: 1030, price: 3 },
    { t: 1090, price: 4 },
  ];
  const q = quoteFill({ signalT: 1000, delayS: 30, trades, depth, windowS: 30, tradeSizeSol: 0.5, priorityFeeSol: 0.001, feeBps: 100 });
  assert.equal(q.priceable, true);
  assert.equal(q.fill_t, 1030);
  assert.equal(q.fill_price, 3);
  assert.ok(q.cost_frac !== null && q.cost_frac > 0.01);
  assert.ok((q.effective_price ?? 0) > 3);
  assert.equal(fillIsTakeable(q), true);
});

test("no trade in the window is unpriceable", () => {
  const q = quoteFill({ signalT: 1000, delayS: 0, trades: [{ t: 1031, price: 1 }], depth, windowS: 30 });
  assert.equal(q.priceable, false);
  assert.equal(q.fill_price, null);
  assert.equal(fillIsTakeable(q), false);
});

test("missing reserves keep the print and drop the cost", () => {
  const q = quoteFill({ signalT: 1000, delayS: 0, trades: [{ t: 1000, price: 1.5 }], depth: null });
  assert.equal(q.priceable, true);
  assert.equal(q.fill_price, 1.5);
  assert.equal(q.cost_frac, null);
  assert.equal(q.slippage_frac, null);
  assert.equal(fillIsTakeable(q), false);
});

test("a larger buy walks the curve further", () => {
  const small = quoteFill({ signalT: 1, delayS: 0, trades: [{ t: 1, price: 1 }], depth, tradeSizeSol: 0.5, priorityFeeSol: 0 });
  const large = quoteFill({ signalT: 1, delayS: 0, trades: [{ t: 1, price: 1 }], depth, tradeSizeSol: 5, priorityFeeSol: 0 });
  assert.ok((large.slippage_frac ?? 0) > (small.slippage_frac ?? 0));
  assert.ok((large.cost_frac ?? 0) > (small.cost_frac ?? 0));
});

test("delay sweep covers 0/30/60/120 and reports the priceable share", () => {
  const trades = [{ t: 1000, price: 1 }];
  const quotes = quoteSweep({ signalT: 1000, trades, depth });
  assert.deepEqual(quotes.map((q) => q.delay_s), [...FILL_DELAYS_S]);
  assert.equal(quotes[0].priceable, true);
  assert.equal(quotes[3].priceable, false);
  assert.equal(priceableShare(quotes), 0.25);
  const sweep = sweepDelays([{ t0: 1000, trades: [...trades, { t: 1100, price: 1.4 }], depth, selected: true }]);
  assert.equal(sweep.length, 4);
  assert.equal(sweep[0].takes, 1);
  assert.equal(sweep[3].takes, 0);
  assert.equal(sweep[3].per_candidate_mean, 0);
});
