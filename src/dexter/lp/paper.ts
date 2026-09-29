import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ohlcv, pool, pools, WSOL, type Pool } from "./meteora";
import { all as blAll, seedFromKarma } from "./blacklist";
import { investigate } from "./postmortem";
import { BAD_LOSS, BINS, costOf, crashCheck, MIN_HOLD_H, FEE_K, feeRate30m, hardExit, jevClose, pickPool, type Features } from "./strategy";
import { presence } from "./smartlp";
import { baselineOf, CONVICTION, convictionPick, convictionStep, newConv, type ConvState } from "./conviction";
import { shapeRange, shapeValue, type SetupId, type Strategy as SetupStrategy } from "./setups";
import { newTreasury, POLICY, positionSize, realize, riskCheck, settle, type Treasury } from "./treasury";

/**
 * PAPER LP: Dexter picks Meteora DLMM pools and runs imaginary SOL-sided Spot positions on live data. No wallet,
 * no transactions. Every 5 minutes it marks open positions, decides exits, and maybe opens one new position.
 *
 * Position model (SOL-sided Spot, the Eys / Evil Panda default): the position size (≤10% of the variant's bankroll) spread evenly over BINS bins BELOW the
 * entry price. A bin converts SOL → token when price falls through it, and back when price rises through it
 * (DLMM bins trade at their own price), so value is path-independent:
 *   value(P) = Σ bins [ P < p_k ? s·P/p_k : s ]           s = size / BINS, p_k = entry·(1+binStep)^-k
 * Fees: while price is inside the range, the position earns the pool's live fee/TVL rate (30m window) on its
 * in-range value, times FEE_K. FEE_K = 1 is the naive guess; lab calibration against real positions
 * (data/lp/positions.jsonl: fees per SOL per hour vs pool fee/TVL) replaces it.
 *
 * Every pick is run twice, so the exit brain is tested head to head:
 *   jev    Jev (TypeSafe Decisions API) answers "close now?" each mark, after the hard safety exits
 *   rules  fixed exits only (volume fade, out of range, time limit)
 * plus a CONTROL position on a random eligible pool with rules exits, so the PICKER is tested too.
 * Hard safety exits apply to all variants and never wait for Jev: price below the range, −35% value, or a
 * −40% 1h crash.
 */
// LP_DIR lets a test run (--once) keep its state away from the running bot's.
const DIR = process.env.LP_DIR ?? path.join(process.cwd(), "data", "lp");
const STATE = path.join(DIR, "paper_state.json");
const LOG = path.join(DIR, "paper_log.jsonl");
const TICK_MS = 5 * 60_000;
const START_SOL = Number(process.env.PAPER_START_SOL ?? 10); // paper bankroll per variant
// Picker, exits and calibration constants live in lp/strategy.ts (shared with the live runner).

type Variant = "jev" | "rules" | "control" | "trail" | "smart" | "hifee" | "conviction" | "setups" | "conv7d" | "burst" | "newborn" | "dumpread" | "vrange";
interface Pos {
  id: string;
  variant: Variant;
  pool: string;
  name: string;
  mint: string;
  opened: number;
  size: number;
  entry: number;
  binStep: number;
  fees: number;
  value: number;
  lastPrice: number;
  entryFeeRate: number;
  peakValue: number;
  // trail variant: re-anchors bank the segment's PnL and restart the range at the new price
  banked?: number;
  reanchors?: number;
  aboveTicks?: number;
  peakFeeRate?: number;
  bins?: number; // range width (default BINS); the smart variant copies the top LPs' 120
  conv?: ConvState; // conviction variant: entry baseline, lower-bin checks, round-trip tracking
  setup?: SetupId;
  strategy?: SetupStrategy;
  tokenShare?: number;
  binsAbove?: number;
  feeMult?: number; // vrange: fee concentration vs the conviction width (CONVICTION.BINS / bins)
  shape?: "sol" | "spot";
  closed?: number;
  exitReason?: string;
  pnl?: number;
  holders?: string[];
  why: Record<string, unknown>;
}
interface State { open: Pos[]; closed: Pos[]; lastTick: number; treasury: Record<Variant, Treasury> }

const VARIANTS = ["jev", "rules", "control", "trail", "smart", "hifee", "conviction", "setups", "conv7d", "burst", "newborn", "dumpread", "vrange"] as const;
// conv7d (Pedro, 29 Sep: "holding through the lower bins of established coins instead of coins 1-2h old might be
// better", 7d+ like his own universe): the conviction variant, but only pools ≥ 7 days old. The decision ledger
// compares the two by coin age.
const CONV7D_MIN_AGE_H = 168;
// burst (Pedro, 29 Sep, after the peer comparison: other LPs in our pools made +0.6% holding ~0.5h while conviction
// held through the dips): the SAME Jev picks as conviction, managed like the peers: ~70 bins, out when the fee burst
// fades (30m fee rate < 40% of entry, after 15 min) or at BURST_MAX_H, never through the lower bins.
const BURST_BINS = 70;
/**
 * newborn (Pedro, 29 Sep: "newborn pools are a good place to harvest fees on the way up"). Real LPs entering a
 * pool 10-60 min after creation made +2.2% (train) / +1.4% (test) per position on ~18-min holds, fees 10-28% of the
 * deposit per hour, but 12-20% of entries lost ≥10%. First-10-min signals didn't predict outcomes; the loudest
 * launches (first-10-min volume in the top third, > $54k) did worst in both periods, so they're skipped (logged,
 * so the ledger can check the skip). No GMGN vetting (rate-limit bans; the data population wasn't vetted either).
 */
const NEWBORN = { MIN_AGE_MIN: 10, MAX_AGE_MIN: 60, MIN_TVL: 5_000, MIN_VOL_1H: 5_000, MIN_MCAP: 100_000, LOUD_VOL10: 54_000, BINS: 70, HOLD_MIN: 20, FADE_AFTER_MIN: 10, FADE_RATIO: 0.4, COOLDOWN_H: 2 };
const BURST_MAX_H = 1;
// dumpread (Pedro, 29 Sep: "give Jev the best data to answer: is this worth aping?"): conviction, but Jev's pick also
// sees the dump model's read (lp/loading.ts DUMP: chance of a ≤0.7x close within 12h). Everything else as conviction.
// vrange (29 Sep, the Avellaneda-Stoikov / ATR-grid idea: width follows volatility): conviction's EXACT pick, with the
// range depth set by the dump read instead of a fixed 180 bins; the top 5% (28% dumped within 12h) is skipped.
// Fees: the paper fee model is width-blind (value × pool rate × FEE_K), but a spot position over n bins owns ~1/n of
// its liquidity in the active bin, so vrange's fees are scaled by CONVICTION.BINS / n: same fee basis as conviction.
const VRANGE = { DEPTH: [[50, 0.3], [80, 0.45], [95, 0.65]] as [number, number][], SKIP_PCTL: 95, MIN_BINS: 30, MAX_BINS: 300 };
/** Bins so the range bottom sits DEPTH below entry for this dump band: calm coins get a tight range (more fees per
 *  SOL while in range), hot ones a deep range; null = too hot to enter. */
function vrangeBins(dumpPctl: number | null | undefined, binStep: number): number | null {
  if (dumpPctl === null || dumpPctl === undefined) return CONVICTION.BINS;
  if (dumpPctl >= VRANGE.SKIP_PCTL) return null;
  const depth = VRANGE.DEPTH.find(([hi]) => dumpPctl < hi)![1];
  const n = Math.ceil(Math.log(1 / (1 - depth)) / Math.log(1 + binStep / 1e4));
  return Math.min(VRANGE.MAX_BINS, Math.max(VRANGE.MIN_BINS, n));
}
const isConv = (v: Variant) => v === "conviction" || v === "setups" || v === "conv7d" || v === "dumpread" || v === "vrange";
// SETUPS (lp/setups.ts): conviction picking + Jev's phase-aware setup (curve / bid-ask / spot / token-side), 15% × 4,
// valued with setups.shapeValue (approximate per-shape bin weights).
// CONVICTION (lp/conviction.ts): Jev picks from full dossiers of ≥2%-fee pools, 3 × 30% positions, 180 bins, holds
// through the lower bins while Jev sees conviction, closes on the round trip back to the top of the range.
// HIFEE (Pedro, 28 Sep): real positions earn +0.14%/day of capital in 0-1% base-fee pools, +0.85% in 2-5%, +2.77%
// in ≥5% (with more blow-ups). This variant only enters pools with base fee ≥ 2%, at the live bot's setup
// (180 bins, trail exits: momentum 0.4, keep 75% of peak gain, no re-anchor), so it's a clean fee-tier test.
const HIFEE_MIN_BASE_FEE = 2;
const HIFEE_BINS = 180;
const SMART_BINS = 120; // the most consistent real LPs: median 116 bins
const load = (): State => {
  const now = Math.floor(Date.now() / 1000);
  const st: State = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { open: [], closed: [], lastTick: 0 };
  // Each variant runs its own paper bankroll under Pedro's treasury rules, so payouts are tested per brain.
  st.treasury ??= Object.fromEntries(VARIANTS.map((v) => [v, newTreasury(START_SOL, now)])) as Record<Variant, Treasury>;
  for (const v of VARIANTS) st.treasury[v] ??= newTreasury(START_SOL, now); // variants added later start fresh
  for (const p of st.open) p.size ??= 1;
  for (const p of st.closed) p.size ??= 1;
  return st;
};
const save = (s: State) => writeFileSync(STATE, JSON.stringify(s, null, 1));
const log = (e: Record<string, unknown>) => appendFileSync(LOG, JSON.stringify({ t: Math.floor(Date.now() / 1000), ...e }) + "\n");

function valueAt(p: Pos, price: number) {
  if (p.setup) return shapeValue(p, price).value;
  const n = p.bins ?? BINS;
  const s = p.size / n;
  let v = 0;
  for (let k = 1; k <= n; k++) {
    const pk = p.entry * (1 + p.binStep / 1e4) ** -k;
    v += price < pk ? (s * price) / pk : s;
  }
  return v;
}
const rangeLow = (p: Pos) => (p.setup ? (p.tokenShare === 1 ? 0 : shapeRange(p).low) : p.entry * (1 + p.binStep / 1e4) ** -(p.bins ?? BINS));
const rangeHigh = (p: Pos) => (p.setup ? shapeRange(p).high : p.entry);
let tickNo = 0;
const pmQueue: { p: Pos; trigger: string }[] = [];

async function mark(st: State) {
  tickNo++;
  const now = Math.floor(Date.now() / 1000);
  const closeAll = new Set<Variant>();
  for (const v of VARIANTS) {
    const unreal = st.open.filter((p) => p.variant === v).reduce((a, p) => a + p.value + p.fees - p.size, 0);
    if (riskCheck(st.treasury[v], unreal, now) === "close_all") {
      closeAll.add(v);
      log({ ev: "treasury", variant: v, action: "close_all", last: st.treasury[v].events.at(-1) });
    }
  }
  for (const p of [...st.open]) {
    const x = await pool(p.pool).catch(() => null);
    if (!x) continue;
    const price = x.current_price;
    const hours = (Date.now() / 1000 - p.opened) / 3600;
    const dtH = Math.min(1, (Date.now() - st.lastTick) / 3.6e6) || TICK_MS / 3.6e6;
    const inRange = price <= rangeHigh(p) && price >= (p.setup ? shapeRange(p).low : rangeLow(p));
    p.value = valueAt(p, price);
    if (inRange) p.fees += p.value * feeRate30m(x) * 2 * dtH * FEE_K * (p.feeMult ?? 1); // 30m rate → per hour
    p.peakValue = Math.max(p.peakValue, p.value + p.fees);
    const solLeft = [...Array(p.bins ?? BINS).keys()].reduce((a, k) => a + (price < p.entry * (1 + p.binStep / 1e4) ** -(k + 1) ? 0 : p.size / (p.bins ?? BINS)), 0);
    const tokenShare = p.setup ? (p.value > 0 ? shapeValue(p, price).tokenValue / p.value : 0) : p.value > 0 ? Math.max(0, (p.value - solLeft) / p.value) : 0;
    const pnl = p.value + p.fees - p.size - costOf(p.size, tokenShare);
    const { crash, change_1h } = await crashCheck(p.pool);
    const feeFade = p.entryFeeRate > 0 ? feeRate30m(x) / p.entryFeeRate : 1;
    const state = {
      held_h: +hours.toFixed(2), pnl_sol: +pnl.toFixed(4), fees_sol: +p.fees.toFixed(4), value_sol: +p.value.toFixed(4),
      price_vs_entry: +(price / p.entry).toFixed(3), in_range: inRange, out_above: price > p.entry,
      fee_rate_now_vs_entry: +feeFade.toFixed(2), drawdown_from_peak: +((p.value + p.fees) / p.peakValue - 1).toFixed(3),
      vol_1h_usd: Math.round(x.volume["1h"]), change_1h,
    };
    // Hard safety exits: never wait for Jev.
    let reason = await hardExit({ price, rangeLow: rangeLow(p), valuePlusFees: p.value + p.fees, size: p.size, riskStop: closeAll.has(p.variant), crash, checkBlacklist: tickNo % 6 === 0, pool: p.pool, mint: p.mint, hours, maxHoldH: isConv(p.variant) ? CONVICTION.MAX_HOLD_H : undefined });
    if (!reason && isConv(p.variant)) {
      reason = await convictionStep(p, { x, price, valueWithFees: p.value + p.fees, hours, tickNo }, log);
    } else if (!reason && p.variant === "newborn") {
      if (hours * 60 >= NEWBORN.HOLD_MIN) reason = "newborn_hold_done";
      else if (hours * 60 >= NEWBORN.FADE_AFTER_MIN && p.entryFeeRate > 0 && feeRate30m(x) < NEWBORN.FADE_RATIO * p.entryFeeRate) reason = "newborn_faded";
    } else if (!reason && p.variant === "burst") {
      if (hours >= BURST_MAX_H) reason = "burst_max_hold";
      else if (hours >= 0.25 && p.entryFeeRate > 0 && feeRate30m(x) < 0.4 * p.entryFeeRate) reason = "burst_faded";
    } else if (!reason && p.variant === "jev" && hours >= MIN_HOLD_H) {
      const j = await jevClose(state);
      log({ ev: "jev", id: p.id, p_close: j.p, ...state });
      if (j.close) reason = `jev_${j.p?.toFixed(2)}`;
    } else if (!reason && p.variant === "hifee") {
      // Same exits as the live bot: trail (no re-anchor) anytime, then the 6h-gated soft rules.
      const rate = feeRate30m(x);
      p.peakFeeRate = Math.max(p.peakFeeRate ?? 0, rate);
      const gain = p.value + p.fees - p.size;
      const peakGain = p.peakValue - p.size;
      if (hours >= 1 && p.peakFeeRate > 0 && rate < 0.4 * p.peakFeeRate) reason = "momentum_fade";
      else if (peakGain >= 0.01 * p.size && gain < 0.75 * peakGain) reason = "trail_lock";
    } else if (!reason && p.variant === "trail") {
      /**
       * TRAIL (Pedro, 28 Sep: "ride up and stop once the trend is inverted"), three LP-native pieces:
       *   follow up   price left the range above for ≥2 ticks while fee flow is alive (≥50% of its peak) →
       *               bank this segment and re-anchor the range at the new price (a round trip is ~0.0002 SOL)
       *   momentum    fee flow falls under 40% of its peak since entry (after 1h) → the trend is over, close
       *   profit lock once up ≥1% of size, close if it gives back 40% of the peak gain (keeps 60%)
       * Hard safety exits above still apply first.
       */
      const rate = feeRate30m(x);
      p.peakFeeRate = Math.max(p.peakFeeRate ?? 0, rate);
      p.aboveTicks = price > p.entry ? (p.aboveTicks ?? 0) + 1 : 0;
      const gain = p.value + p.fees - p.size;
      const peakGain = p.peakValue - p.size;
      if (p.aboveTicks >= 2 && rate >= 0.5 * p.peakFeeRate) {
        const seg = gain - costOf(p.size);
        p.banked = (p.banked ?? 0) + seg;
        p.reanchors = (p.reanchors ?? 0) + 1;
        log({ ev: "reanchor", id: p.id, name: p.name, segment_pnl: +seg.toFixed(4), banked: +p.banked.toFixed(4), from: p.entry, to: price });
        p.entry = price;
        p.fees = 0;
        p.value = p.size;
        p.peakValue = p.size;
        p.aboveTicks = 0;
      } else if (hours >= 1 && p.peakFeeRate > 0 && rate < 0.4 * p.peakFeeRate) reason = "momentum_fade";
      else if (peakGain >= 0.01 * p.size && gain < 0.6 * peakGain) reason = "trail_lock";
    } else if (!reason && p.variant !== "jev") {
      if (price > p.entry * 1.02 && hours >= MIN_HOLD_H) reason = "out_above"; // all SOL again, fees banked
      else if (feeFade < 0.25 && hours >= MIN_HOLD_H) reason = "fee_fade";
    }
    p.lastPrice = price;
    if (reason) {
      p.closed = Math.floor(Date.now() / 1000);
      p.exitReason = reason;
      p.pnl = +(pnl + (p.banked ?? 0)).toFixed(4);
      st.open = st.open.filter((q) => q !== p);
      st.closed.push(p);
      realize(st.treasury[p.variant], p.pnl);
      if (p.pnl <= BAD_LOSS * p.size || closeAll.has(p.variant)) pmQueue.push({ p, trigger: closeAll.has(p.variant) ? (st.treasury[p.variant].killed ? "KILL" : "daily_stop") : `bad_loss_${reason}` });
      log({ ev: "close", id: p.id, variant: p.variant, name: p.name, reason, pnl: p.pnl, fees: +p.fees.toFixed(4), held_h: +hours.toFixed(2) });
    }
  }
}

async function openNew(st: State) {
  const now0 = Math.floor(Date.now() / 1000);
  // PAPER_VARIANTS (Pedro, 29 Sep: holding failed, copy profitable wallets instead): only the listed variants open new
  // positions; the others just manage what they hold until it closes. Unset = all.
  const allowed = process.env.PAPER_VARIANTS ? new Set(process.env.PAPER_VARIANTS.split(",").map((x) => x.trim())) : null;
  const sizeOf = (v: Variant) => (allowed && !allowed.has(v) ? 0 : positionSizeOf(v));
  const positionSizeOf = (v: Variant) => positionSize(st.treasury[v], st.open.filter((p) => p.variant === v).length, now0, v === "conviction" || v === "conv7d" || v === "burst" || v === "newborn" || v === "dumpread" || v === "vrange" ? { share: CONVICTION.SHARE, maxOpen: CONVICTION.MAX_OPEN } : v === "setups" ? { share: 0.15, maxOpen: 4 } : {});
  if (!VARIANTS.some((v) => sizeOf(v) > 0)) return;
  const held = new Set(st.open.flatMap((p) => [p.pool, p.mint]));
  const now = Math.floor(Date.now() / 1000);
  // SMART: copy the most consistent real LPs: only pools where ≥2 of them sit right now, at their width (120 bins).
  if (sizeOf("smart") > 0) {
    const mine = new Set(st.open.filter((p) => p.variant === "smart").flatMap((p) => [p.pool, p.mint]));
    const sm = await pickPool(mine, log, { smart: await presence().catch(() => new Map()), minSmart: 2 });
    if (sm.pick) {
      const size = sizeOf("smart");
      st.open.push({ id: `smart:${sm.pick.x.address.slice(0, 6)}:${now}`, variant: "smart", pool: sm.pick.x.address, name: sm.pick.x.name, mint: sm.pick.x.token_x.address, opened: now, size, entry: sm.pick.x.current_price, binStep: sm.pick.x.pool_config.bin_step, fees: 0, value: size, lastPrice: sm.pick.x.current_price, entryFeeRate: feeRate30m(sm.pick.x), peakValue: size, why: { ...sm.pick.f, score: sm.pick.s, gmgn: sm.veto }, holders: sm.pick.holders, bins: SMART_BINS });
      log({ ev: "open_smart", name: sm.pick.x.name, pool: sm.pick.x.address, score: sm.pick.s, ...sm.pick.f });
    }
  }
  // One Jev pick serves conviction and burst (same entry, different management); each opens it if it has room and
  // doesn't already hold that pool.
  if (sizeOf("conviction") > 0 || sizeOf("burst") > 0 || sizeOf("vrange") > 0) {
    const holds = (v: Variant) => new Set(st.open.filter((p) => p.variant === v).flatMap((p) => [p.pool, p.mint]));
    const mine = new Set([...(sizeOf("conviction") > 0 ? holds("conviction") : []), ...(sizeOf("burst") > 0 ? holds("burst") : []), ...(sizeOf("vrange") > 0 ? holds("vrange") : [])]);
    const cv = await convictionPick(mine, log);
    if (cv && sizeOf("vrange") > 0 && !holds("vrange").has(cv.c.x.address)) {
      const x = cv.c.x;
      const dumpPctl = cv.d.loading?.dump_pctl ?? null;
      const bins = vrangeBins(dumpPctl, x.pool_config.bin_step);
      if (bins === null) log({ ev: "vrange_skip", name: x.name, pool: x.address, dump_pctl: dumpPctl, dumped12h: cv.d.loading?.dumped12h ?? null });
      else {
        const size = sizeOf("vrange");
        st.open.push({ id: `vrange:${x.address.slice(0, 6)}:${now}`, variant: "vrange", pool: x.address, name: x.name, mint: x.token_x.address, opened: now, size, entry: x.current_price, binStep: x.pool_config.bin_step, fees: 0, value: size, lastPrice: x.current_price, entryFeeRate: feeRate30m(x), peakValue: size, why: { ...cv.c.f, score: cv.c.s, jev_p: cv.p, dump_pctl: dumpPctl, dumped12h: cv.d.loading?.dumped12h ?? null }, holders: cv.c.holders, bins, feeMult: CONVICTION.BINS / bins, peakFeeRate: feeRate30m(x), conv: newConv(baselineOf(cv.d, x)) });
        log({ ev: "open_vrange", name: x.name, pool: x.address, size, jev_p: cv.p, dump_pctl: dumpPctl, bins, range_low_vs_entry: +((1 + x.pool_config.bin_step / 1e4) ** -bins).toFixed(3) });
      }
    }
    if (cv && sizeOf("burst") > 0 && !holds("burst").has(cv.c.x.address)) {
      const size = sizeOf("burst");
      const x = cv.c.x;
      st.open.push({ id: `burst:${x.address.slice(0, 6)}:${now}`, variant: "burst", pool: x.address, name: x.name, mint: x.token_x.address, opened: now, size, entry: x.current_price, binStep: x.pool_config.bin_step, fees: 0, value: size, lastPrice: x.current_price, entryFeeRate: feeRate30m(x), peakValue: size, why: { ...cv.c.f, score: cv.c.s, jev_p: cv.p }, holders: cv.c.holders, bins: BURST_BINS, peakFeeRate: feeRate30m(x) });
      log({ ev: "open_burst", name: x.name, pool: x.address, size, jev_p: cv.p });
    }
    if (cv && sizeOf("conviction") > 0 && !holds("conviction").has(cv.c.x.address)) {
      const size = sizeOf("conviction");
      const x = cv.c.x;
      st.open.push({ id: `conviction:${x.address.slice(0, 6)}:${now}`, variant: "conviction", pool: x.address, name: x.name, mint: x.token_x.address, opened: now, size, entry: x.current_price, binStep: x.pool_config.bin_step, fees: 0, value: size, lastPrice: x.current_price, entryFeeRate: feeRate30m(x), peakValue: size, why: { ...cv.c.f, score: cv.c.s, jev_p: cv.p }, holders: cv.c.holders, bins: CONVICTION.BINS, peakFeeRate: feeRate30m(x), conv: newConv(baselineOf(cv.d, x)) });
      log({ ev: "open_conviction", name: x.name, pool: x.address, size, jev_p: cv.p });
    }
  }
  if (sizeOf("dumpread") > 0) {
    const mine = new Set(st.open.filter((p) => p.variant === "dumpread").flatMap((p) => [p.pool, p.mint]));
    const cv = await convictionPick(mine, log, { dumpRead: true });
    if (cv) {
      const size = sizeOf("dumpread");
      const x = cv.c.x;
      st.open.push({ id: `dumpread:${x.address.slice(0, 6)}:${now}`, variant: "dumpread", pool: x.address, name: x.name, mint: x.token_x.address, opened: now, size, entry: x.current_price, binStep: x.pool_config.bin_step, fees: 0, value: size, lastPrice: x.current_price, entryFeeRate: feeRate30m(x), peakValue: size, why: { ...cv.c.f, score: cv.c.s, jev_p: cv.p, dump_pctl: cv.d.loading?.dump_pctl ?? null, dumped12h: cv.d.loading?.dumped12h ?? null }, holders: cv.c.holders, bins: CONVICTION.BINS, peakFeeRate: feeRate30m(x), conv: newConv(baselineOf(cv.d, x)) });
      log({ ev: "open_dumpread", name: x.name, pool: x.address, size, jev_p: cv.p, dump_pctl: cv.d.loading?.dump_pctl ?? null });
    }
  }
  if (sizeOf("conv7d") > 0) {
    const mine = new Set(st.open.filter((p) => p.variant === "conv7d").flatMap((p) => [p.pool, p.mint]));
    const cv = await convictionPick(mine, log, { minAgeH: CONV7D_MIN_AGE_H });
    if (cv) {
      const size = sizeOf("conv7d");
      const x = cv.c.x;
      st.open.push({ id: `conv7d:${x.address.slice(0, 6)}:${now}`, variant: "conv7d", pool: x.address, name: x.name, mint: x.token_x.address, opened: now, size, entry: x.current_price, binStep: x.pool_config.bin_step, fees: 0, value: size, lastPrice: x.current_price, entryFeeRate: feeRate30m(x), peakValue: size, why: { ...cv.c.f, score: cv.c.s, jev_p: cv.p }, holders: cv.c.holders, bins: CONVICTION.BINS, peakFeeRate: feeRate30m(x), conv: newConv(baselineOf(cv.d, x)) });
      log({ ev: "open_conv7d", name: x.name, pool: x.address, size, jev_p: cv.p });
    }
  }
  if (sizeOf("setups") > 0) {
    const mine = new Set(st.open.filter((p) => p.variant === "setups").flatMap((p) => [p.pool, p.mint]));
    const cv = await convictionPick(mine, log, { setups: true });
    if (cv?.setup) {
      const su = cv.setup;
      const size = Math.floor(sizeOf("setups") * su.sizeMult * 1e4) / 1e4;
      const x = cv.c.x;
      const binsAbove = su.tokenShare === 0 ? 0 : su.tokenShare === 1 ? su.bins : Math.max(1, Math.round(su.bins * su.tokenShare));
      if (size >= 0.1) {
        st.open.push({ id: `setups:${x.address.slice(0, 6)}:${now}`, variant: "setups", pool: x.address, name: x.name, mint: x.token_x.address, opened: now, size, entry: x.current_price, binStep: x.pool_config.bin_step, fees: 0, value: size, lastPrice: x.current_price, entryFeeRate: feeRate30m(x), peakValue: size, why: { ...cv.c.f, score: cv.c.s, jev_p: cv.p, setup: su.id, jev_p_setup: cv.pSetup, phase: cv.phase }, holders: cv.c.holders, bins: su.bins, peakFeeRate: feeRate30m(x), conv: newConv(baselineOf(cv.d, x)), setup: su.id, strategy: su.strategy, tokenShare: su.tokenShare, binsAbove, shape: su.tokenShare === 0 ? "sol" : "spot" });
        log({ ev: "open_setups", name: x.name, pool: x.address, size, setup: su.id, jev_p: cv.p, jev_p_setup: cv.pSetup });
      }
    }
  }
  if (sizeOf("newborn") > 0) {
    const nowMs = Date.now();
    const recent = new Set(st.closed.filter((p) => p.variant === "newborn" && now - (p.closed ?? 0) < NEWBORN.COOLDOWN_H * 3600).map((p) => p.pool));
    const mine = new Set(st.open.filter((p) => p.variant === "newborn").map((p) => p.pool));
    const r = await pools({ sortBy: "pool_created_at:desc", filterBy: `token_y=${WSOL} && is_blacklisted=false && tvl>=${NEWBORN.MIN_TVL}`, pageSize: 100 }).catch(() => null);
    const cands = (r?.data ?? []).filter((x) => {
      const ageMin = (nowMs - x.created_at) / 60000;
      return ageMin >= NEWBORN.MIN_AGE_MIN && ageMin <= NEWBORN.MAX_AGE_MIN && !mine.has(x.address) && !recent.has(x.address) && x.volume["1h"] >= NEWBORN.MIN_VOL_1H && (x.token_x.market_cap ?? 0) >= NEWBORN.MIN_MCAP;
    }).sort((a, b) => feeRate30m(b) - feeRate30m(a));
    for (const x of cands) {
      if (sizeOf("newborn") <= 0) break;
      const born = Math.floor(x.created_at / 1000);
      const first = await ohlcv(x.address, "5m", born - 300, born + 600).catch(() => []);
      const vol10 = first.filter((c) => c.timestamp < born + 600).reduce((a, c) => a + (c.volume ?? 0), 0);
      if (vol10 > NEWBORN.LOUD_VOL10) {
        log({ ev: "newborn_skip", name: x.name, pool: x.address, reason: "loud_launch", vol10: Math.round(vol10) });
        continue;
      }
      const size = sizeOf("newborn");
      st.open.push({ id: `newborn:${x.address.slice(0, 6)}:${now}`, variant: "newborn", pool: x.address, name: x.name, mint: x.token_x.address, opened: now, size, entry: x.current_price, binStep: x.pool_config.bin_step, fees: 0, value: size, lastPrice: x.current_price, entryFeeRate: feeRate30m(x), peakValue: size, why: { age_min: Math.round((nowMs - x.created_at) / 60000), vol10: Math.round(vol10), tvl: Math.round(x.tvl), mcap: Math.round(x.token_x.market_cap ?? 0), base_fee: x.pool_config.base_fee_pct, fee_rate_30m: feeRate30m(x), launchpad: x.launchpad }, bins: NEWBORN.BINS, peakFeeRate: feeRate30m(x) });
      log({ ev: "open_newborn", name: x.name, pool: x.address, size, age_min: Math.round((nowMs - x.created_at) / 60000), vol10: Math.round(vol10), tvl: Math.round(x.tvl), base_fee: x.pool_config.base_fee_pct });
    }
  }
  if (sizeOf("hifee") > 0) {
    const mine = new Set(st.open.filter((p) => p.variant === "hifee").flatMap((p) => [p.pool, p.mint]));
    const hf = await pickPool(mine, log, { minBaseFee: HIFEE_MIN_BASE_FEE });
    if (hf.pick) {
      const size = sizeOf("hifee");
      st.open.push({ id: `hifee:${hf.pick.x.address.slice(0, 6)}:${now}`, variant: "hifee", pool: hf.pick.x.address, name: hf.pick.x.name, mint: hf.pick.x.token_x.address, opened: now, size, entry: hf.pick.x.current_price, binStep: hf.pick.x.pool_config.bin_step, fees: 0, value: size, lastPrice: hf.pick.x.current_price, entryFeeRate: feeRate30m(hf.pick.x), peakValue: size, why: { ...hf.pick.f, score: hf.pick.s, gmgn: hf.veto }, holders: hf.pick.holders, bins: HIFEE_BINS, peakFeeRate: feeRate30m(hf.pick.x) });
      log({ ev: "open_hifee", name: hf.pick.x.name, pool: hf.pick.x.address, score: hf.pick.s, ...hf.pick.f });
    }
  }
  const { scored, pick, veto } = await pickPool(held, log);
  if (!scored.length) return;
  const mk = (c: { x: Pool; f: Features; holders?: string[] }, variant: Variant, why: Record<string, unknown>): Pos => ({
    id: `${variant}:${c.x.address.slice(0, 6)}:${now}`, variant, pool: c.x.address, name: c.x.name, mint: c.x.token_x.address, opened: now, size: sizeOf(variant),
    entry: c.x.current_price, binStep: c.x.pool_config.bin_step, fees: 0, value: sizeOf(variant), lastPrice: c.x.current_price,
    entryFeeRate: feeRate30m(c.x), peakValue: sizeOf(variant), why, holders: c.holders,
  });
  if (pick) {
    for (const v of ["jev", "rules", "trail"] as const) if (sizeOf(v) > 0) st.open.push(mk(pick, v, { ...pick.f, score: pick.s, gmgn: veto }));
    log({ ev: "open", name: pick.x.name, pool: pick.x.address, score: pick.s, ...pick.f });
  }
  // Control: a random eligible pool, same position, rules exits. Tests whether the picker adds anything.
  const rest = scored.filter((c) => c !== pick);
  if (rest.length && sizeOf("control") > 0) {
    const c = rest[Math.floor(Math.random() * rest.length)];
    st.open.push(mk(c, "control", { ...c.f, score: c.s }));
    log({ ev: "open_control", name: c.x.name, pool: c.x.address, score: c.s, ...c.f });
  }
}

async function runPostmortems(st: State) {
  const recent = new Set<string>(); // one investigation per pool per run (jev and rules share picks)
  while (pmQueue.length) {
    const { p, trigger } = pmQueue.shift()!;
    if (recent.has(p.pool)) continue;
    recent.add(p.pool);
    const pm = await investigate({ id: p.id, pool: p.pool, mint: p.mint, name: p.name, opened: p.opened, closed: p.closed!, pnl: p.pnl!, size: p.size, exitReason: p.exitReason!, holdersAtEntry: p.holders }, trigger).catch((e) => ({ error: (e as Error).message }));
    log({ ev: "postmortem", id: p.id, trigger, cause: (pm as { verdict?: { cause?: string } }).verdict?.cause ?? null, avoidable: (pm as { verdict?: { avoidable?: number } }).verdict?.avoidable ?? null });
  }
  for (const v of VARIANTS)
    if (st.treasury[v].killed && !existsSync(path.join(DIR, `ALERT_${v}.json`))) {
      // Kill switch: the bot stops until Pedro restarts it. The alert file is what the notifier (Telegram, later) sends.
      writeFileSync(path.join(DIR, `ALERT_${v}.json`), JSON.stringify({ t: Date.now(), variant: v, treasury: st.treasury[v], blacklist_size: blAll().length, message: "KILL SWITCH: −30% from high-water mark. Post-mortems in data/lp/postmortems/. Restart by hand after review." }, null, 1));
      log({ ev: "ALERT", variant: v });
    }
}

export function report() {
  const st = load();
  const by = (v: Variant) => st.closed.filter((p) => p.variant === v);
  console.log(`PAPER LP · open ${st.open.length} · closed ${st.closed.length} · bankroll ${START_SOL} SOL per variant · payout ${POLICY.SWEEP_SHARE * 100}% of profit above high-water mark · FEE_K ${FEE_K}`);
  for (const v of VARIANTS) {
    const t = st.treasury[v];
    const unreal = st.open.filter((p) => p.variant === v).reduce((a, p) => a + p.value + p.fees - p.size, 0);
    console.log(`  treasury ${v.padEnd(8)} equity ${t.equity.toFixed(3)} (+${unreal.toFixed(3)} open) · paid to Pedro ${t.swept.toFixed(3)} · infra ${t.costs.toFixed(3)} · high-water ${t.hwm.toFixed(3)}${t.killed ? " · KILLED" : ""}${t.pausedUntil > Date.now() / 1000 ? " · paused" : ""}`);
  }
  for (const v of VARIANTS) {
    const xs = by(v);
    if (!xs.length) {
      console.log(`  ${v.padEnd(8)} no closed positions yet`);
      continue;
    }
    const pn = xs.map((p) => p.pnl ?? 0);
    const win = pn.filter((x) => x > 0).length;
    console.log(`  ${v.padEnd(8)} ${xs.length} closed · win ${((win / xs.length) * 100).toFixed(0)}% · total ${pn.reduce((s, x) => s + x, 0).toFixed(3)} SOL · mean ${((pn.reduce((s, x) => s + x, 0) / xs.length) * 100).toFixed(1)}% · worst ${(Math.min(...pn) * 100).toFixed(1)}%`);
  }
  for (const p of st.open) console.log(`  open ${p.variant.padEnd(8)} ${p.name.padEnd(18)} size ${p.size.toFixed(2)} · value ${p.value.toFixed(3)} + fees ${p.fees.toFixed(4)} · ${((Date.now() / 1000 - p.opened) / 3600).toFixed(1)}h`);
}

async function main() {
  mkdirSync(DIR, { recursive: true });
  if (process.argv.includes("report")) return report();
  if (!blAll().length) console.log(`blacklist seeded with ${seedFromKarma()} Karma D/F callers (watch level)`);
  console.log(`paper LP running: tick ${TICK_MS / 60000}m, ${START_SOL} SOL paper bankroll per variant, ≤${POLICY.MAX_POSITION_SHARE * 100}% per position, ≤${POLICY.MAX_OPEN} open`);
  for (;;) {
    const st = load();
    try {
      await mark(st);
      await runPostmortems(st);
      for (const v of VARIANTS) {
        const { paid } = settle(st.treasury[v], Math.floor(Date.now() / 1000));
        if (paid) log({ ev: "payout", variant: v, sol: paid, equity: st.treasury[v].equity });
      }
      await openNew(st);
    } catch (e) {
      log({ ev: "error", msg: (e as Error).message.slice(0, 200) });
    }
    st.lastTick = Date.now();
    save(st);
    if (process.argv.includes("--once")) return;
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

if (process.argv[1]?.endsWith("paper.ts")) main();
