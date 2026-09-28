/**
 * TREASURY: Pedro's operating rules for the bot's money, as plain code (never a model's call).
 *
 *   payout     once a day, profit above the high-water mark is split: ≥ SWEEP_SHARE goes to Pedro's wallet,
 *              the rest stays and compounds. Losses must be won back before anything is paid out again.
 *   costs      infrastructure (Fly, OpenRouter/Jev, APIs) is booked daily against the bot's equity, so its
 *              reported performance is net of what it costs to run. Pedro pays the bills from his share.
 *   sizing     one position ≤ MAX_POSITION_SHARE of equity, ≤ MAX_OPEN open.
 *   daily stop equity (marked to market) −DAILY_LOSS from the day's start → close everything, pause 24h.
 *   kill       −KILL_DRAWDOWN from the high-water mark → stop until Pedro restarts it by hand.
 * In paper mode the payout moves nothing; it is booked so the policy is tested before real money.
 */
export const POLICY = {
  SWEEP_SHARE: Math.max(0.5, Number(process.env.SWEEP_SHARE ?? 0.5)), // Pedro: "50% or more" returns
  SETTLE_EVERY_S: 24 * 3600,
  MAX_POSITION_SHARE: 0.1,
  MAX_OPEN: 8,
  DAILY_LOSS: 0.1,
  KILL_DRAWDOWN: 0.3,
  INFRA_SOL_PER_DAY: Number(process.env.INFRA_SOL_PER_DAY ?? 0.003), // ≈ Fly + Jev + APIs at ~$120/SOL
  MIN_POSITION_SOL: 0.1,
};

export interface Treasury {
  equity: number; // realized SOL the bot controls (excludes open positions' unrealized PnL)
  hwm: number; // high-water mark of equity after payouts
  swept: number; // total paid out to Pedro
  costs: number; // total infrastructure booked
  lastSettle: number;
  dayStart: { t: number; equityMtm: number };
  pausedUntil: number;
  killed: boolean;
  events: { t: number; ev: string; sol?: number; note?: string }[];
}

export function newTreasury(startSol: number, now: number): Treasury {
  return { equity: startSol, hwm: startSol, swept: 0, costs: 0, lastSettle: now, dayStart: { t: now, equityMtm: startSol }, pausedUntil: 0, killed: false, events: [{ t: now, ev: "funded", sol: startSol }] };
}

/** Size for a new position, or 0 if the rules say no. */
export function positionSize(tr: Treasury, openCount: number, now: number): number {
  if (tr.killed || now < tr.pausedUntil || openCount >= POLICY.MAX_OPEN) return 0;
  const s = tr.equity * POLICY.MAX_POSITION_SHARE;
  return s >= POLICY.MIN_POSITION_SOL ? +s.toFixed(4) : 0;
}

export function realize(tr: Treasury, pnlSol: number) {
  tr.equity = +(tr.equity + pnlSol).toFixed(6);
}

/**
 * Risk checks on marked-to-market equity (realized + open positions' unrealized PnL).
 * Returns "close_all" when positions must be closed now.
 */
export function riskCheck(tr: Treasury, unrealized: number, now: number): "ok" | "close_all" {
  const mtm = tr.equity + unrealized;
  if (now - tr.dayStart.t >= 86400) tr.dayStart = { t: now, equityMtm: mtm };
  if (!tr.killed && mtm <= tr.hwm * (1 - POLICY.KILL_DRAWDOWN)) {
    tr.killed = true;
    tr.events.push({ t: now, ev: "KILL", sol: mtm, note: `−${(POLICY.KILL_DRAWDOWN * 100).toFixed(0)}% from high-water mark ${tr.hwm.toFixed(3)}` });
    return "close_all";
  }
  if (now >= tr.pausedUntil && mtm <= tr.dayStart.equityMtm * (1 - POLICY.DAILY_LOSS)) {
    tr.pausedUntil = now + 86400;
    tr.events.push({ t: now, ev: "daily_stop", sol: mtm, note: `−${(POLICY.DAILY_LOSS * 100).toFixed(0)}% on the day, paused 24h` });
    return "close_all";
  }
  return "ok";
}

/** Daily settlement: book infrastructure, then pay out SWEEP_SHARE of profit above the high-water mark. */
export function settle(tr: Treasury, now: number): { paid: number } {
  if (now - tr.lastSettle < POLICY.SETTLE_EVERY_S) return { paid: 0 };
  const days = (now - tr.lastSettle) / 86400;
  const cost = +(POLICY.INFRA_SOL_PER_DAY * days).toFixed(6);
  tr.equity -= cost;
  tr.costs += cost;
  tr.lastSettle = now;
  const profit = tr.equity - tr.hwm;
  if (profit <= 0) {
    tr.events.push({ t: now, ev: "settle", sol: 0, note: `below high-water mark by ${(-profit).toFixed(4)} SOL, nothing paid` });
    return { paid: 0 };
  }
  const paid = +(profit * POLICY.SWEEP_SHARE).toFixed(6);
  tr.equity -= paid;
  tr.swept += paid;
  tr.hwm = tr.equity;
  tr.events.push({ t: now, ev: "payout", sol: paid, note: `${(POLICY.SWEEP_SHARE * 100).toFixed(0)}% of ${profit.toFixed(4)} SOL profit; ${(profit - paid).toFixed(4)} compounds` });
  return { paid };
}
