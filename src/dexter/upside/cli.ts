/**
 * Shadow upside commands. No orders.
 *
 *   npm run upside:collect   features and scores for signals hunt has recorded
 *   npm run upside:grade     resolve the 60-minute label, including rugs
 *   npm run upside:train     validation threshold, test confirmation, kill-switch policy
 *   npm run upside:eval      three-way report on the test slice
 */
import { enrichPending, formatAssembly, gradePending, loadAssembly, trainPolicy, upsideOpts } from "./pipeline";

const [cmd, arg] = process.argv.slice(2);
const primary = arg === "rules" || arg === "jev" ? arg : "jev";

if (cmd === "collect") {
  enrichPending().catch((e) => {
    console.error(e);
    process.exit(1);
  });
} else if (cmd === "grade") {
  gradePending().catch((e) => {
    console.error(e);
    process.exit(1);
  });
} else if (cmd === "train") {
  try {
    console.log(formatAssembly(trainPolicy()));
  } catch (e) {
    console.error(e);
    process.exit(1);
  }
} else if (cmd === "eval") {
  try {
    const o = upsideOpts();
    console.log(formatAssembly(loadAssembly({ primary, targetHit: o.targetHit, minPicks: o.minPicks })));
  } catch (e) {
    console.error(e);
    process.exit(1);
  }
} else {
  console.log("usage: upside collect | grade | train | eval [jev|rules]");
}
