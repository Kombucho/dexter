import { buildDossier, jevAsk, summary, type Dossier } from "./dossier";
import type { Pool } from "./meteora";
import { features, feeRate30m, vettedCandidates, type Candidate } from "./strategy";

/**
 * CONVICTION LP (Pedro, 28 Sep): "Jev should decide, based on the whole data, where to open an LP with high fees;
 * let's not spread: 2-3 larger positions; when we're on the lower end of the bins, run the Karma infrastructure to
 * see if that's temporary and there's still conviction; stay in coins that go from the lower to the upper part of
 * the pool, then out."
 *
 *   pick        the top CANDIDATES vetted pools with base fee ≥ 2% (real positions: +0.85%/day of capital in 2-5%
 *               pools vs +0.14% in 0-1%) each get a full dossier (lp/dossier.ts); Jev chooses one (or none) and gives
 *               each a P(profitable over 24h). Open only if the chosen one's P ≥ PICK_MIN.
 *   lower bins  while price sits in the lower half of the range (or value < 90% of size), every CHECK_EVERY ticks a
 *               fresh dossier + since-entry deltas go to Jev: cut only at P(cut) ≥ CUT_MIN. No other soft exit fires
 *               down there; hard exits still do (range break, −35%, crash, blacklist seller).
 *   round trip  once a position has been low, coming back to the top of the range (≥ 98% of entry) closes it.
 *   upper half  trail exits (momentum fade; profit lock, suppressed while riding back up on an active hold).
 * Every pick and check is logged with the whole dossier and Jev's answers (the audit trail).
 */
export const CONVICTION = {
  MIN_BASE_FEE: 2,
  CANDIDATES: 6,
  PICK_MIN: 0.55,
  CUT_MIN: 0.6,
  CHECK_EVERY: 3, // ticks (15 min at the 5-min tick)
  BINS: 180,
  SHARE: 0.3, // 3 × 30%: "2-3 larger positions instead of micro positions"
  MAX_OPEN: 3,
  MAX_HOLD_H: 96, // round trips take days; the 24h time limit would cut them short
  LOW_RATIO: 0.8,
  TOP_RATIO: 0.98,
};

const STRATEGY =
  "SOL-sided Spot liquidity on a Meteora DLMM meme pool, 180 bins BELOW the current price, held hours to days. It earns the pool's fees while price trades inside the range; if price falls, the position gradually buys the token (impermanent loss) and profits if price returns up the range. Few, larger positions: pick only a pool with real conviction.";

export interface Baseline { t: number; holders: number | null; top10: { owner: string; ui: number }[]; smart: number | null; feeRate: number; c72: number | null }
export interface ConvState { baseline: Baseline | null; wasLow: boolean; minRatio: number; holdActive: boolean; lastCheckTick: number; checks: number; lastPCut: number | null }

const compact = (d: Dossier) => {
  const { top10, ...rest } = d;
  return { ...rest, top10_sum: +top10.reduce((a, h) => a + h.ui, 0).toFixed(0) };
};

export const baselineOf = (d: Dossier, x: Pool): Baseline => ({
  t: Math.floor(Date.now() / 1000),
  holders: (d.holders?.count as number | null) ?? null,
  top10: d.top10,
  smart: d.smart_lps,
  feeRate: feeRate30m(x),
  c72: d.callouts?.c72 ?? null,
});

/** Jev picks one pool (or none) from full dossiers. */
export async function convictionPick(held: Set<string>, log: (e: Record<string, unknown>) => void): Promise<{ c: Candidate; d: Dossier; p: number } | null> {
  const cands = await vettedCandidates(held, log, { minBaseFee: CONVICTION.MIN_BASE_FEE, n: CONVICTION.CANDIDATES });
  if (!cands.length) {
    log({ ev: "conviction_pick", result: "no_candidates" });
    return null;
  }
  const dossiers: Dossier[] = [];
  for (const c of cands) dossiers.push(await buildDossier(c.x, c.f, c.s));
  const usable = dossiers.filter((d) => !d.blacklist.veto);
  if (!usable.length) {
    log({ ev: "conviction_pick", result: "all_blacklisted", dossiers: dossiers.map(compact) });
    return null;
  }
  const criteria: Record<string, string> = { none: "None of these pools is a good enough LP entry right now; wait." };
  for (const d of usable) criteria[d.id] = summary(d);
  const questions: Record<string, unknown> = {
    pick: {
      type: "choice",
      instructions: "Given `strategy` and the `candidates` dossiers, which ONE pool is the best SOL-sided LP entry now (fees earned minus impermanent loss over the next 24h, weighing fee tier and flow, accumulation/loading signals (the loading model is a ~3x historical tilt, not a certainty: discount it when flagged young or pool-volume), smart LPs present, holder quality, sell pressure, creator/insider behaviour, callouts)? Choose none if no pool is convincing.",
      criteria,
    },
  };
  for (const d of usable) questions[`p_${d.id}`] = { type: "noul", instructions: `Will a SOL-sided LP position in ${d.name} (dossier id ${d.id}) be profitable over the next 24h?` };
  const j = await jevAsk("Dexter conviction pick", { strategy: STRATEGY, candidates: usable.map(compact) }, questions);
  const choice = j?.answers.pick?.choice ?? null;
  const probs = Object.fromEntries(usable.map((d) => [d.id, j?.answers[`p_${d.id}`]?.noul ?? null]));
  const chosen = usable.find((d) => d.id === choice) ?? null;
  const p = chosen ? (probs[chosen.id] ?? 0) : 0;
  const ok = !!chosen && p >= CONVICTION.PICK_MIN;
  log({ ev: "conviction_pick", result: ok ? "open" : chosen ? "below_threshold" : j ? "none" : "jev_unavailable", choice, p_choice: p, probs, choice_probs: j?.answers.pick?.probabilities ?? null, cost: j?.usage?.cost ?? null, dossiers: dossiers.map(compact) });
  if (!ok) return null;
  return { c: cands.find((c) => c.x.address.slice(0, 6) === chosen!.id)!, d: chosen!, p };
}

export const newConv = (b: Baseline | null): ConvState => ({ baseline: b, wasLow: false, minRatio: 1, holdActive: false, lastCheckTick: -1e9, checks: 0, lastPCut: null });

/** The fields a step reads and updates (paper's Pos and the live runner's LivePos both have them). */
interface PosView { id: string; name: string; entry: number; binStep: number; bins?: number; size: number; peakValue: number; peakFeeRate?: number; conv?: ConvState }

/**
 * One conviction step for an open position, after the hard exits. Returns the exit reason or null.
 * `valueWithFees` = position value including fees (paper: value + fees; live: value, which includes them).
 */
export async function convictionStep(p: PosView, m: { x: Pool; price: number; valueWithFees: number; hours: number; tickNo: number }, log: (e: Record<string, unknown>) => void): Promise<string | null> {
  const conv = (p.conv ??= newConv(null));
  const ratio = m.price / p.entry;
  conv.minRatio = Math.min(conv.minRatio, ratio);
  const bins = p.bins ?? CONVICTION.BINS;
  const midPrice = p.entry * (1 + p.binStep / 1e4) ** -(bins / 2);
  const lowerHalf = m.price < midPrice || m.valueWithFees < p.size * 0.9;
  if (lowerHalf || ratio <= CONVICTION.LOW_RATIO) conv.wasLow = true;
  if (conv.wasLow && m.price >= p.entry * CONVICTION.TOP_RATIO) return "round_trip";
  if (lowerHalf) {
    if (m.tickNo - conv.lastCheckTick < CONVICTION.CHECK_EVERY) return null;
    conv.lastCheckTick = m.tickNo;
    conv.checks++;
    const d = await buildDossier(m.x, await features(m.x), 0);
    const b = conv.baseline;
    const top10Now = new Map(d.top10.map((h) => [h.owner, h.ui]));
    const since = b
      ? {
          hours_since_entry: +m.hours.toFixed(1),
          holders_change_pct: b.holders && d.holders?.count ? +(((Number(d.holders.count) - b.holders) / b.holders) * 100).toFixed(1) : null,
          entry_top10_balance_change_pct: b.top10.length ? +(((b.top10.reduce((a, h) => a + (top10Now.get(h.owner) ?? 0), 0) - b.top10.reduce((a, h) => a + h.ui, 0)) / Math.max(1, b.top10.reduce((a, h) => a + h.ui, 0))) * 100).toFixed(1) : null,
          smart_lps_entry: b.smart,
          smart_lps_now: d.smart_lps,
          fee_rate_vs_entry: b.feeRate > 0 ? +(feeRate30m(m.x) / b.feeRate).toFixed(2) : null,
          callouts_72h_entry: b.c72,
          callouts_72h_now: d.callouts?.c72 ?? null,
        }
      : null;
    const position = { name: p.name, price_vs_entry: +ratio.toFixed(3), lowest_vs_entry: +conv.minRatio.toFixed(3), value_vs_size: +(m.valueWithFees / p.size).toFixed(3), range_bottom_vs_entry: +((1 + p.binStep / 1e4) ** -bins).toFixed(3), checks_so_far: conv.checks };
    const j = await jevAsk("Dexter conviction check", { strategy: STRATEGY, position, since_entry: since, dossier_now: compact(d) }, {
      cut: {
        type: "noul",
        instructions: "The position is in the lower half of its range. Is conviction broken (insiders/creator/blacklisted wallets selling, holders or top holders leaving, smart LPs gone, fee flow dead, attention gone) so that the price is unlikely to come back up the range, and the position should be CUT now rather than held for the return?",
      },
    });
    const pCut = j?.answers.cut?.noul ?? null;
    conv.lastPCut = pCut;
    conv.holdActive = !(pCut !== null && pCut >= CONVICTION.CUT_MIN);
    log({ ev: "conviction_check", id: p.id, name: p.name, p_cut: pCut, verdict: pCut === null ? "hold(jev_unavailable)" : conv.holdActive ? "hold" : "cut", position, since_entry: since, dossier: compact(d), cost: j?.usage?.cost ?? null });
    return conv.holdActive ? null : `conviction_cut_${pCut?.toFixed(2)}`;
  }
  // Upper half: trail exits; the profit lock stays off while an active hold rides back up from the lower bins.
  const rate = feeRate30m(m.x);
  p.peakFeeRate = Math.max(p.peakFeeRate ?? 0, rate);
  if (m.hours >= 1 && p.peakFeeRate > 0 && rate < 0.4 * p.peakFeeRate) return "momentum_fade";
  const gain = m.valueWithFees - p.size;
  const peakGain = p.peakValue - p.size;
  if (!(conv.wasLow && conv.holdActive) && peakGain >= 0.01 * p.size && gain < 0.75 * peakGain) return "trail_lock";
  return null;
}
