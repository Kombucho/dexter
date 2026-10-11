import assert from "node:assert/strict";
import { test } from "node:test";
import { redactUrl } from "../feeds/meteora";
import { buildReport, classifySide, featuresAtOpen, holdBucket, loopholePartial, priceKnownAt, stablesPartial, type LpRealRow } from "./lpbackfill";

test("errors can be logged without a wallet address", () => {
  assert.equal(redactUrl("/portfolio?user=EtedrexBDgVSChjot785L3vfyKpggpuG8V1rq95pJA2K&page=1"), "/portfolio?user=…&page=1");
  assert.equal(redactUrl("/wallets/EtedrexBDgVSChjot785L3vfyKpggpuG8V1rq95pJA2K/pools/ABC/total_claims"), "/wallets/…/pools/ABC/total_claims");
});

test("deposit side", () => {
  assert.equal(classifySide(0, 10), "sol_below");
  assert.equal(classifySide(0.1, 10), "sol_below");
  assert.equal(classifySide(10, 0.1), "token");
  assert.equal(classifySide(4, 6), "two_sided");
  assert.equal(classifySide(0, 0), null);
});

test("the in-progress candle's high is not the open price", () => {
  const bars = [
    { timestamp: 0, open: 2, high: 2, low: 2, close: 2, volume: 1 },
    { timestamp: 3600, open: 1, high: 999, low: 0.5, close: 50, volume: 5 },
  ];
  assert.equal(priceKnownAt(bars, 3700), 1);
  const f = featuresAtOpen(bars, 3700, null, 1, 1_000_000);
  assert.equal(f.price, 1);
  assert.equal(f.range_6h, null);
  assert.equal(f.fee_tvl, null);
  assert.equal(f.vol_tvl, null);
  assert.equal(f.mcap_method, "const_supply");
  assert.equal(f.mcap_usd, 1_000_000);
});

test("6h return is the earlier candle open", () => {
  const bars = [];
  for (let h = 0; h <= 8; h++) bars.push({ timestamp: h * 3600, open: 1 + h, high: 1 + h, low: 1 + h, close: 1 + h, volume: 10 });
  const f = featuresAtOpen(bars, 8 * 3600 + 10, 1000, null, null);
  assert.equal(f.price, 9);
  assert.equal(f.ret_6h, 9 / 3 - 1);
  assert.ok((f.pool_age_h ?? 0) > 0);
});

test("rules that need missing inputs stay unknown", () => {
  assert.equal(loopholePartial(48, -0.05), true);
  assert.equal(loopholePartial(48, -0.2), false);
  assert.equal(loopholePartial(10, 0), false);
  assert.equal(loopholePartial(48, null), null);
  assert.equal(stablesPartial(0.6, 0.1, 0.2), true);
  assert.equal(stablesPartial(0.4, 0.1, 0.2), false);
  assert.equal(stablesPartial(0.6, 0.1, null), null);
});

test("a large deposit does not outweigh a small one in the same pool", () => {
  const row = (pool: string, wallet: string, pnl: number, dep: number): LpRealRow => ({
    wallet_id: wallet,
    wallet_prefix: wallet,
    pool,
    symbol: "A",
    mint: "m",
    opened: 1_700_000_000,
    closed: 1_700_003_600,
    hold_h: 1,
    side: "sol_below",
    deposit_sol: dep,
    fees_sol: 0,
    pnl_sol: pnl,
    pool_age_h: 48,
    mcap_usd: 2_000_000,
    ret_6h: 0,
    range_2h: 0.1,
    range_6h: 0.2,
    drawdown_3d: 0.1,
    fee_usd: 0,
    pool_fees_usd: 10,
    fee_share_of_pool: 0,
    fee_window: "1h",
  });
  const report = buildReport([row("A", "w0", 1, 1), row("A", "w0", -500, 1000), row("B", "w1", 0, 10)]);
  assert.equal(report.sol_below.pool_weighted.mean, 0.125);
  assert.equal(report.fee_capture.answers_2_2x, false);
  assert.equal(report.fee_capture.capture_multiple_vs_pool_average, null);
  assert.equal(report.loophole.full_rule, null);
  assert.equal(report.stables.two_way_flow, null);
  assert.equal(report.sol_below.by_fee_tvl[0].bucket, "unavailable_at_open");
  assert.equal(report.consistent_wallets.wallets.some((w) => w.consistent), false);
});

test("hold length buckets", () => {
  assert.equal(holdBucket(0.5), "<1h");
  assert.equal(holdBucket(5.9), "1-6h");
  assert.equal(holdBucket(6), "6-24h");
  assert.equal(holdBucket(24), "1-3d");
  assert.equal(holdBucket(72), ">3d");
});
