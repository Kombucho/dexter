import { readFileSync } from "node:fs";
import path from "node:path";
import { buildDossier, insiderBalances, jevAsk, summary, type Dossier } from "./dossier";
import type { Pool } from "./meteora";
import { features, feeRate30m, vettedCandidates, type Candidate } from "./strategy";
import { chooseSetup, phaseSignals, SETUPS, type PhaseSignals, type Setup, type SetupId } from "./setups";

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
  CHECK_EVERY: 1, // ticks: every 5-min tick in the lower bins; the runner's 1-min watch forces one sooner on red flags
  BINS: 180,
  SHARE: 0.3, // 3 × 30%: "2-3 larger positions instead of micro positions"
  MAX_OPEN: 3,
  MAX_HOLD_H: 336, // hold engine: up to 14 days
  TAKE_PROFIT: 0.5, // Pedro: profit triggers at +50% at least
  // Pedro, 28 Sep ("we just killed possible more profits again"): OP was closed at +1.1% on retail selling + fee fade
  // alone. A thin-profit exit now needs (1) a HARD smart-side signal in the data (exitSignals), (2) Jev ≥ EXIT_MIN
  // (3) on EXIT_CONFIRM consecutive checks. Retail flow, flat price and fading fees are context, never a trigger.
  // FEE-DEAD EXIT (Pedro, 29 Sep: "hardcode the decisions that made you close them"; CALI/YAP). An LP is paid to
  // wait by fees; other LPs in our pools left within ~0.5h, when the burst ended. Underwater + fees under
  // FEE_DEAD_RATIO of the entry rate for FEE_DEAD_FOR_H (after FEE_DEAD_MIN_HOLD_H) = holding a falling bag for free:
  // out, no Jev vote. Positions in profit or still earning are untouched.
  FEE_DEAD_RATIO: 0.1,
  FEE_DEAD_FOR_H: 1,
  FEE_DEAD_MIN_HOLD_H: 2,
  EXIT_MIN: 0.7, // in-profit signal exit: Jev P(exit) bar
  EXIT_CONFIRM: 2, // consecutive checks at/above the bar
  EXIT_MIN_GAIN: 0.003, // "thin profit" floor: at least +0.3% so the close + swap back doesn't turn it into a loss
  EXIT_CHECK_EVERY: 1, // ticks (5 min)
  LOW_RATIO: 0.8,
  // Out of range ABOVE (price rose past the top bin): the position is all SOL and earns nothing. After this long,
  // close it (nothing to swap, ~0.0003 SOL) and give the slot back to Jev, which may re-pick the same pool at the
  // new price. Pedro, 28 Sep: LEVERAGE and GO sat idle above range right after opening.
  IDLE_ABOVE_MIN: 90,
  // PROFIT PROTECTION (Pedro, 28 Sep, after FROINK sat all-SOL above range at +20% while an insider cluster exited:
  // "can't risk going inactive on profit for 90 minutes and buying on the descending part"):
  ABOVE_BANK_MIN: 10, // in profit and above the range: bank after this long (a wick back in first banks at once)
  INSIDER_EXIT_PCT: 25, // in profit and the entry top-10 people have sold ≥ this % of their holdings: out, no vote
  TOP_RATIO: 0.98,
};

const STRATEGY =
  "SOL-sided Spot liquidity on a Meteora DLMM meme pool, 180 bins BELOW the current price, held hours to days. It earns the pool's fees while price trades inside the range; if price falls, the position gradually buys the token (impermanent loss) and profits if price returns up the range. Few, larger positions: pick only a pool with real conviction.";

/**
 * CALIBRATION ANCHORS (Pedro, 28 Sep: "anchor Jev with the base rates"). Without them Jev scored every candidate
 * ~0.40 while 82% of comparable real positions end profitable, so the 0.55 bar never cleared. Jev now sees the
 * historical outcome distribution of the same population (lp/base_rates.json: SOL-sided positions in ≥2%-fee pools)
 * and the median of today's candidates, and answers relative to them.
 */
const BASE_RATES = JSON.parse(readFileSync(path.join(process.cwd(), "src", "dexter", "lp", "base_rates.json"), "utf8")) as { population: string; stats: Record<string, Record<string, number>> };
const REFERENCE_NOTE =
  "Calibrate against `reference.historical`: an average position from this population was profitable about 82% of the time (86% at ≥120 bins), median +0.5%, worst 5% about −3% to −13%. Answer relative to that base rate: go ABOVE it only for clearly better-than-average setups, BELOW it for clear red flags. `reference.candidate_medians` shows what a typical candidate looks like today.";

function medians(ds: Dossier[]): Record<string, number> {
  const out: Record<string, number> = {};
  const keys = new Set(ds.flatMap((d) => Object.keys(d.pool_stats ?? {})));
  for (const k of keys) {
    const v = ds.map((d) => (d.pool_stats as Record<string, unknown>)[k]).filter((x): x is number => typeof x === "number").sort((a, b) => a - b);
    if (v.length) out[k] = +v[Math.floor(v.length / 2)].toFixed(5);
  }
  const lp = ds.map((d) => (d.loading as { pctl?: number } | null)?.pctl).filter((x): x is number => typeof x === "number").sort((a, b) => a - b);
  if (lp.length) out.loading_pctl = lp[Math.floor(lp.length / 2)];
  return out;
}

export interface Baseline { t: number; holders: number | null; top10: { owner: string; ui: number; account?: string; program?: boolean }[]; smart: number | null; feeRate: number; c72: number | null; bundlerPct?: number | null; smartWallets?: number | null; flow?: Record<string, number | boolean> | null }
/** What the previous exit check saw: each check's hard signals are CHANGES since then (Pedro, 28 Sep). */
export interface ExitSnap { t: number; top10Pct: number | null; smart: number | null; smartWallets: number | null; bundler: number | null; insiderUi?: Record<string, number>; gmgnSmartPct?: number | null; gmgnBundlerPct?: number | null; gmgnBundlerBought?: number | null }

/**
 * INSIDER SELLING between two reads, from the entry top-10 PEOPLE's balances (program-owned pools excluded):
 * tokens they hold less of now than at `prev` (default: their entry balances), valued at `price` SOL per token.
 */
export async function insiderSold(conv: ConvState, mint: string, price: number, prev?: Record<string, number>) {
  const hs = conv.baseline?.top10 ?? [];
  const now = await insiderBalances(mint, hs);
  const before = prev ?? Object.fromEntries(hs.filter((h) => !h.program).map((h) => [h.owner, h.ui]));
  let tok = 0;
  for (const [o, ui] of now) tok += Math.max(0, (before[o] ?? ui) - ui);
  const entryTotal = hs.filter((h) => !h.program).reduce((a, h) => a + h.ui, 0);
  let cumTok = 0; // since ENTRY, whatever `prev` is: the cluster-exit rule looks at the whole hold
  for (const h of hs) if (!h.program && now.has(h.owner)) cumTok += Math.max(0, h.ui - now.get(h.owner)!);
  return { soldSol: +(tok * price).toFixed(2), soldPctOfEntry: entryTotal > 0 ? +((tok / entryTotal) * 100).toFixed(1) : 0, cumPct: entryTotal > 0 ? +((cumTok / entryTotal) * 100).toFixed(1) : 0, now: Object.fromEntries(now) };
}
export interface ConvState { watchUi?: Record<string, number>; lastExitCheckTick?: number; exitStreak?: number; exitPrev?: ExitSnap; baseline: Baseline | null; wasLow: boolean; minRatio: number; holdActive: boolean; lastCheckTick: number; checks: number; lastPCut: number | null; aboveSince?: number | null; feeDeadSince?: number | null; pullArmed?: boolean; pullPeak?: number }

const compact = (d: Dossier) => {
  const { top10, ...rest } = d;
  return { ...rest, top10_sum: +top10.reduce((a, h) => a + h.ui, 0).toFixed(0) };
};
/** The dump read (lp/loading.ts DUMP) stays out of Jev's view unless the picker opts in (paper variant dumpread,
 *  29 Sep): live and the other variants keep deciding exactly as before until the ledger says it helps. */
const noDump = (d: Dossier): Dossier => (d.loading ? { ...d, loading: { ...d.loading, dump_pctl: undefined, dumped12h: undefined, dump_text: undefined } } : d);

export const baselineOf = (d: Dossier, x: Pool): Baseline => ({
  t: Math.floor(Date.now() / 1000),
  holders: (d.holders?.count as number | null) ?? null,
  top10: d.top10,
  smart: d.smart_lps,
  feeRate: feeRate30m(x),
  c72: d.callouts?.c72 ?? null,
  bundlerPct: (d.holders?.bundler_pct as number | null) ?? null,
  smartWallets: (d.holders?.smart_wallets as number | null) ?? null,
  flow: d.flow_2h,
});

/**
 * HARD exit signals: the only evidence that may close a position in profit before take-profit. Concrete, sized facts
 * about insiders/smart money/bundlers, and all of them FRESH (Pedro, 28 Sep: "if a decision is made every few minutes,
 * the signals should cover those minutes"): selling is read from the flow since the previous check, holder/smart/bundler
 * state as the change since the previous check (or since entry, for the first check). A sale an hour ago can't keep
 * confirming an exit; the 2-check confirmation needs new evidence both times. Entry-relative deltas stay as context.
 */
export function exitSignals(s: ReturnType<typeof sinceEntry>, recent: Record<string, number | boolean> | null | undefined, prev: ExitSnap | undefined, ins?: { soldSol: number; soldPctOfEntry: number }, co?: Dossier["gmgn_cohorts"]): string[] {
  if (!s) return [];
  const out: string[] = [];
  // GMGN cohorts vs the previous check (Pedro's signals, from GMGN's own labels): smart money holding ≥ 20% less;
  // bundlers holding ≥ 20% less (dumping), or not buying at all while selling (not pushing).
  const sm = co?.smart;
  const bu = co?.bundlers;
  if (sm && prev?.gmgnSmartPct && sm.holding_pct < 0.8 * prev.gmgnSmartPct) out.push(`gmgn_smart_money_exiting_${prev.gmgnSmartPct}_to_${sm.holding_pct}pct`);
  if (bu && prev?.gmgnBundlerPct && bu.holding_pct < 0.8 * prev.gmgnBundlerPct) out.push(`gmgn_bundlers_dumping_${prev.gmgnBundlerPct}_to_${bu.holding_pct}pct`);
  else if (bu && prev?.gmgnBundlerBought != null && bu.bought_usd <= prev.gmgnBundlerBought && bu.sold_last_15m > 0) out.push("gmgn_bundlers_not_pushing");
  // Insiders (entry top-10 people) by their BALANCES since the previous check: exact, whatever the pool's traffic.
  if (ins && (ins.soldSol >= 1 || ins.soldPctOfEntry >= 3)) out.push(`insiders_sold_${ins.soldSol}_sol_${ins.soldPctOfEntry}pct_${prev?.insiderUi ? "since_last_check" : "since_entry"}`);
  const f = recent;
  if (f) {
    const smartSold = ["sold_sol_by_smart_lps", "sold_sol_by_creator", "sold_sol_by_blacklisted"].reduce((a, k) => a + (Number(f[k]) || 0), 0);
    if (smartSold >= Math.max(1, 0.1 * (Number(f.sol_sold) || 0))) out.push(`smart_lps_creator_blacklisted_sold_${smartSold.toFixed(1)}_sol_in_${f.window_min}min`);
    if (f.creator_selling) out.push("creator_selling");
    if (Number(f.banned_selling) > 0) out.push("blacklisted_selling");
  }
  const p = prev ?? { t: 0, top10Pct: 0, smart: s.smart_lps_entry, smartWallets: s.smart_wallets_entry, bundler: s.bundler_pct_entry };
  if (p.smart && s.smart_lps_now !== null && s.smart_lps_now < p.smart) out.push(`smart_lps_${p.smart}_to_${s.smart_lps_now}`);
  if (p.smartWallets && s.smart_wallets_now !== null && s.smart_wallets_now < 0.9 * p.smartWallets) out.push(`smart_wallets_${p.smartWallets}_to_${s.smart_wallets_now}`);
  if (p.bundler && p.bundler > 0.02 && s.bundler_pct_now !== null && s.bundler_pct_now < 0.7 * p.bundler) out.push("bundlers_stopped_pushing");
  return out;
}

const snapOf = (s: ReturnType<typeof sinceEntry>): ExitSnap => ({ t: Math.floor(Date.now() / 1000), top10Pct: s?.entry_top10_balance_change_pct ?? null, smart: s?.smart_lps_now ?? null, smartWallets: s?.smart_wallets_now ?? null, bundler: s?.bundler_pct_now ?? null });

/** What changed since entry: the evidence for both the lower-bin cut and the in-profit exit. */
function sinceEntry(d: Dossier, b: Baseline | null, x: Pool, hours: number) {
  if (!b) return null;
  const top10Now = new Map(d.top10.map((h) => [h.owner, h.ui]));
  const people = b.top10.filter((h) => !h.program);
  const top10Entry = people.reduce((a, h) => a + h.ui, 0);
  return {
    hours_since_entry: +hours.toFixed(1),
    holders_change_pct: b.holders && d.holders?.count ? +(((Number(d.holders.count) - b.holders) / b.holders) * 100).toFixed(1) : null,
    entry_top10_balance_change_pct: people.length ? +(((people.reduce((a, h) => a + (top10Now.get(h.owner) ?? 0), 0) - top10Entry) / Math.max(1, top10Entry)) * 100).toFixed(1) : null,
    smart_lps_entry: b.smart,
    smart_lps_now: d.smart_lps,
    smart_wallets_entry: b.smartWallets ?? null,
    smart_wallets_now: (d.holders?.smart_wallets as number | null) ?? null,
    bundler_pct_entry: b.bundlerPct ?? null,
    bundler_pct_now: (d.holders?.bundler_pct as number | null) ?? null,
    flow_2h_entry: b.flow ?? null,
    flow_2h_now: d.flow_2h,
    fee_rate_vs_entry: b.feeRate > 0 ? +(feeRate30m(x) / b.feeRate).toFixed(2) : null,
    callouts_72h_entry: b.c72,
    callouts_72h_now: d.callouts?.c72 ?? null,
  };
}

/**
 * Jev picks one pool (or none) from full dossiers. With `setups` (LP_SETUPS=1), Jev then picks the SETUP for that
 * pool from its phase signals (lp/setups.ts); no setup that fits = no open.
 */
export async function convictionPick(held: Set<string>, log: (e: Record<string, unknown>) => void, opts: { setups?: boolean; minAgeH?: number; dumpRead?: boolean } = {}): Promise<{ c: Candidate; d: Dossier; p: number; setup?: Setup; pSetup?: number; phase?: PhaseSignals } | null> {
  const cands = await vettedCandidates(held, log, { minBaseFee: CONVICTION.MIN_BASE_FEE, n: CONVICTION.CANDIDATES, minAgeH: opts.minAgeH });
  if (!cands.length) {
    log({ ev: "conviction_pick", result: "no_candidates" });
    return null;
  }
  const dossiers: Dossier[] = [];
  for (const c of cands) {
    const d = await buildDossier(c.x, c.f, c.s);
    dossiers.push(opts.dumpRead ? d : noDump(d));
  }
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
  for (const d of usable) questions[`p_${d.id}`] = { type: "noul", instructions: `Will a SOL-sided LP position in ${d.name} (dossier id ${d.id}) be profitable over the next 24h? ${REFERENCE_NOTE}` };
  if (opts.dumpRead) (questions.pick as { instructions: string }).instructions += " The dump model's `dumped12h` is the historical chance of a ≤0.7x close within 12h (~5x lift at its top decile, 4.4% base); a big move DOWN is what kills a SOL-sided LP: treat a high dump read as the main risk unless flow and holders clearly argue otherwise.";
  (questions.pick as { instructions: string }).instructions += ` Rank the candidates against each other and against \`reference\`; ${REFERENCE_NOTE}`;
  const reference = { historical: BASE_RATES, candidate_medians: medians(usable) };
  const j = await jevAsk("Dexter conviction pick", { strategy: STRATEGY, reference, candidates: usable.map(compact) }, questions);
  const choice = j?.answers.pick?.choice ?? null;
  const probs = Object.fromEntries(usable.map((d) => [d.id, j?.answers[`p_${d.id}`]?.noul ?? null]));
  const chosen = usable.find((d) => d.id === choice) ?? null;
  const p = chosen ? (probs[chosen.id] ?? 0) : 0;
  const ok = !!chosen && p >= CONVICTION.PICK_MIN;
  log({ ev: "conviction_pick", result: ok ? "open" : chosen ? "below_threshold" : j ? "none" : "jev_unavailable", choice, p_choice: p, probs, choice_probs: j?.answers.pick?.probabilities ?? null, cost: j?.usage?.cost ?? null, dossiers: dossiers.map(compact) });
  if (!ok) return null;
  const c = cands.find((q) => q.x.address.slice(0, 6) === chosen!.id)!;
  if (!opts.setups) return { c, d: chosen!, p };
  const phase = await phaseSignals(c.x, chosen!);
  const su = await chooseSetup(chosen!, phase, log, p);
  if (!su) return null;
  return { c, d: chosen!, p, setup: su.setup, pSetup: su.p, phase };
}

export const newConv = (b: Baseline | null): ConvState => ({ baseline: b, wasLow: false, minRatio: 1, holdActive: false, lastCheckTick: -1e9, checks: 0, lastPCut: null });

/** The fields a step reads and updates (paper's Pos and the live runner's LivePos both have them). */
interface PosView { id: string; name: string; mint?: string; entry: number; binStep: number; bins?: number; binsAbove?: number; shape?: "sol" | "spot"; setup?: SetupId; size: number; peakValue: number; peakFeeRate?: number; conv?: ConvState }

/**
 * One conviction step for an open position, after the hard exits. Returns the exit reason or null.
 * `valueWithFees` = position value including fees (paper: value + fees; live: value, which includes them).
 */
export async function convictionStep(p: PosView, m: { x: Pool; price: number; valueWithFees: number; hours: number; tickNo: number }, log: (e: Record<string, unknown>) => void): Promise<string | null> {
  const conv = (p.conv ??= newConv(null));
  const ratio = m.price / p.entry;
  conv.minRatio = Math.min(conv.minRatio, ratio);
  const bins = p.bins ?? CONVICTION.BINS;
  const spot = p.shape === "spot";
  // SOL-only ranges sit entirely below the entry; two-sided spot ranges are centred on it.
  const midPrice = spot ? p.entry : p.entry * (1 + p.binStep / 1e4) ** -(bins / 2);
  // Two-sided: above the top bin the token half has all sold into the pump: bank it now.
  // (Pedro, 28 Sep: "profit triggers at 50% at least": no small-gain exits: no out-of-range-above bank, no round trip.)
  const lowerHalf = m.price < midPrice || m.valueWithFees < p.size * 0.9;
  if (lowerHalf || ratio <= CONVICTION.LOW_RATIO) conv.wasLow = true;
  // Above the top bin the position is all SOL and earns nothing: after IDLE_ABOVE_MIN it's closed to recycle the
  // capital (not a profit-take: there's no token left to gain on).
  const top = spot ? p.entry * (1 + p.binStep / 1e4) ** (p.binsAbove ?? bins / 2) : p.entry * (1 + p.binStep / 1e4);
  const above = m.price > top;
  const inProfit = m.valueWithFees - p.size > CONVICTION.EXIT_MIN_GAIN * p.size;
  if (!above) {
    // Came back INTO the range from above while in profit: the descent is starting and the range would now buy the
    // token on the way down. Bank before it does.
    if (conv.aboveSince && inProfit) return "fell_back_into_range_bank";
    conv.aboveSince = null;
  } else {
    conv.aboveSince ??= Math.floor(Date.now() / 1000);
    const aboveMin = (Date.now() / 1000 - conv.aboveSince) / 60;
    // All SOL, earning nothing, profit made: bank it (a pullback position waiting for its dip isn't in profit and
    // keeps the 90-minute idle rule).
    if (inProfit && aboveMin >= CONVICTION.ABOVE_BANK_MIN) return "above_range_bank";
    if (aboveMin >= CONVICTION.IDLE_ABOVE_MIN) return "out_above_idle";
  }
  const entryRate = conv.baseline?.feeRate ?? 0;
  const rateNow = feeRate30m(m.x);
  const nowS = Math.floor(Date.now() / 1000);
  if (entryRate > 0 && rateNow < CONVICTION.FEE_DEAD_RATIO * entryRate && m.valueWithFees < p.size) conv.feeDeadSince ??= nowS;
  else conv.feeDeadSince = null;
  if (conv.feeDeadSince && m.hours >= CONVICTION.FEE_DEAD_MIN_HOLD_H && nowS - conv.feeDeadSince >= CONVICTION.FEE_DEAD_FOR_H * 3600) {
    log({ ev: "exit_rule", id: p.id, name: p.name, rule: "fee_dead", fee_rate_vs_entry: +(rateNow / entryRate).toFixed(3), value_vs_size: +(m.valueWithFees / p.size).toFixed(3), dead_min: Math.round((nowS - conv.feeDeadSince) / 60), held_h: +m.hours.toFixed(1) });
    return "fee_dead";
  }
  if (lowerHalf) {
    if (m.tickNo - conv.lastCheckTick < CONVICTION.CHECK_EVERY) return null;
    conv.lastCheckTick = m.tickNo;
    conv.checks++;
    // Insider balances first: this also flags program-owned (pool) accounts in the entry top 10, so the since-entry
    // holder change isn't faked by pools (swordcat showed "top 10 −26%" from its two pool accounts; real: −0.8%).
    const ins = p.mint ? await insiderSold(conv, p.mint, m.price).catch(() => undefined) : undefined;
    const d = await buildDossier(m.x, await features(m.x), 0, { entryHolders: conv.baseline?.top10.filter((h) => !h.program).map((h) => h.owner), cohorts: true });
    const b = conv.baseline;
    const since = sinceEntry(d, b, m.x, m.hours);
    const position = { name: p.name, price_vs_entry: +ratio.toFixed(3), lowest_vs_entry: +conv.minRatio.toFixed(3), value_vs_size: +(m.valueWithFees / p.size).toFixed(3), range_bottom_vs_entry: +((1 + p.binStep / 1e4) ** -bins).toFixed(3), checks_so_far: conv.checks };
    const j = await jevAsk("Dexter conviction check", { strategy: STRATEGY, reference: { historical: BASE_RATES, note: "Most SOL-sided positions that dip recover: 82% of comparable positions still ended profitable. Cut only on concrete evidence that this one is different." }, position, insiders_since_entry: ins ? { entry_top10_people_sold_pct_of_holdings: ins.cumPct } : null, since_entry: since, dossier_now: compact(noDump(d)) }, {
      cut: {
        type: "noul",
        instructions: "The position is in the lower half of its range. Is conviction broken (insiders/creator/blacklisted wallets selling, holders or top holders leaving, smart LPs gone, fee flow dead, attention gone) so that the price is unlikely to come back up the range, and the position should be CUT now rather than held for the return? Judge flow by SOL size (2h swaps, LP transactions excluded), not wallet counts. `dossier_now.gmgn_cohorts` is GMGN's own labelling: how much of the supply smart money, bundlers and KOLs hold now, what they bought/sold (USD) and how many sold out; `insiders_since_entry` is the entry top-10 people's balance change. For a memecoin a FLAT market is weakness (Pedro): balanced or declining net SOL buying means no one is supporting the price; a recovery needs buyers clearly dominating again.",
      },
    });
    const pCut = j?.answers.cut?.noul ?? null;
    conv.lastPCut = pCut;
    conv.holdActive = !(pCut !== null && pCut >= CONVICTION.CUT_MIN);
    log({ ev: "conviction_check", id: p.id, name: p.name, p_cut: pCut, verdict: pCut === null ? "hold(jev_unavailable)" : conv.holdActive ? "hold" : "cut", position, since_entry: since, dossier: compact(noDump(d)), cost: j?.usage?.cost ?? null });
    return conv.holdActive ? null : `conviction_cut_${pCut?.toFixed(2)}`;
  }
  // Upper half: trail exits; the profit lock stays off while an active hold rides back up from the lower bins.
  const rate = feeRate30m(m.x);
  p.peakFeeRate = Math.max(p.peakFeeRate ?? 0, rate);
  // Hold engine: no momentum stop (a quiet pool is not a reason to leave a conviction hold).
  const gain = m.valueWithFees - p.size;
  const peakGain = p.peakValue - p.size;
  // EXIT ON SIGNALS (Pedro, 28 Sep: "TP shouldn't be only at 50%: if signals to go out arrive, like bundlers not
  // pushing, smart money exiting and any other relevant signal, we out even if profit is thin"). While the position is
  // in profit, every EXIT_CHECK_EVERY ticks Jev reads the same pool/wallet evidence (since-entry deltas) and decides
  // whether the move is over; at P(exit) ≥ EXIT_MIN it closes with whatever profit there is.
  if (gain > CONVICTION.EXIT_MIN_GAIN * p.size && m.tickNo - (conv.lastExitCheckTick ?? -1e9) >= CONVICTION.EXIT_CHECK_EVERY) {
    conv.lastExitCheckTick = m.tickNo;
    // Window = since the previous exit check (first check: last 5 min), clamped to 2..15 min.
    const nowS = Math.floor(Date.now() / 1000);
    const from = Math.min(nowS - 120, Math.max(nowS - 900, conv.exitPrev?.t ?? nowS - 300));
    const d = await buildDossier(m.x, await features(m.x), 0, { recentFrom: from, entryHolders: conv.baseline?.top10.filter((h) => !h.program).map((h) => h.owner), cohorts: true });
    const since = sinceEntry(d, conv.baseline, m.x, m.hours);
    const position = { name: p.name, setup: p.setup ?? null, gain_pct: +((gain / p.size) * 100).toFixed(2), peak_gain_pct: +((peakGain / p.size) * 100).toFixed(2), price_vs_entry: +ratio.toFixed(3) };
    const ins = p.mint ? await insiderSold(conv, p.mint, m.price, conv.exitPrev?.insiderUi).catch(() => undefined) : undefined;
    // Hard rule, no vote: the entry insiders have left (FROINK: 4 of 10 sold to zero, 53% of their holdings).
    if (ins && ins.cumPct >= CONVICTION.INSIDER_EXIT_PCT) {
      log({ ev: "exit_check", id: p.id, name: p.name, p_exit: null, verdict: "exit(insider_cluster_exit)", insiders_sold_pct_since_entry: ins.cumPct, position, cost: 0 });
      return `insider_exit_${ins.cumPct}pct`;
    }
    const co = d.gmgn_cohorts;
    const hard = exitSignals(since, d.flow_recent, conv.exitPrev, ins, co);
    conv.exitPrev = { ...snapOf(since), insiderUi: ins?.now ?? conv.exitPrev?.insiderUi, gmgnSmartPct: co?.smart?.holding_pct ?? conv.exitPrev?.gmgnSmartPct, gmgnBundlerPct: co?.bundlers?.holding_pct ?? conv.exitPrev?.gmgnBundlerPct, gmgnBundlerBought: co?.bundlers?.bought_usd ?? conv.exitPrev?.gmgnBundlerBought };
    if (!hard.length) {
      conv.exitStreak = 0;
      log({ ev: "exit_check", id: p.id, name: p.name, p_exit: null, verdict: "hold(no_hard_signal)", position, flow_recent: d.flow_recent, since_entry: since, cost: 0 });
    } else {
    const j = await jevAsk("Dexter exit check", { strategy: STRATEGY, position, hard_signals: hard, insiders_since_last_check: ins ? { sold_sol: ins.soldSol, sold_pct_of_entry_holdings: ins.soldPctOfEntry } : null, flow_since_last_check: d.flow_recent, since_entry: since, dossier_now: compact(noDump(d)) }, {
      exit: {
        type: "noul",
        instructions: "The position is in profit. Is the move that made it profitable ending, so it should be CLOSED NOW to lock the profit even if it is thin? Judge by SIZE, not wallet counts: the 2h swap flow (LP transactions excluded) gives SOL bought vs SOL sold and who sold (top holders, smart LPs, creator, blacklisted, retail). Exit signals: bundlers/bots no longer pushing (bundler share falling, SOL buying drying up), smart money exiting (smart wallets/LPs fewer than at entry, top holders or smart LPs selling SOL-size amounts), net SOL flow turning negative, fee flow fading, holders falling, attention/callouts dying. Many small retail sellers against a few large buyers is NOT an exit signal. `hard_signals` lists the FRESH smart-side evidence since the previous check (flow_since_last_check covers only those minutes; holder/smart/bundler changes are since the previous check): insiders/smart LPs/creator/blacklisted selling, smart money or bundlers leaving. Judge whether it is strong enough to end the move NOW; the 2h flow and since-entry deltas are background, not new evidence. Retail selling, a flat price and fading fees are context only: memecoins chop and come back, and leaving a good pool early for a thin profit is a real cost. Exit only if the smart side is clearly leaving.",
      },
    });
    const pExit = j?.answers.exit?.noul ?? null;
    conv.exitStreak = pExit !== null && pExit >= CONVICTION.EXIT_MIN ? (conv.exitStreak ?? 0) + 1 : 0;
    const out = conv.exitStreak >= CONVICTION.EXIT_CONFIRM;
    log({ ev: "exit_check", id: p.id, name: p.name, p_exit: pExit, hard_signals: hard, streak: conv.exitStreak, verdict: out ? "exit" : "hold", position, flow_recent: d.flow_recent, since_entry: since, cost: j?.usage?.cost ?? null });
    if (out) return `signal_exit_${pExit!.toFixed(2)}`;
    }
  }
  // PULLBACK setup exit (lp/setups.ts): the cheap tokens bought on the dip sold back up: armed once the position is
  // ≥ +minGain and price is back near the top of the range, then trails (keeps `keep` of the peak gain).
  const su = p.setup ? SETUPS[p.setup] : null;
  if (su && su.exit.kind === "pullback") {
    const ex = su.exit;
    if (!conv.pullArmed && gain >= ex.minGain * p.size && m.price >= p.entry * ex.topRatio) conv.pullArmed = true;
    if (conv.pullArmed) {
      conv.pullPeak = Math.max(conv.pullPeak ?? 0, gain);
      if (gain < ex.keep * conv.pullPeak) return "pullback_take";
    }
    return null;
  }
  // TAKE PROFIT (Pedro: "profit triggers at 50% at least"): armed once the gain reaches +50% of size, then trails:
  // close when it falls back to +50% or gives back 15% of the peak gain, whichever comes first.
  if (peakGain >= CONVICTION.TAKE_PROFIT * p.size && gain < Math.max(CONVICTION.TAKE_PROFIT * p.size, 0.85 * peakGain)) return "take_profit";
  return null;
}
