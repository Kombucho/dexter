import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { ageBandOf, ageBandRows, bandMisses, beatsAge, buildAgeBands, coinAucGap, coinSplit, type BandCoin } from "./read";

const coin = (mint: string, read_at: number, age_h: number, drop: boolean | null, end: number | null = null): BandCoin => ({
  mint, read_at, age_h, drop_1h: drop, ruin_24h: end === null ? null : end <= -0.7, upside_24h: end === null ? null : end >= 0.5, end_24h: end,
});

test("age bands use the earliest read of a coin", () => {
  const table = buildAgeBands([
    coin("a", 100, 3, true, -0.8),
    coin("a", 200, 80, false, 0.1),
    coin("b", 150, 100, false, -0.05),
  ], 200);
  const young = table.bands.find((b) => b.label === "0-6h")!;
  const old = table.bands.find((b) => b.label === ">=72h")!;
  assert.equal(young.all.n, 1);
  assert.equal(young.all.p_drop_1h, 1);
  assert.equal(young.all.p_ruin_24h, 1);
  assert.equal(old.all.n, 1);
  assert.equal(old.all.p_drop_1h, 0);
  assert.equal(ageBandOf(11.9), "6-12h");
  assert.equal(ageBandOf(72), ">=72h");
});

test("a model is written only when the coin-split gap sits above zero", () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({ mint: `m${i}`, y: i < 4 ? 1 : 0, pModel: i < 4 ? 0.9 : 0.1, pAge: 0.5, w: 1 }));
  const gap = coinAucGap(rows, 200, 7);
  assert.ok(gap.lo > 0, `lo ${gap.lo}`);
  assert.equal(beatsAge(1, 0.5, gap.lo), true);
  const tied = rows.map((r) => ({ ...r, pModel: r.y, pAge: r.y }));
  const flat = coinAucGap(tied, 50, 7);
  assert.ok(flat.lo <= 0);
  assert.equal(beatsAge(0.8, 0.9, -0.01), false);
  assert.equal(beatsAge(0.9, 0.8, 0), false);
});

test("coin split shares no mint", () => {
  const rows = ["a", "b", "c", "d"].map((mint, i) => ({ mint, read_at: i + 1 }));
  const { train, test } = coinSplit(rows, 0.6);
  const trainM = new Set(train.map((r) => r.mint));
  assert.ok(test.length > 0 && train.length > 0);
  assert.ok(test.every((r) => !trainM.has(r.mint)));
});

test("misses are the pre-registered two kinds", () => {
  const rows = [
    coin("oldcoin", 1, 80, false, -0.8),
    coin("oldcoin2", 2, 90, false, -0.1),
    coin("youngcoin", 3, 2, true, -0.2),
    coin("youngcoin2", 4, 2, true, -0.9),
  ];
  const m = bandMisses(rows);
  assert.deepEqual(m.map((x) => x.kind).sort(), ["old_ruin", "young_survived"]);
  assert.ok(m.every((x) => x.mint_prefix.length === 4));
});

test("snapshot age card ranks young coins above old ones", () => {
  const dir = "/tmp/data-snap/quant";
  if (!existsSync(`${dir}/scores.json`)) return;
  const table = buildAgeBands(ageBandRows(dir), 1_760_200_000);
  const young = table.bands.filter((b) => b.label === "0-6h" || b.label === "6-12h");
  const old = table.bands.find((b) => b.label === ">=72h")!;
  const yN = young.reduce((a, b) => a + b.all.n_drop, 0);
  const yD = young.reduce((a, b) => a + (b.all.p_drop_1h ?? 0) * b.all.n_drop, 0);
  assert.ok(yN >= 10 && old.all.n_drop >= 10);
  assert.ok(yD / yN > (old.all.p_drop_1h ?? 1), `young ${yD / yN} old ${old.all.p_drop_1h}`);
});
