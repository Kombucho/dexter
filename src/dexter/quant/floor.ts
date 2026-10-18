/**
 * Three populations, never one knob (17 Oct). One UNIVERSE constant used to decide all three, and when Pedro raised the
 * floor to $5M the drop model retrained on 129 reads with 1 drop and called itself AUC 1.00: blind, and vetoing.
 *
 *   ACT    what Dexter may call a buy / LP / watch on. Pedro, 17 Oct: "I won't trade any sub 5Million coins anymore".
 *   LEARN  what a model fits on: every read that shares the mechanism (a rug at $300k is a rug at $8M), so the widest
 *          honest sample. Changing ACT must never shrink it.
 *   JUDGE  where a model, a call or a lens is graded: where the money is, so ACT. Pedro: "we don't score any old calls
 *          sub 5 million mcap". A model is reported on LEARN's test split AND on JUDGE's slice of it.
 *
 * And a model earns its veto (TRUST): enough events in its out-of-sample test to mean anything, a real ranking skill,
 * else it is saved as a candidate and the last trusted one stays live; with none trusted, its number is not used.
 */
// 18 Oct: Pedro lowered the floor to $2M ("let's change to 2 million mcap minimum"); was $5M from 17 Oct
export const ACT = { minAgeH: 1, minMcap: 2_000_000 };
export const FLOOR = `$${ACT.minMcap / 1e6}M`;
export const LEARN = { minAgeH: 1, minMcap: 200_000 };
export const JUDGE = ACT;
export const TRUST = { minEvents: 10, minEventCoins: 8, minAuc: 0.65 };

export const MIN_TRADE_MCAP = ACT.minMcap;
export const belowFloor = (mcap: number) => !(mcap >= ACT.minMcap);
export const floorWhy = (mcap: number) => `mcap $${(mcap / 1e6).toFixed(1)}M < $${ACT.minMcap / 1e6}M floor`;
export const inJudge = (mcap: number) => mcap >= JUDGE.minMcap;

/** Does an out-of-sample test earn a model its veto? Returns the verdict and, when not, why. */
export function trustOf(t: { events: number; event_coins: number; auc: number | null | undefined }) {
  const why: string[] = [];
  if (t.events < TRUST.minEvents) why.push(`${t.events} events in test < ${TRUST.minEvents}`);
  if (t.event_coins < TRUST.minEventCoins) why.push(`${t.event_coins} coins with an event < ${TRUST.minEventCoins}`);
  if (!(typeof t.auc === "number" && t.auc >= TRUST.minAuc)) why.push(`AUC ${t.auc?.toFixed?.(2) ?? "n/a"} < ${TRUST.minAuc}`);
  return { trusted: why.length === 0, why };
}

/**
 * Coins Pedro never trades, whatever any read says (hardcoded, like the floor). Pedro, 17 Oct, on TRUMP after Karma's
 * re-read called its holders clean: "no trump isn't clean at all, the richest insiders are out there, avoid trump coin
 * please like hardcoded". Karma's holder scan can't see this: the insider allocations sit in locks and vesting
 * contracts it counts as infrastructure, and the insiders' reach is off-chain.
 * Discovery skips them, theses list them as avoided without a read, the ledger refuses buy / LP / watch on them.
 */
export const AVOID: Record<string, string> = {
  "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN": "TRUMP: Pedro's hard avoid (insiders; Karma's clean read is blind to locked/vesting insider supply)",
};
export const avoided = (mint: string | null | undefined) => (mint ? AVOID[mint] ?? null : null);
