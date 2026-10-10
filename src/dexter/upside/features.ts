/**
 * UPSIDE FEATURES. Everything here is knowable at t0: bars and trades at or before t0,
 * a Jupiter audit fetched at the signal, and the existing dump model as a gate.
 * Bot cutoffs and the dump-gate percentile are constants. They are not fit on a test window.
 */

/** A wallet is a bot when it has at least this many trades and its median gap is at most BOT_MAX_GAP_S. */
export const BOT_MIN_TRADES = 8;
export const BOT_MAX_GAP_S = 2;
/** 1h sell count / buy count below this is the honeypot flag. */
export const HONEYPOT_SELL_BUY = 0.1;
/** Dump percentile at or above this fails the gate. Fixed; not tuned on the test slice. */
export const DUMP_GATE_MAX_PCTL = 90;
/** pump.fun graduates at about 85 real SOL. */
export const CURVE_GRADUATION_SOL = 85;

export interface MinuteBar {
  /** Open time, unix seconds. */
  t: number;
  o: number;
  c: number;
  v: number;
  mcap?: number | null;
}

export interface MomentumFeatures {
  ret_5m: number | null;
  ret_15m: number | null;
  ret_30m: number | null;
  ret_60m: number | null;
  drawdown_from_high: number | null;
  bars_since_high: number | null;
  vol_5m: number | null;
  vol_15m: number | null;
  vol_60m: number | null;
  vol_acceleration: number | null;
  active_bar_share: number | null;
  realized_vol_30m: number | null;
  up_bar_share: number | null;
  max_bar_jump: number | null;
  time_to_mcap_s: number | null;
}

export interface FlowTrade {
  t: number;
  side: "buy" | "sell";
  sol: number;
  wallet: string;
}

export interface FlowFeatures {
  net_sol_5m: number;
  net_sol_15m: number;
  unique_buyers_5m: number;
  unique_buyers_15m: number;
  nonbot_buyers_5m: number;
  nonbot_buyers_15m: number;
  sell_buy_ratio_1h: number | null;
  honeypot_flag: boolean | null;
  sol_per_trade: number | null;
  curve_progress: number | null;
  fill_sol_per_min: number | null;
}

interface Bar5 {
  t: number;
  end: number;
  o: number;
  c: number;
  v: number;
  mcap: number | null;
}

/** Closed 5-minute bars built only from 1-minute bars that themselves closed at or before t0. */
export function closedFiveMinute(bars: MinuteBar[], t0: number, barSec = 60): Bar5[] {
  const closed = bars
    .filter((b) => b.t + barSec <= t0 && b.c > 0 && b.o > 0)
    .sort((a, b) => a.t - b.t);
  const groups = new Map<number, MinuteBar[]>();
  for (const b of closed) {
    const g = Math.floor(b.t / 300) * 300;
    const xs = groups.get(g);
    if (xs) xs.push(b);
    else groups.set(g, [b]);
  }
  const out: Bar5[] = [];
  for (const [t, xs] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    const end = t + 300;
    if (end > t0) continue;
    if (xs.length < Math.min(5, 300 / barSec)) continue;
    const mcaps = xs.map((x) => x.mcap).filter((m): m is number => m !== null && m !== undefined && m > 0);
    out.push({ t, end, o: xs[0].o, c: xs[xs.length - 1].c, v: xs.reduce((s, x) => s + (x.v > 0 ? x.v : 0), 0), mcap: mcaps.length ? mcaps[mcaps.length - 1] : null });
  }
  return out;
}

function ret(bars: Bar5[], n: number): number | null {
  if (bars.length <= n) return null;
  const prev = bars[bars.length - 1 - n].c;
  const last = bars[bars.length - 1].c;
  if (!(prev > 0)) return null;
  return last / prev - 1;
}

function stdev(xs: number[]): number | null {
  if (xs.length < 2) return null;
  const m = xs.reduce((s, x) => s + x, 0) / xs.length;
  const v = xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1);
  return Math.sqrt(v);
}

export function momentumFeatures(bars: MinuteBar[], t0: number, opts: { barSec?: number; mcapLevel?: number | null } = {}): MomentumFeatures {
  const five = closedFiveMinute(bars, t0, opts.barSec ?? 60);
  const last = five.at(-1) ?? null;
  const window = five.slice(-12);
  const empty: MomentumFeatures = {
    ret_5m: null, ret_15m: null, ret_30m: null, ret_60m: null, drawdown_from_high: null, bars_since_high: null,
    vol_5m: null, vol_15m: null, vol_60m: null, vol_acceleration: null, active_bar_share: null, realized_vol_30m: null,
    up_bar_share: null, max_bar_jump: null, time_to_mcap_s: null,
  };
  if (!last || !window.length) return empty;
  const hi = Math.max(...window.map((b) => b.c));
  let since = 0;
  for (let i = window.length - 1; i >= 0; i--) {
    if (window[i].c === hi) {
      since = window.length - 1 - i;
      break;
    }
  }
  const vol = (n: number) => five.slice(-n).reduce((s, b) => s + b.v, 0);
  const v5 = vol(1);
  const prior = five.length >= 2 ? five[five.length - 2].v : 0;
  const logRets: number[] = [];
  const recent = five.slice(-7);
  for (let i = 1; i < recent.length; i++) {
    if (recent[i - 1].c > 0 && recent[i].c > 0) logRets.push(Math.log(recent[i].c / recent[i - 1].c));
  }
  const jumps: number[] = [];
  for (let i = 1; i < window.length; i++) if (window[i - 1].c > 0) jumps.push(window[i].c / window[i - 1].c - 1);
  let timeToMcap: number | null = null;
  if (opts.mcapLevel && opts.mcapLevel > 0) {
    const hit = five.find((b) => b.mcap !== null && b.mcap >= opts.mcapLevel!);
    timeToMcap = hit ? hit.end - five[0].t : null;
  }
  return {
    ret_5m: ret(five, 1),
    ret_15m: ret(five, 3),
    ret_30m: ret(five, 6),
    ret_60m: ret(five, 12),
    drawdown_from_high: hi > 0 ? 1 - last.c / hi : null,
    bars_since_high: since,
    vol_5m: v5,
    vol_15m: vol(3),
    vol_60m: vol(12),
    vol_acceleration: prior > 0 ? v5 / prior - 1 : null,
    active_bar_share: window.filter((b) => b.v > 0).length / window.length,
    realized_vol_30m: stdev(logRets.slice(-6)),
    up_bar_share: window.filter((b) => b.c >= b.o).length / window.length,
    max_bar_jump: jumps.length ? Math.max(...jumps) : null,
    time_to_mcap_s: timeToMcap,
  };
}

/** Median gap rule. Uses only the timestamps passed in (caller must already have dropped t > t0). */
export function isBot(times: number[]): boolean {
  if (times.length < BOT_MIN_TRADES) return false;
  const s = [...times].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < s.length; i++) gaps.push(s[i] - s[i - 1]);
  gaps.sort((a, b) => a - b);
  const mid = gaps[Math.floor(gaps.length / 2)];
  return mid <= BOT_MAX_GAP_S;
}

function netSol(trades: FlowTrade[]): number {
  return trades.reduce((s, t) => s + (t.side === "buy" ? t.sol : -t.sol), 0);
}

function buyers(trades: FlowTrade[], bots: Set<string>, nonbot: boolean): number {
  const s = new Set<string>();
  for (const t of trades) {
    if (t.side !== "buy" || !t.wallet) continue;
    if (nonbot && bots.has(t.wallet)) continue;
    s.add(t.wallet);
  }
  return s.size;
}

export function flowFeatures(trades: FlowTrade[], t0: number, realSol: number | null = null): FlowFeatures {
  const seen = trades.filter((t) => t.t <= t0 && t.t > t0 - 3600 && t.sol >= 0);
  const inWin = (sec: number) => seen.filter((t) => t.t > t0 - sec);
  const times = new Map<string, number[]>();
  for (const t of seen) {
    if (!t.wallet) continue;
    const xs = times.get(t.wallet);
    if (xs) xs.push(t.t);
    else times.set(t.wallet, [t.t]);
  }
  const bots = new Set([...times.entries()].filter(([, ts]) => isBot(ts)).map(([w]) => w));
  const h = inWin(3600);
  const buys = h.filter((t) => t.side === "buy").length;
  const sells = h.filter((t) => t.side === "sell").length;
  const ratio = buys > 0 ? sells / buys : null;
  const m5 = inWin(300);
  const solSum = m5.reduce((s, t) => s + t.sol, 0);
  const span = m5.length ? Math.max(1 / 60, (Math.max(...m5.map((t) => t.t)) - Math.min(...m5.map((t) => t.t))) / 60) : null;
  return {
    net_sol_5m: netSol(m5),
    net_sol_15m: netSol(inWin(900)),
    unique_buyers_5m: buyers(m5, bots, false),
    unique_buyers_15m: buyers(inWin(900), bots, false),
    nonbot_buyers_5m: buyers(m5, bots, true),
    nonbot_buyers_15m: buyers(inWin(900), bots, true),
    sell_buy_ratio_1h: ratio,
    honeypot_flag: ratio === null ? null : ratio < HONEYPOT_SELL_BUY,
    sol_per_trade: m5.length ? solSum / m5.length : null,
    curve_progress: realSol === null || !Number.isFinite(realSol) ? null : realSol / CURVE_GRADUATION_SOL,
    fill_sol_per_min: span && span > 0 ? m5.filter((t) => t.side === "buy").reduce((s, t) => s + t.sol, 0) / span : null,
  };
}

export interface RulesInput {
  momentum: MomentumFeatures | null;
  flow: FlowFeatures | null;
  organicScore: number | null;
  isSus: boolean | null;
  mintDisabled: boolean | null;
  freezeDisabled: boolean | null;
  /** Jupiter top-holder percent. Used because audit.isSus is often absent. Not a substitute name for isSus. */
  topHoldersPct?: number | null;
  /** RugCheck score_normalised. Higher is worse. */
  rugcheckNorm?: number | null;
  dump: { score: number; pctl: number; imputed: boolean } | null;
}

export interface RulesRead {
  score: number;
  dump_gate: boolean | null;
  /** Share of the rule inputs that were actually present. */
  coverage: number;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/**
 * Fixed weights, declared here, not estimated on a sample. The only number chosen
 * from data is the threshold, and that happens on the validation slice.
 */
export function rulesScore(f: RulesInput): RulesRead {
  let score = 0;
  let present = 0;
  const total = 13;
  const add = (ok: boolean, term: number) => {
    if (!ok) return;
    present++;
    score += term;
  };
  const m = f.momentum;
  add(m?.ret_15m !== null && m?.ret_15m !== undefined, m?.ret_15m != null ? clamp(m.ret_15m, -1, 2) : 0);
  add(m?.ret_5m !== null && m?.ret_5m !== undefined, m?.ret_5m != null ? 0.4 * clamp(m.ret_5m, -1, 2) : 0);
  add(!!f.flow, f.flow ? Math.min(f.flow.nonbot_buyers_15m, 40) * 0.02 : 0);
  add(!!f.flow, f.flow ? clamp(f.flow.net_sol_15m, -50, 50) * 0.01 : 0);
  add(f.organicScore !== null, f.organicScore !== null ? (clamp(f.organicScore, 0, 100) / 100) * 0.5 : 0);
  add(f.flow?.sell_buy_ratio_1h !== null && f.flow?.sell_buy_ratio_1h !== undefined, f.flow?.sell_buy_ratio_1h != null ? Math.min(f.flow.sell_buy_ratio_1h, 2) * 0.25 : 0);
  add(f.flow?.honeypot_flag !== null && f.flow?.honeypot_flag !== undefined, f.flow?.honeypot_flag ? -1.5 : 0);
  add(f.isSus !== null, f.isSus ? -1 : 0);
  add(f.mintDisabled !== null, f.mintDisabled === false ? -0.6 : 0);
  add(f.freezeDisabled !== null, f.freezeDisabled === false ? -0.8 : 0);
  // Holder concentration and RugCheck are scored on their own. A missing isSus is not filled in from them.
  add(f.topHoldersPct !== null && f.topHoldersPct !== undefined && Number.isFinite(f.topHoldersPct), f.topHoldersPct != null && f.topHoldersPct >= 50 ? -0.5 : 0);
  add(f.rugcheckNorm !== null && f.rugcheckNorm !== undefined && Number.isFinite(f.rugcheckNorm), f.rugcheckNorm != null ? -0.01 * clamp(f.rugcheckNorm, 0, 100) : 0);
  const dumpKnown = !!f.dump && !f.dump.imputed;
  add(dumpKnown, dumpKnown && f.dump ? -0.005 * f.dump.pctl : 0);
  const gate = !f.dump || f.dump.imputed ? null : f.dump.pctl < DUMP_GATE_MAX_PCTL;
  return { score, dump_gate: gate, coverage: present / total };
}
