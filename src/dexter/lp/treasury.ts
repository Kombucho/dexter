/**
 * TREASURY: Pedro's operating rules for the bot's money, as plain code (never a model's call).
 *
 *   payout     once a WEEK (Pedro, 28 Sep: matches the weekly review, fewer transfers), profit above the high-water
 *              mark is split: ≥ SWEEP_SHARE goes to Pedro's wallet, the rest compounds. Losses must be won back
 *              before anything is paid out again. Payouts under MIN_PAYOUT_SOL roll over to the next week.
 *   hot cap    if equity passes MAX_HOT_MULTIPLE × the funded amount, the excess goes to Pedro at once, any day,
 *              so the hot wallet never holds more than it needs.
 *   compound   (Pedro, 28 Sep: "I don't want a salary out of it, I need it profitable over years") below
 *              COMPOUND_UNTIL_SOL nothing is paid out: all profit is reinvested, and the hot cap is at least that
 *              milestone. From the milestone on, the weekly payout (≥ SWEEP_SHARE) resumes, unless Pedro moves it.
 *   costs      infrastructure (Fly, OpenRouter/Jev, APIs) is booked daily against the bot's equity, so its
 *              reported performance is net of what it costs to run. Pedro pays the bills from his share.
 *   sizing     one position ≤ MAX_POSITION_SHARE of equity, ≤ MAX_OPEN open.
 *   daily stop equity (marked to market) −DAILY_LOSS from the day's start → close everything, pause 24h.
 *   kill       −KILL_DRAWDOWN from the high-water mark → stop until Pedro restarts it by hand.
 * In paper mode the payout moves nothing; it is booked so the policy is tested before real money.
 */
export const POLICY = {
  SWEEP_SHARE: Math.max(0.5, Number(process.env.SWEEP_SHARE ?? 0.5)), // Pedro: "50% or more" returns
  SETTLE_EVERY_S: Number(process.env.SETTLE_EVERY_DAYS ?? 7) * 86400,
  MIN_PAYOUT_SOL: 0.1,
  MAX_HOT_MULTIPLE: 2,
  COMPOUND_UNTIL_SOL: Number(process.env.COMPOUND_UNTIL_SOL ?? 0),
  // Concentration (Pedro, 28 Sep: "2-3 larger positions instead of micro positions"). Env-configurable so live
  // switches by config only: conviction mode = LP_MAX_OPEN=3, LP_POSITION_SHARE=0.3.
  MAX_POSITION_SHARE: Number(process.env.LP_POSITION_SHARE ?? 0.1),
  MAX_OPEN: Number(process.env.LP_MAX_OPEN ?? 8),
  // Rent a 180-bin position locks (0.105 SOL measured on-chain 28 Sep, refunded on close) + a fee buffer: sizing
  // must leave room so MAX_OPEN × (size + rent) + buffer ≤ equity.
  RENT_PER_POSITION_SOL: Number(process.env.LP_RENT_SOL ?? 0.105),
  FEE_BUFFER_SOL: 0.05,
  DAILY_LOSS: Number(process.env.LP_DAILY_LOSS ?? 0.1),
  KILL_DRAWDOWN: Number(process.env.LP_KILL_DRAWDOWN ?? 0.3),
  INFRA_SOL_PER_DAY: Number(process.env.INFRA_SOL_PER_DAY ?? 0.003), // ≈ Fly + Jev + APIs at ~$120/SOL
  MIN_POSITION_SOL: 0.1,
};

export interface Treasury {
  funded: number; // what Pedro put in (for the hot-wallet cap)
  lastCostBook?: number;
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
  return { funded: startSol, lastCostBook: now, equity: startSol, hwm: startSol, swept: 0, costs: 0, lastSettle: now, dayStart: { t: now, equityMtm: startSol }, pausedUntil: 0, killed: false, events: [{ t: now, ev: "funded", sol: startSol }] };
}

/**
 * Size for a new position, or 0 if the rules say no. `opts` overrides share/maxOpen (paper's conviction variant runs
 * 3 × 30% beside the 8 × 10% variants in one process). The rent-aware cap keeps maxOpen full-size positions
 * affordable: size ≤ (equity − buffer) / maxOpen − rent.
 */
/**
 * SIZE LADDER (Pedro, 28 Sep): big conviction bets now, but never bigger than today's bet in absolute terms until
 * the wallet has grown enough that such a bet is only 5-10% of it; then 5%; and once a bet that size would be 1%
 * of the wallet, go safe (small positions, spread).
 *   equity × 30% ≤ cap        → 30% (today: 4.7 SOL → ~1.41 SOL bets)
 *   cap is 30%..5% of equity  → fixed cap (the bet stops growing while the wallet grows ~4.7 → ~28 SOL)
 *   cap < 5% of equity        → 5% of equity, up to 100 × cap (~141 SOL)
 *   beyond                    → SAFE: 1% positions, up to 30 open
 * On with LP_SIZE_LADDER=1; the cap is LP_BET_CAP_SOL.
 */
export function ladder(equity: number): { share: number; maxOpen: number; phase: string } {
  const cap = Number(process.env.LP_BET_CAP_SOL ?? 1.41);
  const tier = Number(process.env.LP_LADDER_SHARE ?? 0.3);
  const tierOpen = Number(process.env.LP_LADDER_OPEN ?? 3);
  if (equity * tier <= cap) return { share: tier, maxOpen: tierOpen, phase: `conviction_${Math.round(tier * 100)}pct` };
  if (cap / equity >= 0.05) return { share: cap / equity, maxOpen: Math.min(10, Math.floor(0.9 / (cap / equity))), phase: "fixed_cap" };
  if (equity < cap * 100) return { share: 0.05, maxOpen: 10, phase: "5pct" };
  return { share: 0.01, maxOpen: 30, phase: "safe_1pct" };
}

export function positionSize(tr: Treasury, openCount: number, now: number, opts: { share?: number; maxOpen?: number } = {}): number {
  if (process.env.LP_SIZE_LADDER === "1") {
    const l = ladder(tr.equity);
    opts = { share: l.share, maxOpen: l.maxOpen };
  }
  const maxOpen = opts.maxOpen ?? POLICY.MAX_OPEN;
  if (tr.killed || now < tr.pausedUntil || openCount >= maxOpen) return 0;
  const s = Math.min(tr.equity * (opts.share ?? POLICY.MAX_POSITION_SHARE), (tr.equity - POLICY.FEE_BUFFER_SOL) / maxOpen - POLICY.RENT_PER_POSITION_SOL);
  // Round DOWN: toFixed rounded 0.469985 up to 0.47, which the guard (rightly) refused as > 10% of equity.
  const down = Math.floor(s * 1e4) / 1e4;
  return down >= POLICY.MIN_POSITION_SOL ? down : 0;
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
    // HOLD ENGINE (Pedro, 28 Sep: swordcat was sold at −20% by the daily stop and was +5% above entry 15 min later):
    // the daily stop only pauses NEW opens; open positions stay with Jev's conviction checks. The kill switch
    // (−KILL_DRAWDOWN from the high-water mark) is the only rule that closes everything.
    tr.events.push({ t: now, ev: "daily_stop", sol: mtm, note: `−${(POLICY.DAILY_LOSS * 100).toFixed(0)}% on the day: no new opens for 24h, open positions held` });
    return "ok";
  }
  return "ok";
}

/**
 * Settlement. Infrastructure is booked daily; the payout runs weekly (SETTLE_EVERY_S), except the hot-wallet cap,
 * which sweeps the excess above MAX_HOT_MULTIPLE × funded whenever it's reached.
 */
export function settle(tr: Treasury, now: number): { paid: number } {
  tr.funded ??= tr.hwm;
  tr.lastCostBook ??= tr.lastSettle;
  const days = (now - tr.lastCostBook) / 86400;
  if (days >= 1) {
    const cost = +(POLICY.INFRA_SOL_PER_DAY * days).toFixed(6);
    tr.equity -= cost;
    tr.costs += cost;
    tr.lastCostBook = now;
  }
  // After the milestone, 50% keeps compounding, so the cap must leave room to grow (2x the milestone).
  const cap = Math.max(tr.funded * POLICY.MAX_HOT_MULTIPLE, POLICY.COMPOUND_UNTIL_SOL * POLICY.MAX_HOT_MULTIPLE);
  if (tr.equity > cap) {
    const paid = +(tr.equity - cap).toFixed(6);
    tr.equity -= paid;
    tr.swept += paid;
    tr.hwm = Math.min(tr.hwm, tr.equity);
    tr.events.push({ t: now, ev: "payout", sol: paid, note: `hot-wallet cap: equity above ${POLICY.MAX_HOT_MULTIPLE}x funded, excess swept` });
    return { paid };
  }
  if (now - tr.lastSettle < POLICY.SETTLE_EVERY_S) return { paid: 0 };
  if (tr.equity < POLICY.COMPOUND_UNTIL_SOL) {
    // Compounding: everything stays in; the high-water mark follows equity so payouts later only count new profit.
    tr.hwm = Math.max(tr.hwm, tr.equity);
    tr.lastSettle = now;
    tr.events.push({ t: now, ev: "settle", sol: 0, note: `compounding: ${tr.equity.toFixed(3)} of ${POLICY.COMPOUND_UNTIL_SOL} SOL, nothing paid` });
    return { paid: 0 };
  }
  const profit = tr.equity - tr.hwm;
  const due = profit * POLICY.SWEEP_SHARE;
  if (profit <= 0 || due < POLICY.MIN_PAYOUT_SOL) {
    tr.lastSettle = now;
    tr.events.push({ t: now, ev: "settle", sol: 0, note: profit <= 0 ? `below high-water mark by ${(-profit).toFixed(4)} SOL, nothing paid` : `payout ${due.toFixed(4)} SOL < ${POLICY.MIN_PAYOUT_SOL} minimum, rolls over` });
    return { paid: 0 };
  }
  const paid = +due.toFixed(6);
  tr.equity -= paid;
  tr.swept += paid;
  tr.hwm = tr.equity;
  tr.lastSettle = now;
  tr.events.push({ t: now, ev: "payout", sol: paid, note: `${(POLICY.SWEEP_SHARE * 100).toFixed(0)}% of ${profit.toFixed(4)} SOL weekly profit; ${(profit - paid).toFixed(4)} compounds` });
  return { paid };
}
