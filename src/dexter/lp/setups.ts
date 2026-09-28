import type { Dossier } from "./dossier";
import { jevAsk } from "./dossier";
import { ohlcv, type Pool } from "./meteora";
import { readFileSync } from "node:fs";
import path from "node:path";

// Same calibration anchors as the pool pick (conviction.ts): without them Jev scored every setup ~0.47 while it
// rated the same pool 0.63 and 82% of comparable real positions ended profitable (dry run, 28 Sep).
const BASE_RATES = JSON.parse(readFileSync(path.join(process.cwd(), "src", "dexter", "lp", "base_rates.json"), "utf8"));
const ANCHOR =
  "Calibrate against `reference`: about 82% of real SOL-sided positions in comparable ≥2%-fee pools ended profitable (86% at ≥120 bins, median +0.5%); `reference.pool_pick_p` is the probability you already gave this pool for a generic SOL-sided position. Answer relative to those: above them only when this setup fits the phase clearly better, below for clear red flags or a phase mismatch.";

/**
 * PHASE-AWARE SETUPS (Pedro, 28 Sep: "Spot by default might not be the best considering the coin chart and position.
 * Is it in the loading zone? A spot position might be best. Had it the first pump and now the wallet activity
 * justifies opening? Then SOL-only: we get cheap tokens and can sell them up. We need to finesse.")
 *
 * The coin's phase decides the shape. Code measures the phase (phaseSignals), proposes a rule-based hint, Jev picks
 * the setup from the dossier + signals + hint, and code GUARDS each setup's preconditions (Jev can't pick a breakout
 * setup without the breakout). Each setup carries its own exit rule; SL (LP_POSITION_STOP), Jev's lower-bin
 * conviction checks and the runner's 1-minute watch apply to every setup.
 *
 *   loading   quiet accumulation zone (loading model)   two-sided CURVE, 70 bins, 50% token   exit: take profit ≥ +50%
 *   pullback  after a first pump, pulling back, wallets  SOL-only BID-ASK below, 180 bins      exit: +10% and back near
 *             supportive                                  (cheap tokens bought low, sold up)    the top, trail 85% of peak
 *   chop      range-bound after a run, fees flowing      two-sided SPOT, 180 bins, 25% token   exit: take profit ≥ +50%
 *   breakout  strong rise with a volume surge            token-side SPOT above, 70 bins,       exit: take profit ≥ +50%
 *                                                        half size (sells into the move)
 *   dump      falling with sellers in control            no position
 * X references (data/lab/x_lp): Eys (spot default, token-side on breakouts), Evil Panda (SOL bid-ask on dips, 2-sided
 * bid-ask on dumps), sinag / MET PH (tight curve before a move), Tuuxx (SOL-only bid-ask on runners).
 */
export type SetupId = "loading" | "pullback" | "chop" | "breakout";
export type Strategy = "spot" | "curve" | "bidask";
export interface Setup {
  id: SetupId;
  strategy: Strategy;
  tokenShare: number; // 0 = SOL-only below the price, 1 = token-only above, else two-sided
  bins: number;
  sizeMult: number;
  exit: { kind: "tp50" } | { kind: "pullback"; minGain: number; topRatio: number; keep: number };
  describe: string;
}

export const SETUPS: Record<SetupId, Setup> = {
  loading: {
    id: "loading", strategy: "curve", tokenShare: 0.5, bins: 70, sizeMult: 1, exit: { kind: "tp50" },
    describe: "LOADING: the coin sits in a quiet accumulation zone before a possible pump. Two-sided CURVE (liquidity concentrated around the price, half in the token): catches the breakout both ways, maximum fees while it coils. Exit at +50%.",
  },
  pullback: {
    id: "pullback", strategy: "bidask", tokenShare: 0, bins: 180, sizeMult: 1, exit: { kind: "pullback", minGain: 0.1, topRatio: 0.98, keep: 0.85 },
    describe: "PULLBACK: the coin had its first pump and is pulling back while wallet activity stays supportive (buyers, holders, smart LPs). SOL-only BID-ASK below the price (more SOL further down): buys cheap tokens on the dip and sells them back up the range. Exit once it's +10% and back near the top.",
  },
  chop: {
    id: "chop", strategy: "spot", tokenShare: 0.25, bins: 180, sizeMult: 1, exit: { kind: "tp50" },
    describe: "CHOP: range-bound after a run with fees flowing. Wide two-sided SPOT (25% token above, 75% SOL below): farms fees on both sides of the chop. Exit at +50%.",
  },
  breakout: {
    id: "breakout", strategy: "spot", tokenShare: 1, bins: 70, sizeMult: 0.5, exit: { kind: "tp50" },
    describe: "BREAKOUT: strong rise with a volume surge right now. Token-side SPOT above the price at half size: sells the token into the move bin by bin. Exit at +50%.",
  },
};

export interface PhaseSignals {
  change_1h: number | null;
  change_6h: number | null;
  change_24h: number | null;
  dd_24h: number | null; // price ÷ 24h high close
  dd_72h: number | null;
  first_pump_48h: boolean;
  first_pump_x: number | null; // biggest close ÷ lowest prior close within 48h
  range_6h: number | null;
  vol_ratio_1h: number | null; // last hour's volume ÷ the 24h hourly average
  loading_pctl: number | null;
  loading_quiet: boolean | null;
  flow_net_pct_supply: number | null;
  flow_buyers: number | null;
  flow_sellers: number | null;
  smart_lps: number | null;
  hint: SetupId | "dump";
}

/** Phase signals from 72h of Meteora 1h candles (fetched in 36h chunks: long 1h ranges are refused) + the dossier. */
export async function phaseSignals(x: Pool, d: Dossier): Promise<PhaseSignals> {
  const now = Math.floor(Date.now() / 1000);
  const cs = [
    ...(await ohlcv(x.address, "1h", now - 72 * 3600, now - 36 * 3600).catch(() => [])),
    ...(await ohlcv(x.address, "1h", now - 36 * 3600, now).catch(() => [])),
  ]
    .filter((c) => c.close > 0)
    .sort((a, b) => a.timestamp - b.timestamp);
  const seen = new Set<number>();
  const c = cs.filter((k) => !seen.has(k.timestamp) && (seen.add(k.timestamp), true));
  const last = c.at(-1)?.close ?? x.current_price;
  const ago = (h: number) => {
    const t = now - h * 3600;
    const k = [...c].reverse().find((q) => q.timestamp <= t);
    return k ? last / k.close : null;
  };
  const within = (h: number) => c.filter((k) => k.timestamp >= now - h * 3600);
  const hi = (h: number) => (within(h).length ? Math.max(...within(h).map((k) => k.close)) : null);
  let pumpX = 0;
  const w48 = within(48);
  for (let i = 1; i < w48.length; i++) pumpX = Math.max(pumpX, w48[i].close / Math.min(...w48.slice(0, i).map((k) => k.close)));
  const last6 = within(6).map((k) => k.close);
  const vol24 = within(24).reduce((a, k) => a + k.volume, 0) / 24;
  const r = (v: number | null) => (v === null ? null : +v.toFixed(3));
  const s: Omit<PhaseSignals, "hint"> = {
    change_1h: r(ago(1)),
    change_6h: r(ago(6)),
    change_24h: r(ago(24)),
    dd_24h: hi(24) ? r(last / hi(24)!) : null,
    dd_72h: hi(72) ? r(last / hi(72)!) : null,
    first_pump_48h: pumpX >= 2,
    first_pump_x: pumpX ? +pumpX.toFixed(2) : null,
    range_6h: last6.length >= 4 ? +(Math.max(...last6) / Math.min(...last6)).toFixed(2) : null,
    vol_ratio_1h: vol24 > 0 ? +(x.volume["1h"] / vol24).toFixed(2) : null,
    loading_pctl: d.loading?.pctl ?? null,
    loading_quiet: d.loading?.quiet ?? null,
    flow_net_pct_supply: typeof d.flow_2h?.net_pct_supply === "number" ? d.flow_2h.net_pct_supply : null,
    flow_buyers: typeof d.flow_2h?.buyers === "number" ? d.flow_2h.buyers : null,
    flow_sellers: typeof d.flow_2h?.sellers === "number" ? d.flow_2h.sellers : null,
    smart_lps: d.smart_lps,
  };
  return { ...s, hint: ruleHint(s) };
}

const supportive = (s: Omit<PhaseSignals, "hint">) => (s.flow_net_pct_supply ?? 0) >= 0 || (s.flow_buyers ?? 0) >= (s.flow_sellers ?? 0);

/** The rule-based phase guess (a hint for Jev, not the decision). */
export function ruleHint(s: Omit<PhaseSignals, "hint">): SetupId | "dump" {
  if ((s.change_6h ?? 1) < 0.7 && !supportive(s)) return "dump";
  if ((s.change_1h ?? 1) >= 1.15 && (s.vol_ratio_1h ?? 0) >= 2) return "breakout";
  if (s.first_pump_48h && (s.dd_24h ?? 1) < 0.85 && (s.dd_24h ?? 1) >= 0.4 && supportive(s)) return "pullback";
  if (s.loading_quiet && (s.loading_pctl ?? 0) >= 80 && (s.range_6h ?? 9) <= 1.5) return "loading";
  return "chop";
}

/** Code-side preconditions: a setup Jev picks must fit the measured phase. Returns null if OK, else why not. */
export function guard(id: SetupId, s: PhaseSignals): string | null {
  switch (id) {
    case "breakout":
      return (s.change_1h ?? 0) >= 1.15 && (s.vol_ratio_1h ?? 0) >= 2 ? null : "breakout needs change_1h ≥ 1.15 and vol_1h ≥ 2× the 24h hourly average";
    case "pullback":
      return s.first_pump_48h && (s.dd_24h ?? 1) < 0.9 && supportive(s) ? null : "pullback needs a first pump in 48h, price < 0.9× the 24h high, and supportive flow";
    case "loading":
      return (s.range_6h ?? 9) <= 1.8 ? null : "loading needs a quiet 6h range (≤ 1.8x)";
    case "chop":
      return (s.change_1h ?? 1) >= 0.8 ? null : "chop not while price fell >20% in the last hour";
    default:
      return "unknown setup";
  }
}

const SETUP_MIN = Number(process.env.LP_SETUP_MIN ?? 0.5);

/**
 * Jev chooses the setup for an already-picked pool: a choice among the setups (+ none) and P(profitable) per setup.
 * Code keeps the first setup, in Jev's order, that passes its guard and has P ≥ SETUP_MIN; otherwise none.
 */
export async function chooseSetup(d: Dossier, s: PhaseSignals, log: (e: Record<string, unknown>) => void, poolPickP: number | null = null): Promise<{ setup: Setup; p: number } | null> {
  const ids = Object.keys(SETUPS) as SetupId[];
  const criteria: Record<string, string> = { none: "No setup fits this coin right now; don't open." };
  for (const id of ids) criteria[id] = SETUPS[id].describe;
  const questions: Record<string, unknown> = {
    setup: {
      type: "choice",
      instructions: "Given the coin's `phase` signals (price changes, drawdown from highs, whether it had a first pump in 48h, volume surge, loading-zone read, 2h wallet flow, smart LPs), the `dossier`, and the rule-based `hint`, which LP setup fits this coin NOW? Match the shape to the phase: loading zone → curve two-sided; first pump done and pulling back with supportive wallets → SOL-only bid-ask to buy cheap and sell up; range-bound chop → wide spot; live breakout with volume → token-side. Choose none if the coin looks like a dump.",
      criteria,
    },
  };
  for (const id of ids) questions[`p_${id}`] = { type: "noul", instructions: `If Dexter opens the ${id.toUpperCase()} setup (${SETUPS[id].describe}) on this coin now, will the position end profitable? ${ANCHOR}` };
  const reference = { historical: BASE_RATES, pool_pick_p: poolPickP };
  const j = await jevAsk("Dexter setup choice", { reference, phase: s, hint: s.hint, dossier: { ...d, top10: undefined } }, questions);
  const choice = (j?.answers.setup?.choice ?? null) as SetupId | "none" | null;
  const probs = Object.fromEntries(ids.map((id) => [id, j?.answers[`p_${id}`]?.noul ?? null])) as Record<SetupId, number | null>;
  const order = Object.entries(j?.answers.setup?.probabilities ?? {})
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k)
    .filter((k): k is SetupId => k in SETUPS);
  if (choice && choice !== "none" && !order.includes(choice)) order.unshift(choice);
  const rejected: Record<string, string> = {};
  let picked: { setup: Setup; p: number } | null = null;
  if (choice !== "none")
    for (const id of order) {
      const why = guard(id, s);
      const p = probs[id] ?? 0;
      if (why) rejected[id] = why;
      else if (p < SETUP_MIN) rejected[id] = `P ${p.toFixed(2)} < ${SETUP_MIN}`;
      else {
        picked = { setup: SETUPS[id], p };
        break;
      }
    }
  log({ ev: "setup_choice", name: d.name, pool: d.pool, hint: s.hint, choice, picked: picked?.setup.id ?? null, p: picked?.p ?? null, probs, choice_probs: j?.answers.setup?.probabilities ?? null, rejected, phase: s, cost: j?.usage?.cost ?? null });
  return picked;
}

/**
 * VALUE MODEL for any shape (paper + dry mode). APPROXIMATION, stated plainly: bins trade at their own price
 * (path-independent), SOL bins below the entry and token bins above it; per-bin weights by shape: spot flat, curve
 * a Gaussian around the entry (σ = a third of the side's width), bid-ask rising linearly with distance. Token bins
 * are funded at the entry price. Swap costs, dynamic fees and our own price impact are ignored; fees are modelled
 * separately (pool fee rate × FEE_K while price is inside the range).
 */
export interface ShapeView { entry: number; binStep: number; size: number; bins?: number; binsAbove?: number; tokenShare?: number; strategy?: Strategy }
const weights = (n: number, strategy: Strategy) =>
  [...Array(n).keys()].map((i) => {
    const k = i + 1;
    if (strategy === "curve") return Math.exp(-((k / Math.max(1, n / 3)) ** 2) / 2);
    if (strategy === "bidask") return k;
    return 1;
  });
export function shapeValue(p: ShapeView, price: number): { value: number; tokenValue: number } {
  const bins = p.bins ?? 69;
  const above = p.binsAbove ?? 0;
  const below = bins - above;
  const ts = p.tokenShare ?? (above > 0 ? above / bins : 0);
  const step = 1 + p.binStep / 1e4;
  const st = p.strategy ?? "spot";
  let value = 0;
  let tokenValue = 0;
  if (below > 0) {
    const w = weights(below, st);
    const sw = w.reduce((a, b) => a + b, 0);
    w.forEach((wk, i) => {
      const s = (p.size * (1 - ts) * wk) / sw;
      const pk = p.entry * step ** -(i + 1);
      if (price < pk) {
        value += (s * price) / pk;
        tokenValue += (s * price) / pk;
      } else value += s;
    });
  }
  if (above > 0) {
    const w = weights(above, st);
    const sw = w.reduce((a, b) => a + b, 0);
    w.forEach((wk, i) => {
      const n = (p.size * ts * wk) / sw / p.entry; // tokens bought at the entry price
      const pj = p.entry * step ** (i + 1);
      if (price >= pj) value += n * pj;
      else {
        value += n * price;
        tokenValue += n * price;
      }
    });
  }
  return { value, tokenValue };
}
export const shapeRange = (p: ShapeView) => {
  const bins = p.bins ?? 69;
  const above = p.binsAbove ?? 0;
  const step = 1 + p.binStep / 1e4;
  return { low: p.entry * step ** -(bins - above), high: p.entry * step ** Math.max(0, above) };
};
