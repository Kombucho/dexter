import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Jev reviews the lab. It doesn't predict coins; it judges the lab's output and decides what happens next.
 *
 * Input: data/lab/summary.json (analyze.ts): sample sizes per contrast, every top feature with its AUC and
 * 95% interval, how many false positives chance alone would produce, the combined model's out-of-sample
 * score, coverage (sources, chains) and data-quality counters. Jev answers typed questions with calibrated
 * probabilities (TypeSafe's Decisions API via OpenRouter); code does all the arithmetic, Jev only judges.
 *
 * Its `next_action` is the lab's steering wheel: lab/loop.ts executes it when it can be automated.
 * Every review is appended to data/lab/reviews.jsonl, so the lab's decisions have an audit trail.
 */
const ENDPOINT = "https://openrouter.ai/api/alpha/decisions";
const MODEL = "typesafe/jev-1.13";
const LAB = path.join(process.cwd(), "data", "lab");

export const ACTIONS = {
  collect_more_solana: "More Solana coins are needed: too few winners or non-winners for the intervals to be narrow.",
  wait_for_stream: "The unbiased stream sample is too young: wait for more launches to age past 24h before trusting base rates.",
  add_evm_chains: "Solana findings look usable; extend the same study to EVM launchpads (Robinhood Chain, BNB) to test whether the pattern transfers.",
  fix_data_quality: "The data-quality counters or implausible values suggest a measurement problem that must be fixed before any finding can be trusted.",
  add_feature_family: "The sample is adequate but nothing separates winners well: the right signal is probably not measured yet; add a new family of features.",
  ship_rule: "At least one finding is strong, replicated across contrasts and survives its interval: it is ready to become a Dexter trigger rule.",
} as const;
export type Action = keyof typeof ACTIONS;

export interface Review {
  t: number;
  evidence_sufficient: number | null;
  next_action: Action | null;
  next_action_probs: Record<string, number> | null;
  weakest_finding: string | null;
  data_quality: number | null;
  cost_usd: number | null;
}

export async function review(): Promise<Review> {
  const key = process.env.JEV_API_KEY;
  if (!key) throw new Error("JEV_API_KEY missing from .env.local");
  const summary = JSON.parse(readFileSync(path.join(LAB, "summary.json"), "utf8"));

  // Candidates for "weakest finding": every top feature Jev can see, plus an explicit none.
  const names = new Set<string>();
  for (const c of summary.contrasts ?? []) for (const f of c.top_features ?? []) if (f.interval_excludes_coin_flip) names.add(`${c.name}: ${f.feature}`);
  const weakest: Record<string, string> = { none: "No finding stands out as likely spurious, or there are no findings." };
  for (const n of [...names].slice(0, 12)) weakest[n] = `The finding "${n}" is the most likely to be a false positive or an artefact.`;

  const questions = {
    evidence_sufficient: {
      type: "noul",
      instructions:
        "`lab` summarises a study of which measurable features separate zones (or coins) that preceded a pump from comparable ones that did not; `lab.study` says which. Is this evidence strong enough to change how a trading agent decides which coins to examine? Require findings that exclude a coin-flip AUC of 0.5, on enough winners AND non-winners, beyond what chance alone would produce (`expected_false_positives`), ideally replicated in more than one contrast. Each analysed contrast carries a `pass_test`: the lab's target is an out-of-sample top-20% lift whose 90% interval stays above 1x with calibration error under 10 points; a contrast that fails it is not evidence.",
    },
    next_action: { type: "choice", instructions: "What should the lab do next?", criteria: ACTIONS },
    weakest_finding: { type: "choice", instructions: "Which reported finding is the most likely to be spurious?", criteria: weakest },
    data_quality: {
      type: "score",
      instructions: "How trustworthy is the measurement behind this study (sample balance, outcome window, data-quality counters)?",
      criteria: ["Unusable", "Poor", "Adequate", "Good", "Excellent"],
    },
  };

  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-title": "Dexter lab review" },
    body: JSON.stringify({ model: MODEL, state: { lab: summary }, questions }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`jev ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const j = (await res.json()) as {
    answers: Record<string, { noul?: number; choice?: string; score?: number; probabilities?: Record<string, number> }>;
    usage?: { cost?: number };
  };
  const r: Review = {
    t: Math.floor(Date.now() / 1000),
    evidence_sufficient: j.answers.evidence_sufficient?.noul ?? null,
    next_action: (j.answers.next_action?.choice as Action) ?? null,
    next_action_probs: j.answers.next_action?.probabilities ?? null,
    weakest_finding: j.answers.weakest_finding?.choice ?? null,
    data_quality: j.answers.data_quality?.score ?? null,
    cost_usd: j.usage?.cost ?? null,
  };
  appendFileSync(path.join(LAB, "reviews.jsonl"), JSON.stringify({ ...r, summary_generated_t: summary.generated_t }) + "\n");
  return r;
}

export function printReview(r: Review) {
  const probs = r.next_action_probs
    ? Object.entries(r.next_action_probs)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k} ${(v * 100).toFixed(0)}%`)
        .join(" · ")
    : "";
  console.log(`\nJEV REVIEW`);
  console.log(`  evidence sufficient:  ${r.evidence_sufficient === null ? "?" : `${(r.evidence_sufficient * 100).toFixed(0)}%`}`);
  console.log(`  data quality:         ${r.data_quality ?? "?"} / 4 (0 unusable … 4 excellent)`);
  console.log(`  weakest finding:      ${r.weakest_finding}`);
  console.log(`  next action:          ${r.next_action}  (${probs})`);
  if (r.next_action) console.log(`                        ${ACTIONS[r.next_action]}`);
  console.log(`  cost:                 $${(r.cost_usd ?? 0).toFixed(5)}`);
}

if (process.argv[1]?.endsWith("review.ts")) {
  if (!existsSync(path.join(LAB, "summary.json"))) {
    console.log("no data/lab/summary.json yet: run `npm run lab:analyze` first");
    process.exit(1);
  }
  review().then(printReview).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
