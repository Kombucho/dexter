/**
 * The menu for one coin at one moment. Capital arms can deploy. Watch and avoid
 * deploy nothing, so they tie sitting in SOL, and a tie stays in SOL.
 *
 * An arm is eligible only from its own past: at least 3 days, mean above 0,
 * the 90% interval of that mean above 0, drawdown inside 10%, worst decile
 * inside 5%, and at least half the days positive. The eligible arm with the
 * highest mean is the choice. Two arms with the same mean stay in SOL.
 */
export const CAPITAL_ARMS = ["lp_bid_ask_1h", "lp_spot_1h", "lp_longer_calm"] as const;
export type CapitalArm = (typeof CAPITAL_ARMS)[number];
export type Choice = "sol" | CapitalArm;

export type ArmRecord = {
  arm: CapitalArm;
  deployedDays: number;
  mean: number;
  ciLo: number;
  maxDrawdown: number;
  worstDecile: number;
  positiveShare: number;
};

export function armClears(a: ArmRecord): boolean {
  return a.deployedDays >= 3
    && a.mean > 0
    && a.ciLo > 0
    && a.maxDrawdown >= -0.1
    && a.worstDecile >= -0.05
    && a.positiveShare >= 0.5;
}

export function pickCapital(records: ArmRecord[]): Choice {
  const ok = records.filter(armClears);
  if (!ok.length) return "sol";
  const best = Math.max(...ok.map((a) => a.mean));
  const top = ok.filter((a) => a.mean === best);
  if (top.length !== 1) return "sol";
  return top[0].arm;
}

export function selectorSentence(choice: Choice): string {
  if (choice === "sol") return "selector: sit in SOL";
  if (choice === "lp_bid_ask_1h") return "selector: 1h SOL-below, Bid-Ask";
  if (choice === "lp_spot_1h") return "selector: 1h SOL-below, Spot";
  return "selector: longer SOL-below on a calm pool, Bid-Ask";
}
