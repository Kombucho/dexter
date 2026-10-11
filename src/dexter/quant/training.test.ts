import { test } from "node:test";
import assert from "node:assert/strict";
import { validate } from "./training";

type Bar = [number, number, number, number, number, number];
const m = (t: number, c: number): Bar => [t, c, c, c, c, 10];
const hour = (t: number, l: number, h: number, c: number): Bar => [t, c, h, l, c, 100];

test("a GMGN minute outside its Gecko hour's range is dropped as a phantom", () => {
  const v = validate([m(0, 1), m(60, 1.05), m(120, 5), m(180, 1.02)], [hour(0, 0.95, 1.1, 1)], []);
  assert.equal(v.droppedEnvelope, 1);
  assert.equal(v.kept.length, 3);
});

test("a feed off by a lot (another token, a phantom series) is rejected whole", () => {
  const v = validate([m(0, 7.3), m(60, 7.2)], [hour(0, 0.0015, 0.0017, 0.0016)], []);
  assert.equal(v.feed, "rejected");
  assert.equal(v.kept.length, 0);
});

test("minutes in hours Gecko has nothing for are kept and counted unverified; a one-bar spike is dropped", () => {
  const v = validate([m(0, 1), m(60, 1.02), m(120, 2), m(180, 1.01)], [], []);
  assert.equal(v.unverified, 4);
  assert.equal(v.droppedSpike, 1);
  assert.equal(v.kept.length, 3);
});
