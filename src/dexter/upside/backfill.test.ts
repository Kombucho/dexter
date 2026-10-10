import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRow, chooseT0, renderReport, slotOf, type BackfillRow } from "./backfill";
import { fitLogistic, predictLogistic } from "./model";
import { curveDepthFromSolPrice, parseHeliusSwaps, parsePumpCandles, PUMP_K } from "./pump";
import { splitChronological } from "./threshold";

function minutes(n: number, priceAt: (i: number) => number): { t: number; o: number; h: number; l: number; c: number; v: number }[] {
  const start = 1_700_000_000;
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = priceAt(i);
    out.push({ t: start + i * 60, o: c, h: c * 2, l: c / 2, c, v: 1 });
  }
  return out;
}

test("curve depth matches the standard launch reserves and stops at graduation", () => {
  const launch = 30 / (PUMP_K / 30);
  const depth = curveDepthFromSolPrice(launch);
  assert.ok(depth);
  assert.ok(Math.abs((depth as { sol: number }).sol - 30) < 1e-6);
  assert.equal(curveDepthFromSolPrice(0), null);
  assert.equal(curveDepthFromSolPrice((115 * 115) / PUMP_K), null);
});

test("pump candles and helius swaps parse, and a wick is not the close", () => {
  const candles = parsePumpCandles([{ timestamp: 1_700_000_000_000, open: "1", high: "9", low: "0.1", close: "1.2", volume: "3" }]);
  assert.equal(candles?.[0].c, 1.2);
  assert.equal(candles?.[0].t, 1_700_000_000);
  assert.equal(parsePumpCandles({ nope: true }), null);
  const trades = parseHeliusSwaps(
    [{ timestamp: 50, events: { swap: { nativeInput: { amount: 1e9 }, tokenOutputs: [{ mint: "Mint", rawTokenAmount: { tokenAmount: "1000000", decimals: 6 } }] } } }],
    "Mint",
  );
  assert.equal(trades?.[0].price, 1);
  assert.equal(parseHeliusSwaps({ nope: true }, "Mint"), null);
});

test("t0 is inside the window and a later spike does not move the score", () => {
  const flat = minutes(200, () => 1);
  const t0 = chooseT0("MintA", flat);
  assert.ok(t0 !== null);
  assert.equal(chooseT0("MintA", flat), t0);
  const spiked = flat.map((c) => (c.t + 60 > (t0 as number) ? { ...c, c: 5, o: 5, h: 9, l: 4 } : c));
  const coin = { mint: "MintA", created: flat[0].t, complete: false, symbol: "A" };
  const a = buildRow(coin, flat, 100);
  const b = buildRow(coin, spiked, 100);
  assert.ok(a && b);
  assert.equal(a?.rulesScore, b?.rulesScore);
  assert.equal(a?.t0, b?.t0);
  assert.equal(slotOf("MintA", 4), slotOf("MintA", 4));
});

test("the chronological gap keeps a shared t0 together and drops the overlap", () => {
  const rows = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((k) => [
    { mint: `a${k}`, t0: k * 7200 },
    { mint: `b${k}`, t0: k * 7200 },
  ]);
  const split = splitChronological(rows, 7200);
  const times = (xs: { t0: number }[]) => new Set(xs.map((r) => r.t0));
  for (const t of times(split.train)) assert.equal(times(split.val).has(t) || times(split.test).has(t), false);
  assert.ok(split.train.length > 0 && split.test.length > 0);
  if (split.val.length && split.train.length) {
    const trainMax = Math.max(...split.train.map((r) => r.t0));
    assert.ok(Math.min(...split.val.map((r) => r.t0)) >= trainMax + 7200);
  }
});

test("logistic rank tracks the label on a separable set", () => {
  const x = [...Array.from({ length: 20 }, () => [0, 0]), ...Array.from({ length: 20 }, () => [1, 1])];
  const y = [...Array.from({ length: 20 }, () => 0 as const), ...Array.from({ length: 20 }, () => 1 as const)];
  const model = fitLogistic(x, y, { steps: 300, lr: 0.4, l2: 0.01 });
  assert.ok(predictLogistic(model, [1, 1]) > predictLogistic(model, [0, 0]));
});

test("the written report names a missing Jev arm and a missing inflow baseline", () => {
  const row = (mint: string, t0: number, y: 0 | 1): BackfillRow & { pModel: number; takeModel: boolean; takeMom: boolean } => ({
    mint,
    symbol: null,
    launchT: t0,
    t0,
    y,
    endMultiple: y ? 1.3 : 0.8,
    outcome: y ? "up" : "down",
    pricedFrom: "minute_close",
    priceable: true,
    costFrac: 0.02,
    ret: y ? 0.2 : -0.25,
    rulesScore: y ? 1 : 0,
    ret15: y ? 0.2 : -0.1,
    modelFeatures: [y],
    depthKnown: true,
    onCurve: true,
    pModel: y ? 0.8 : 0.2,
    takeModel: y === 1,
    takeMom: false,
  });
  const testRows = [row("a", 300, 1), row("b", 300, 0)];
  const text = renderReport({
    listed: 10,
    candlesOk: 8,
    candlesFailed: 2,
    events: testRows,
    train: [],
    val: [],
    test: testRows,
    dropped: 1,
    solUsd: 150,
    targetHit: 0.45,
    minPicks: 5,
    modelThreshold: 0.5,
    modelConfirmed: false,
    momentumThreshold: null,
    listNote: "fixture",
    delayNote: "delay fixture",
  });
  assert.match(text, /MISSING/);
  assert.match(text, /not reconstructed/);
  assert.match(text, /Events \(one t0 per coin\): 2/);
  assert.match(text, /delay fixture/);
});
