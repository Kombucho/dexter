import assert from "node:assert/strict";
import { test } from "node:test";
import {
  exitMultiple,
  labelMinuteSeries,
  labelTrades,
  labelUnsellable,
  oneSignalPerTrigger,
  takeReturn,
  UPSIDE_HORIZON_S,
} from "./label";

const t0 = 1_000_000;

test("up prints before down", () => {
  const label = labelTrades(
    [
      { t: t0 + 60, price: 1.1 },
      { t: t0 + 120, price: 1.4 },
      { t: t0 + 180, price: 0.5 },
    ],
    t0,
    1,
  );
  assert.ok(label);
  assert.equal(label.y, 1);
  assert.equal(label.outcome, "up");
  assert.equal(label.time_to_hit_s, 120);
  assert.ok(label.mfe >= 0.4 - 1e-9);
  assert.ok(label.mae <= -0.5 + 1e-9);
  assert.equal(exitMultiple(label), 1.3);
});

test("down prints before up", () => {
  const label = labelTrades(
    [
      { t: t0 + 30, price: 0.7 },
      { t: t0 + 90, price: 1.5 },
    ],
    t0,
    1,
  );
  assert.equal(label?.y, 0);
  assert.equal(label?.outcome, "down");
  assert.equal(exitMultiple(label!), 0.8);
});

test("both barriers in one minute are a loss even if the up print is first", () => {
  const label = labelTrades(
    [
      { t: t0 + 61, price: 1.4 },
      { t: t0 + 70, price: 0.7 },
    ],
    t0,
    1,
  );
  assert.equal(label?.y, 0);
  assert.equal(label?.outcome, "down");
  assert.equal(label?.priced_from, "trades");
  assert.ok((label?.mfe ?? 0) > 0.3);
});

test("a minute close is not a wick, and an explicit both-flag is a loss", () => {
  const flat = labelMinuteSeries([{ t: t0 + 60, price: 1.1 }], t0, 1, "minute_close");
  assert.equal(flat?.y, 0);
  assert.equal(flat?.outcome, "flat");
  assert.equal(flat?.end_multiple, 1.1);
  const both = labelMinuteSeries([{ t: t0 + 60, price: 1, both: true }], t0, 1, "minute_vwap");
  assert.equal(both?.y, 0);
  assert.equal(both?.outcome, "down");
});

test("prints outside the hour and before t0 do not count", () => {
  const label = labelTrades(
    [
      { t: t0 - 10, price: 0.1 },
      { t: t0 + UPSIDE_HORIZON_S + 5, price: 2 },
      { t: t0 + 30, price: 1.05 },
    ],
    t0,
    1,
  );
  assert.equal(label?.outcome, "flat");
  assert.equal(label?.end_multiple, 1.05);
  assert.ok((label?.mfe ?? 1) < 0.1);
});

test("a rug or a silent hour is a loss and stays a row", () => {
  const rug = labelUnsellable(1.2, "rugged");
  assert.equal(rug.y, 0);
  assert.equal(rug.end_multiple, 0);
  assert.equal(exitMultiple(rug), 0);
  assert.equal(takeReturn(rug, 0.01), -1);
  const quiet = labelUnsellable(null, "no_prints");
  assert.equal(quiet.y, 0);
  assert.equal(quiet.priced_from, "no_prints");
});

test("one t0 per coin per trigger keeps the earliest", () => {
  const kept = oneSignalPerTrigger([
    { mint: "a", trigger: "migration", t0: 20 },
    { mint: "a", trigger: "migration", t0: 10 },
    { mint: "a", trigger: "dex", t0: 15 },
    { mint: "b", trigger: "migration", t0: 12 },
  ]);
  assert.equal(kept.length, 3);
  assert.equal(kept.find((r) => r.mint === "a" && r.trigger === "migration")?.t0, 10);
});
