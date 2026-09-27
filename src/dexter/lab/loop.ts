import { spawnSync } from "node:child_process";
import { printReview, review, type Action } from "./review";

/**
 * The lab loop: build → analyze → Jev reviews → act on Jev's call, until Jev says the evidence is enough
 * or asks for something only a person can decide. Each step is the same npm script you'd run by hand, so
 * the loop never does anything the CLI can't.
 *
 *   collect_more_solana  rebuild with a wider GeckoTerminal window (graduates up to 72h old)
 *   fix_data_quality     re-read missing peaks (the only automatable fix); anything else stops the loop
 *   wait_for_stream      stop: the stream sample needs hours to age, re-run later
 *   add_evm_chains,
 *   add_feature_family,
 *   ship_rule            stop and hand back: these are design decisions, not chores
 */
const MAX_ROUNDS = Number(process.env.LAB_ROUNDS ?? 3);

const run = (script: string, env: Record<string, string> = {}, args: string[] = []) => {
  console.log(`\n$ npm run ${script} ${args.join(" ")}`);
  const r = spawnSync("npm", ["run", "-s", script, ...(args.length ? ["--", ...args] : [])], { stdio: "inherit", env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`${script} exited ${r.status}`);
};

async function main() {
  let lastAction: Action | null = null;
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    console.log(`\n══ lab round ${round}/${MAX_ROUNDS} ══`);
    run("lab:analyze");
    const r = await review();
    printReview(r);
    if ((r.evidence_sufficient ?? 0) >= 0.7 && r.next_action === "ship_rule") {
      console.log("\nJev: evidence is sufficient and a rule is ready. Stopping for a human decision.");
      return;
    }
    if (r.next_action === lastAction && (r.next_action === "collect_more_solana" || r.next_action === "fix_data_quality")) {
      console.log(`\nSame call twice (${r.next_action}) and the automated step didn't move it. Stopping.`);
      return;
    }
    lastAction = r.next_action;
    switch (r.next_action) {
      case "collect_more_solana":
        run("lab:build", { LAB_MAX_AGE_H: "72" });
        break;
      case "fix_data_quality":
        run("lab:build", {}, ["--repeak"]);
        break;
      default:
        console.log(`\nJev's call "${r.next_action}" needs a person (or hours of waiting). Stopping.`);
        return;
    }
  }
  console.log("\nRound limit reached.");
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
