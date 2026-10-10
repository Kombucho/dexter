import assert from "node:assert/strict";
import { test } from "node:test";
import { eventFor, targetSignature } from "../../karma/quant/grade";
import { rubricHorizons } from "../../karma/quant/evolve";
import { RUBRIC_V1 } from "../../karma/quant/rubric-v1";
import type { QuantOutcome } from "../../karma/quant/types";
import { aggregateCa, caQuestionErrors, heuristicJudgment, jsonlSocialSource } from "./ca";
import { isBot, momentumFeatures, flowFeatures, BOT_MAX_GAP_S, BOT_MIN_TRADES } from "./features";
import { calibrationAllowsGate, calibrationStats, checkQuestion, checkRubric, checkState, gateJevAction } from "./hygiene";
import { parseJupiter, parseRugCheck, susSubstitutes } from "./jupiter";
import { tradePriceUsd } from "./sources";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("the seed rubric, including upside_60m, passes hygiene", () => {
  assert.deepEqual(checkRubric(RUBRIC_V1), []);
  assert.equal(RUBRIC_V1.questions.upside_60m.type, "noul");
  assert.equal(RUBRIC_V1.targets.upside_60m.kind, "barrier");
  assert.deepEqual(checkQuestion("thin", { type: "score", instructions: "How hot is it?", criteria: ["cold", "hot"] }), ["thin: score questions need more than two anchors (found 2)"]);
  assert.ok(checkQuestion("two", { type: "noul", instructions: "Will it rise? Will it fall?" }).length > 0);
  assert.ok(checkState({ path: { mfe: 1 } }).length > 0);
});

test("a barrier is not graded off a wick runup", () => {
  const o = { snapshot_id: 1, horizon_h: 1, price_usd: 1, low_usd: 1, high_usd: 9, ret: 0, max_drawdown: 0, max_runup: 8, status: "ok" } as QuantOutcome;
  const target = RUBRIC_V1.targets.upside_60m;
  assert.equal(eventFor(target, o), null);
  assert.equal(eventFor(target, { ...o, barrier_hit: 1 }), 1);
  assert.equal(eventFor(target, { ...o, barrier_hit: 0 }), 0);
  assert.equal(targetSignature(target), "barrier@1+0.3/-0.2");
  assert.ok(!rubricHorizons(RUBRIC_V1).includes(1));
});

test("calibration is required before a Jev score can gate, and live stays shut", () => {
  const pairs = [
    ...Array.from({ length: 20 }, () => ({ p: 0.1, y: 0 as const })),
    ...Array.from({ length: 20 }, () => ({ p: 0.9, y: 1 as const })),
  ];
  const stats = calibrationStats(pairs);
  assert.equal(calibrationAllowsGate(stats), true);
  assert.equal(calibrationAllowsGate(calibrationStats(pairs.map((p) => ({ p: p.p, y: (1 - p.y) as 0 | 1 })))), false);
  assert.deepEqual(gateJevAction(false), { live: false, shadowTake: false });
  assert.deepEqual(gateJevAction(true), { live: false, shadowTake: true });
});

test("jupiter audit, honeypot, bots, and momentum ignore anything after t0", () => {
  const audit = parseJupiter([{ id: "Mint", organicScore: 72, audit: { isSus: true, mintAuthorityDisabled: false, freezeAuthorityDisabled: true } }], "Mint");
  assert.equal(audit.organic_score, 72);
  assert.equal(audit.is_sus, true);
  assert.equal(audit.mint_disabled, false);
  assert.equal(audit.freeze_disabled, true);
  assert.equal(parseJupiter({ nope: true }, "Mint").error, "unexpected shape");
  const live = parseJupiter([{ id: "Mint", organicScore: 10, audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 72, devMints: 3, devBalancePercentage: 4 } }], "Mint");
  assert.equal(live.is_sus, null);
  assert.equal(live.top_holders_pct, 72);
  assert.equal(live.dev_mints, 3);
  const rug = parseRugCheck({ score: 101, score_normalised: 7, risks: [{ name: "Mutable metadata", level: "warn" }] });
  assert.equal(rug?.rugcheck_score_normalised, 7);
  assert.equal(rug?.rugcheck_risks, 1);
  const sub = susSubstitutes({ ...live, rugcheck_score: 101, rugcheck_score_normalised: 7, rugcheck_risks: 1 });
  assert.equal(sub.is_sus, null);
  assert.ok(sub.sources.includes("jupiter_audit"));
  assert.ok(sub.sources.includes("rugcheck_summary"));

  const t0 = 3_000_000;
  const bars = [];
  for (let t = t0 - 3600; t < t0; t += 60) bars.push({ t, o: 1, c: t === t0 - 60 ? 1.1 : 1, v: 10 });
  bars.push({ t: t0 - 30, o: 1, c: 50, v: 10 });
  const m = momentumFeatures(bars, t0);
  assert.ok(Math.abs((m.ret_5m ?? 0) - 0.1) < 1e-9);
  assert.ok((m.ret_5m ?? 0) < 1);

  const trades = [
    ...Array.from({ length: 10 }, (_, i) => ({ t: t0 - 100 + i, side: "buy" as const, sol: 1, wallet: "bot" })),
    { t: t0 - 50, side: "buy" as const, sol: 2, wallet: "human" },
    { t: t0 - 40, side: "sell" as const, sol: 0.1, wallet: "human" },
    { t: t0 + 10, side: "buy" as const, sol: 99, wallet: "future" },
  ];
  assert.equal(isBot(trades.filter((t) => t.wallet === "bot").map((t) => t.t)), true);
  assert.equal(BOT_MIN_TRADES, 8);
  assert.equal(BOT_MAX_GAP_S, 2);
  const flow = flowFeatures(trades, t0, 42.5);
  assert.equal(flow.honeypot_flag, true);
  assert.equal(flow.unique_buyers_5m, 2);
  assert.equal(flow.nonbot_buyers_5m, 1);
  assert.equal(flow.curve_progress, 0.5);
  assert.equal(flowFeatures([{ t: t0 - 10, side: "buy", sol: 1, wallet: "h" }, { t: t0 - 9, side: "sell", sol: 1, wallet: "h" }], t0).honeypot_flag, false);
});

test("CA posts are classified one judgment at a time and aggregated in code", () => {
  assert.deepEqual(caQuestionErrors(), []);
  const scam = heuristicJudgment("connect your wallet and enter your seed phrase to claim");
  assert.equal(scam.address_role, "scam_prompt");
  assert.ok(scam.phishing_p >= 0.8);
  const promo = heuristicJudgment("just launched, ape this gem, 100x, don't miss");
  assert.equal(promo.address_role, "token_promo");
  assert.equal(promo.shill_intensity, 3);
  const agg = aggregateCa(
    [
      { t: 90, judgment: promo },
      { t: 95, judgment: { ...promo, address_role: "token_neutral", shill_intensity: 0 } },
      { t: 200, judgment: promo },
    ],
    100,
    3600,
  );
  assert.equal(agg.n, 2);
  assert.equal(agg.mention_velocity_per_h, 2);
  assert.equal(agg.organic_share, 0.5);
  const dir = mkdtempSync(path.join(tmpdir(), "ca-"));
  const file = path.join(dir, "posts.jsonl");
  writeFileSync(file, `${JSON.stringify({ mint: "Mint", id: "1", t: 50, text: "see Mint" })}\n${JSON.stringify({ mint: "Mint", id: "2", t: 150, text: "see Mint" })}\n`);
  return jsonlSocialSource(file).posts("Mint", 100).then((posts) => {
    assert.equal(posts.length, 1);
    assert.equal(posts[0].id, "1");
  });
});

test("a trade price follows the token, not the other leg", () => {
  assert.equal(tradePriceUsd({ price_from_in_usd: "150", price_to_in_usd: "0.0002" }, 0.00021), 0.0002);
  assert.equal(tradePriceUsd({ price_in_usd: "0.4" }, null), 0.4);
  assert.equal(tradePriceUsd({ price_from_in_usd: "1", price_to_in_usd: "2" }, null), null);
});
