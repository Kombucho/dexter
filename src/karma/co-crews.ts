import { readCorpus } from "./corpus";

/** Crews across coins (scripts/co-crews.ts → seed/co_crews.json). Only pattern and proven crews are ever shown. */
export interface CoCrew {
  id: number;
  tier: "suspect" | "pattern" | "proven";
  wallets: string[];
  coins: Array<{ mint: string; symbol: string | null; members: string[]; roles: string[] }>;
  together: number;
  min_pair: number;
  min_ratio: number;
  funder?: { wallet: string; funded: string[] };
}
export interface CoCrews {
  generated_at: string;
  read: { coins: number; wallets: number; active: number; bots: number };
  bar: { suspect: number; pattern: number; ratio: number; bot_coins: number };
  tiers: { proven: number; pattern: number; suspect: number };
  crews: CoCrew[];
}

let _c: CoCrews | null | undefined;
export function coCrews(): CoCrews | null {
  if (_c !== undefined) return _c;
  try {
    _c = JSON.parse(readCorpus("seed", "co_crews.json")) as CoCrews;
  } catch {
    _c = null;
  }
  return _c;
}

/** The shown crews (pattern or proven) with members among the given wallets. */
export function crewsAmong(wallets: Iterable<string>): Array<{ crew: CoCrew; here: string[] }> {
  const set = new Set(wallets);
  return (coCrews()?.crews ?? [])
    .filter((c) => c.tier !== "suspect")
    .map((crew) => ({ crew, here: crew.wallets.filter((w) => set.has(w)) }))
    .filter((x) => x.here.length > 0);
}

export const ROLE_WORD: Record<string, string> = {
  holder: "top holders",
  launch: "launch-block buyers",
  group: "identical-amount buyers",
  move: "drove a move",
  front_run: "front-ran a call",
};
