import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gmgnSnapshot } from "../feeds/gmgn";
import { ohlcv, pool, pools, WSOL, type Pool } from "./meteora";
import { get as blGet, screen as blScreen, all as blAll, seedFromKarma } from "./blacklist";
import { blacklistedSellers, investigate, topHolders } from "./postmortem";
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
const DIR = path.join(process.cwd(), "data", "lp");
const STATE = path.join(DIR, "paper_state.json");
const LOG = path.join(DIR, "paper_log.jsonl");
const TICK_MS = 5 * 60_000;
const START_SOL = Number(process.env.PAPER_START_SOL ?? 10); // paper bankroll per variant
const BINS = 69; // Meteora's default Spot width
const MAX_HOLD_H = 24;
// Calibrated 28 Sep 2026 on 1,662 real SOL-sided positions (lp/calibrate.ts): they earn ~0.30x the pool's
// headline fee/TVL (p25 0.07, p75 0.84) because of time out of range and liquidity spread across bins.
const FEE_K = Number(process.env.FEE_K ?? 0.3);
const COST_SOL = 0.01; // round-trip tx + swap slippage on the token side, rough
// Pedro's universe for LPing: established coins, real flow.
const FILTER = `tvl>=10000 && volume_24h>=200000 && is_blacklisted=false && token_y=${WSOL}`;
const MIN_MCAP = 300_000;
const MAX_MCAP = 20_000_000;

type Variant = "jev" | "rules" | "control";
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
  closed?: number;
  exitReason?: string;
  pnl?: number;
  holders?: string[];
  why: Record<string, unknown>;
}
interface State { open: Pos[]; closed: Pos[]; lastTick: number; treasury: Record<Variant, Treasury> }

const VARIANTS = ["jev", "rules", "control"] as const;
const load = (): State => {
  const now = Math.floor(Date.now() / 1000);
  const st: State = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { open: [], closed: [], lastTick: 0 };
  // Each variant runs its own paper bankroll under Pedro's treasury rules, so payouts are tested per brain.
  st.treasury ??= Object.fromEntries(VARIANTS.map((v) => [v, newTreasury(START_SOL, now)])) as Record<Variant, Treasury>;
  for (const p of st.open) p.size ??= 1;
  for (const p of st.closed) p.size ??= 1;
  return st;
};
const save = (s: State) => writeFileSync(STATE, JSON.stringify(s, null, 1));
const log = (e: Record<string, unknown>) => appendFileSync(LOG, JSON.stringify({ t: Math.floor(Date.now() / 1000), ...e }) + "\n");

function valueAt(p: Pos, price: number) {
  const s = p.size / BINS;
  let v = 0;
  for (let k = 1; k <= BINS; k++) {
    const pk = p.entry * (1 + p.binStep / 1e4) ** -k;
    v += price < pk ? (s * price) / pk : s;
  }
  return v;
}
const rangeLow = (p: Pos) => p.entry * (1 + p.binStep / 1e4) ** -BINS;
const feeRate30m = (x: Pool) => (x.tvl > 0 ? x.fees["30m"] / x.tvl : 0); // fees per $ of TVL per 30 min

/** Candidate features: live pool stats + 24h of 1h candles from Meteora. */
async function features(x: Pool) {
  const now = Math.floor(Date.now() / 1000);
  const cs = await ohlcv(x.address, "1h", now - 25 * 3600).catch(() => []);
  const closes = cs.map((c) => c.close).filter((c) => c > 0);
  const last6 = closes.slice(-6);
  return {
    mcap: x.token_x.market_cap ?? null,
    tvl: Math.round(x.tvl),
    fee_rate_30m: +feeRate30m(x).toFixed(5),
    fee_tvl_24h_pct: +x.fee_tvl_ratio["24h"].toFixed(3), // API field is in percent
    vol_decay: x.volume["24h"] > 0 ? +((x.volume["1h"] * 24) / x.volume["24h"]).toFixed(2) : null,
    range_6h: last6.length >= 4 ? +(Math.max(...last6) / Math.min(...last6)).toFixed(2) : null,
    change_24h: closes.length >= 12 ? +(closes.at(-1)! / closes[0]).toFixed(2) : null,
    change_1h: closes.length >= 2 ? +(closes.at(-1)! / closes.at(-2)!).toFixed(2) : null,
    bin_step: x.pool_config.bin_step,
    base_fee: x.pool_config.base_fee_pct,
    launchpad: x.launchpad || null,
  };
}

/** v0 picker, straight from the strategists: fee yield, sideways chop, flow not dying, no falling knife. */
function score(f: Awaited<ReturnType<typeof features>>) {
  let s = f.fee_rate_30m;
  if (f.range_6h !== null && f.range_6h <= 1.5) s *= 1.5; // chop = LP heaven
  if (f.change_24h !== null && f.change_24h < 0.7) s *= 0.3; // one-way dump
  if (f.vol_decay !== null && f.vol_decay < 0.5) s *= 0.5; // flow fading
  return s;
}

/** v0 rug veto from GMGN's holder stats (thresholds are starting guesses; the lab replaces them). */
async function rugVeto(mint: string): Promise<{ veto: boolean; stats: Record<string, unknown> }> {
  const g = await gmgnSnapshot(mint).catch(() => null);
  if (!g) return { veto: false, stats: { gmgn: "unavailable" } };
  // GMGN's bundler % is high on nearly every busy coin (GP: 46% with 23k holders), so it isn't a veto.
  const bad = (g.gmgn_top10_rate as number) > 0.35 || (g.gmgn_dev_team_hold_rate as number) > 0.1;
  return { veto: bad, stats: g };
}

async function jevClose(p: Pos, now: Record<string, unknown>): Promise<{ close: boolean; p: number | null }> {
  if (!process.env.JEV_API_KEY) return { close: false, p: null };
  const r = await fetch("https://openrouter.ai/api/alpha/decisions", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.JEV_API_KEY}`, "content-type": "application/json", "x-title": "Dexter LP exits" },
    body: JSON.stringify({
      model: "typesafe/jev-1.13",
      state: {
        strategy: "SOL-sided Spot liquidity on a Meteora DLMM meme pool: earns fees while price is inside the range, holds the token if price falls through the range (impermanent loss). Closing banks current value + fees.",
        position: now,
      },
      questions: { close: { type: "noul", instructions: "Should this LP position be closed now to maximise expected final PnL (fees earned minus impermanent loss), considering fee flow, drawdown, trend and time held?" } },
    }),
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!r?.ok) return { close: false, p: null };
  const j = (await r.json()) as { answers: { close?: { noul?: number } } };
  const pr = j.answers.close?.noul ?? null;
  return { close: pr !== null && pr >= 0.6, p: pr };
}

let tickNo = 0;
const BAD_LOSS = -0.15; // a closed position losing ≥15% of its size gets a post-mortem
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
    const inRange = price <= p.entry && price >= rangeLow(p);
    p.value = valueAt(p, price);
    if (inRange) p.fees += p.value * feeRate30m(x) * 2 * dtH * FEE_K; // 30m rate → per hour
    p.peakValue = Math.max(p.peakValue, p.value + p.fees);
    const pnl = p.value + p.fees - p.size - COST_SOL * p.size;
    const h1 = await ohlcv(p.pool, "1h", Math.floor(Date.now() / 1000) - 2 * 3600).catch(() => []);
    const crash = h1.length >= 2 && h1.at(-1)!.close / h1.at(-2)!.open < 0.6;
    const feeFade = p.entryFeeRate > 0 ? feeRate30m(x) / p.entryFeeRate : 1;
    const state = {
      held_h: +hours.toFixed(2), pnl_sol: +pnl.toFixed(4), fees_sol: +p.fees.toFixed(4), value_sol: +p.value.toFixed(4),
      price_vs_entry: +(price / p.entry).toFixed(3), in_range: inRange, out_above: price > p.entry,
      fee_rate_now_vs_entry: +feeFade.toFixed(2), drawdown_from_peak: +((p.value + p.fees) / p.peakValue - 1).toFixed(3),
      vol_1h_usd: Math.round(x.volume["1h"]), change_1h: h1.length >= 2 ? +(h1.at(-1)!.close / h1.at(-2)!.close).toFixed(3) : null,
    };
    // Hard safety exits: never wait for Jev.
    let reason: string | null = null;
    if (price < rangeLow(p)) reason = "below_range";
    else if (p.value + p.fees < p.size * 0.65) reason = "stop_-35%";
    else if (closeAll.has(p.variant)) reason = "treasury_risk_stop";
    else if (crash) reason = "crash_1h";
    else if (tickNo % 6 === 0 && (await blacklistedSellers(p.pool, p.mint, Math.floor(Date.now() / 1000) - 1800, (w) => blGet(w)?.level === "ban").catch(() => [])).length) reason = "blacklist_seller";
    else if (hours >= MAX_HOLD_H) reason = "time_limit";
    else if (p.variant === "jev") {
      const j = await jevClose(p, state);
      log({ ev: "jev", id: p.id, p_close: j.p, ...state });
      if (j.close) reason = `jev_${j.p?.toFixed(2)}`;
    } else {
      if (price > p.entry * 1.02 && hours >= 1) reason = "out_above"; // all SOL again, fees banked
      else if (feeFade < 0.25 && hours >= 1) reason = "fee_fade";
    }
    p.lastPrice = price;
    if (reason) {
      p.closed = Math.floor(Date.now() / 1000);
      p.exitReason = reason;
      p.pnl = +pnl.toFixed(4);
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
  const sizeOf = (v: Variant) => positionSize(st.treasury[v], st.open.filter((p) => p.variant === v).length, now0);
  if (!VARIANTS.some((v) => sizeOf(v) > 0)) return;
  const r = await pools({ sortBy: "fee_tvl_ratio_1h:desc", filterBy: FILTER, pageSize: 100 }).catch(() => null);
  if (!r) return;
  const held = new Set(st.open.flatMap((p) => [p.pool, p.mint]));
  const eligible = r.data.filter((x) => !held.has(x.address) && !held.has(x.token_x.address) && (x.token_x.market_cap ?? 0) >= MIN_MCAP && (x.token_x.market_cap ?? 0) <= MAX_MCAP);
  if (!eligible.length) return;
  const scored: { x: Pool; f: Awaited<ReturnType<typeof features>>; s: number }[] = [];
  for (const x of eligible.slice(0, 30)) {
    const f = await features(x);
    scored.push({ x, f, s: score(f) });
  }
  scored.sort((a, b) => b.s - a.s);
  let pick: (typeof scored)[number] | null = null;
  let veto: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (const c of scored.slice(0, 8)) {
    if (seen.has(c.x.token_x.address)) continue;
    seen.add(c.x.token_x.address);
    const holders = await topHolders(c.x.token_x.address).catch(() => []);
    const bl = blScreen(null, holders);
    if (bl.veto) {
      log({ ev: "veto_blacklist", name: c.x.name, hits: bl.hits.map((h) => ({ a: h.address, level: h.level, roles: h.roles })) });
      continue;
    }
    (c as { holders?: string[] }).holders = holders;
    const v = await rugVeto(c.x.token_x.address);
    if (!v.veto) {
      pick = c;
      veto = v.stats;
      break;
    }
    log({ ev: "veto", name: c.x.name, stats: v.stats });
  }
  const now = Math.floor(Date.now() / 1000);
  const mk = (c: { x: Pool; f: Record<string, unknown> }, variant: Variant, why: Record<string, unknown>): Pos => ({
    id: `${variant}:${c.x.address.slice(0, 6)}:${now}`, variant, pool: c.x.address, name: c.x.name, mint: c.x.token_x.address, opened: now, size: sizeOf(variant),
    entry: c.x.current_price, binStep: c.x.pool_config.bin_step, fees: 0, value: sizeOf(variant), lastPrice: c.x.current_price,
    entryFeeRate: feeRate30m(c.x), peakValue: sizeOf(variant), why, holders: (c as { holders?: string[] }).holders,
  });
  if (pick) {
    for (const v of ["jev", "rules"] as const) if (sizeOf(v) > 0) st.open.push(mk(pick, v, { ...pick.f, score: pick.s, gmgn: veto }));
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
  for (const v of ["jev", "rules", "control"] as const) {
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
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

if (process.argv[1]?.endsWith("paper.ts")) main();
