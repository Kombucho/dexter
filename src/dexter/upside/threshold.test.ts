import assert from "node:assert/strict";
import { test } from "node:test";
import { applyKillSwitch, confirmThreshold, killSwitch, selectThreshold, splitByLaunch } from "./threshold";

test("split is 60/20/20 by launch time and keeps a coin's triggers together", () => {
  const rows = [];
  for (let i = 0; i < 10; i++) {
    rows.push({ mint: `m${i}`, trigger: "read", launchT: 1000 - i, t0: 1 });
    if (i === 3) rows.push({ mint: "m3", trigger: "migration", launchT: 1000 - i, t0: 2 });
  }
  const { train, val, test } = splitByLaunch(rows);
  assert.equal(new Set(train.map((r) => r.mint)).size, 6);
  assert.equal(new Set(val.map((r) => r.mint)).size, 2);
  assert.equal(new Set(test.map((r) => r.mint)).size, 2);
  assert.ok(train.every((r) => !test.some((t) => t.mint === r.mint)));
  const m3 = [...train, ...val, ...test].filter((r) => r.mint === "m3");
  assert.equal(m3.length, 2);
  assert.equal(new Set([...train, ...val, ...test].filter((r) => r.mint === "m3").map((r) => r.launchT)).size, 1);
  const earliest = Math.min(...train.map((r) => r.launchT));
  const latestTest = Math.max(...test.map((r) => r.launchT));
  assert.ok(earliest < latestTest);
});

test("threshold is the validation bar that clears the hit rate with enough picks", () => {
  const val = [
    { score: 0.2, y: 0 as const },
    { score: 0.2, y: 0 as const },
    { score: 0.9, y: 1 as const },
    { score: 0.9, y: 1 as const },
    { score: 0.9, y: 1 as const },
    { score: 0.95, y: 0 as const, gate: false },
  ];
  const choice = selectThreshold(val, { targetHit: 0.6, minPicks: 3 });
  assert.equal(choice?.threshold, 0.9);
  assert.equal(choice?.picks, 3);
  assert.equal(choice?.hitRate, 1);
  assert.equal(selectThreshold(val, { targetHit: 0.99, minPicks: 4 }), null);
});

test("test confirmation does not move the threshold", () => {
  const threshold = 0.8;
  const bad = confirmThreshold(
    [
      { score: 0.9, y: 0 as const },
      { score: 0.9, y: 0 as const },
      { score: 0.9, y: 1 as const },
    ],
    threshold,
    { targetHit: 0.6, minPicks: 3 },
  );
  assert.equal(bad.confirmed, false);
  assert.equal(bad.hitRate, 1 / 3);
  const good = confirmThreshold(
    [
      { score: 0.9, y: 1 as const },
      { score: 0.9, y: 1 as const },
      { score: 0.9, y: 1 as const },
    ],
    threshold,
    { targetHit: 0.6, minPicks: 3 },
  );
  assert.equal(good.confirmed, true);
});

test("kill switch pauses on the last resolved selections and keeps the score", () => {
  const losses = Array.from({ length: 10 }, () => ({ y: 0 as const }));
  assert.equal(killSwitch(losses, { targetHit: 0.45 }).paused, true);
  assert.equal(killSwitch(losses.slice(0, 9), { targetHit: 0.45 }).paused, false);
  const rows = Array.from({ length: 12 }, (_, i) => ({ t0: i + 1, y: 0 as const, selected: true, score: 0.42 }));
  const out = applyKillSwitch(rows, [], { targetHit: 0.45, min: 10, window: 20 });
  assert.equal(out[9].take, true);
  assert.equal(out[10].paused, true);
  assert.equal(out[10].take, false);
  assert.equal(out[10].score, 0.42);
});

test("a resolution during a pause still moves the window, so the switch can reopen", () => {
  const seed = Array.from({ length: 10 }, () => ({ y: 0 as const }));
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => ({ t0: i + 1, y: 1 as const, selected: true, score: 1 })),
    { t0: 100, y: 1 as const, selected: true, score: 1 },
  ];
  const out = applyKillSwitch(rows, seed, { targetHit: 0.5, min: 10, window: 20 });
  assert.equal(out[0].paused, true);
  assert.equal(out[0].take, false);
  assert.equal(out[0].score, 1);
  assert.equal(out[10].paused, false);
  assert.equal(out[10].take, true);
});
