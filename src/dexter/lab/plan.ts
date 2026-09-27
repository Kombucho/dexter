import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Jev plans rounds 5 and 6. Jev doesn't write plans; it answers typed questions with calibrated probabilities.
 * So: code lays out the evidence and a menu of concrete round designs (each with cost and what it tests), Jev
 * judges every option on its own (isolated noul questions: P(lift > 12x), feasibility on the free data budget),
 * then picks round 5; a SECOND call picks round 6 given round 5 (Jev can't chain decisions in one call).
 * Code composes the plan and attaches hard pass/fail numbers. Every call is logged to data/lab/plans.jsonl.
 */
const ENDPOINT = "https://openrouter.ai/api/alpha/decisions";
const MODEL = "typesafe/jev-1.13";
const LAB = path.join(process.cwd(), "data", "lab");

export const OPTIONS: Record<string, { title: string; detail: string; cost: string }> = {
  A_longer_zones: { title: "Longer zones (24-72h)", detail: "Measure accumulation over 24-72h instead of 6h; research says loading takes days.", cost: "~1-2h Helius, reuses pipeline" },
  B_more_positives: { title: "Scale to ~3000 coins x 90 days", detail: "Grow confirmed pumps from 68 toward 300-600 so the model isn't sample-starved.", cost: "~6-10h GMGN+Helius, free tier" },
  C_narrow_universe: { title: "Narrow the universe", detail: "One coin type only (graduated pump.fun, $50k-2M mcap, 2-30 days old) to remove heterogeneity that blurs signal.", cost: "near zero, re-analysis" },
  D_hidden_transfers: { title: "Hidden transfers", detail: "Tokens moved into fresh holders by plain transfer (not swaps) during/before the zone: side-wallet loading.", cost: "~1h Helius" },
  E_wallet_memory: { title: "Time-aware repeat loaders + reputation of all zone buyers", detail: "Wallets that loaded before EARLIER pumps (training-fold, time-ordered), GMGN stats for every net buyer not just top 5.", cost: "~2h GMGN" },
  F_attention_stack: { title: "Attention stack", detail: "DexScreener boosts/profiles timing, GMGN signal feed (smart money buys, CTO, large buys), X mention velocity.", cost: "free except X (paid credits)" },
  G_easier_target: { title: "Easier target (>=2x within 24h)", detail: "More positives, possibly more learnable, still profitable under the trailing rule.", cost: "near zero, relabel" },
  H_nonlinear_model: { title: "Gradient-boosted trees", detail: "Capture interactions a linear model misses; grouped CV to avoid overfit.", cost: "near zero, compute only" },
  I_forward_collection: { title: "Live forward collection", detail: "Dexter logs features for every quiet coin live; labels mature over days. Unbiased, decision-time GMGN ratios allowed.", cost: "free, but 1-2 weeks to mature" },
};

async function ask(state: unknown, questions: Record<string, unknown>) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.JEV_API_KEY}`, "content-type": "application/json", "x-title": "Dexter round planner" },
    body: JSON.stringify({ model: MODEL, state, questions }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`jev ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as { answers: Record<string, { noul?: number; choice?: string; score?: number; probabilities?: Record<string, number> }>; usage?: { cost?: number } };
}

async function main() {
  const summary = JSON.parse(readFileSync(path.join(LAB, "summary.json"), "utf8"));
  const history = {
    goal: "flag 6h quiet zones that precede a >=3x pump; profitable at 3-10% precision under a trailing exit; needs lift 12-40x over a 0.19-0.26% base rate",
    rounds: [
      { round: 1, what: "launch-window features at $10k, Gecko/stream coins", result: "biased samples, no valid pass" },
      { round: 2, what: "6h zone features (absorption, who absorbed, Karma, GMGN wallet stats)", result: "first blind AUC 0.984 was a leak; fixed" },
      { round: 3, what: "leak-free blind test, 68 on-chain-confirmed pumps + 500 random windows", result: "AUC 0.734, lift 2.4-4x at thresholds 20%..2%, unstable P&L" },
      { round: "side", what: "shared funding wallets of zone buyers (48h)", result: "0% before pumps vs 2.3% quiet windows; trails hide behind exchanges" },
      { round: 4, what: "tool fingerprints + buy-timing sync + whole-zone sampling", result: "see latest_blind" },
    ],
    latest_blind: summary,
    data_limits: {
      confirmed_pumps: 68,
      universe: "672 coins, 30 days, GMGN trending + GeckoTerminal boards + Karma sweeps (survivor-biased)",
      budgets: "Helius free ~8 req/s shared with live hunt; GMGN free 5 weight/s; GeckoTerminal throttled to ~5 req/min; X paid",
    },
    exit_rule: { right: "+93% mean", wrong: "-2.5% mean (likely -8..-12% without survivor bias)", breakeven_precision: "3-10%" },
  };
  const opts = Object.fromEntries(Object.entries(OPTIONS).map(([k, v]) => [k, `${v.title}: ${v.detail} Cost: ${v.cost}.`]));

  // Call 1: per-option judgments (isolated nouls) + round 5 choice + meta questions.
  const q1: Record<string, unknown> = {
    round5: { type: "choice", instructions: "Which single round design should run next to most increase out-of-sample lift of the pre-pump zone detector, given `history`?", criteria: opts },
    achievable_onchain_only: { type: "noul", instructions: "Given `history`, is lift of 12x or more over the base rate achievable using on-chain data alone (no social/attention data)?" },
    sample_starved: { type: "noul", instructions: "Given `history`, is the main reason for weak lift too few confirmed pumps (68), rather than missing features?" },
  };
  for (const k of Object.keys(OPTIONS)) {
    q1[`lift12_${k}`] = { type: "noul", instructions: `If the lab runs this round, will out-of-sample lift exceed 12x? Round: ${opts[k]}` };
    q1[`feasible_${k}`] = { type: "noul", instructions: `Can this round be completed within the free data budgets in \`history.data_limits\` within 24 hours? Round: ${opts[k]}` };
  }
  const a1 = await ask({ history }, q1);
  const r5 = a1.answers.round5?.choice ?? "";
  // Call 2: round 6 given round 5.
  const rest = Object.fromEntries(Object.entries(opts).filter(([k]) => k !== r5));
  const a2 = await ask({ history, round5_chosen: opts[r5] }, {
    round6: { type: "choice", instructions: "Round 5 is `round5_chosen`. Which round design should follow as round 6 to compound the improvement?", criteria: rest },
    combine: { type: "noul", instructions: "Should rounds 5 and 6 be evaluated together as one combined model (rather than separately)?" },
  });
  const r6 = a2.answers.round6?.choice ?? "";

  const ranked = Object.keys(OPTIONS)
    .map((k) => ({ k, lift12: a1.answers[`lift12_${k}`]?.noul ?? 0, feasible: a1.answers[`feasible_${k}`]?.noul ?? 0 }))
    .sort((x, y) => y.lift12 * y.feasible - x.lift12 * x.feasible);
  const plan = {
    t: Math.floor(Date.now() / 1000),
    round5: { id: r5, ...OPTIONS[r5], probabilities: a1.answers.round5?.probabilities },
    round6: { id: r6, ...OPTIONS[r6], probabilities: a2.answers.round6?.probabilities },
    evaluate_together: a2.answers.combine?.noul ?? null,
    meta: { achievable_onchain_only: a1.answers.achievable_onchain_only?.noul, sample_starved: a1.answers.sample_starved?.noul },
    ranking: ranked,
    pass_criteria: {
      primary: "blind, coin-grouped + time-split: lift at the top-2% threshold >= 12x with its 90% bootstrap interval above 6x",
      secondary: "channel-rule P&L per trade > 0 after 3% costs at that threshold, on >= 30 trades",
      kill: "if lift < 6x after both rounds, stop adding features and switch to forward collection (I)",
    },
    cost_usd: (a1.usage?.cost ?? 0) + (a2.usage?.cost ?? 0),
  };
  writeFileSync(path.join(LAB, "plan_r5_r6.json"), JSON.stringify(plan, null, 2));
  appendFileSync(path.join(LAB, "plans.jsonl"), JSON.stringify(plan) + "\n");
  const p = (x: number | undefined | null) => (x == null ? "?" : `${(x * 100).toFixed(0)}%`);
  console.log(`JEV ROUND PLAN\n  round 5: ${OPTIONS[r5]?.title} (${p(a1.answers.round5?.probabilities?.[r5])})\n  round 6: ${OPTIONS[r6]?.title} (${p(a2.answers.round6?.probabilities?.[r6])})`);
  console.log(`  evaluate together: ${p(plan.evaluate_together)} · 12x achievable on-chain only: ${p(plan.meta.achievable_onchain_only)} · sample-starved: ${p(plan.meta.sample_starved)}`);
  console.log("  per-option P(lift > 12x) × P(feasible in 24h):");
  for (const r of ranked) console.log(`    ${OPTIONS[r.k].title.padEnd(58)} lift12 ${p(r.lift12)} · feasible ${p(r.feasible)}`);
  console.log(`  pass: ${plan.pass_criteria.primary}; ${plan.pass_criteria.secondary}. Kill: ${plan.pass_criteria.kill}.`);
  console.log(`  cost $${plan.cost_usd.toFixed(5)}`);
}

if (process.argv[1]?.endsWith("plan.ts")) main().catch((e) => (console.error(e.message), process.exit(1)));
