import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ohlcv, type Candle } from "./meteora";
import { COST_FIXED_SOL, COST_SOL, MIN_HOLD_H } from "./strategy";

/**
 * EXIT LAB: replay LP exit policies on the price paths real LPs actually faced (data/lp/setups.csv), same entry,
 * same 1 SOL SOL-sided Spot position (69 bins below entry, the pool's bin step), 5m Meteora candles for 36h.
 *
 * Fee model (the weak part, stated plainly): fees accrue per 5m bar only while the close sits inside the range,
 * proportional to that bar's volume × the pool's base fee × K ÷ bins (the same SOL spread over more bins means less
 * liquidity in the active bin). There's no TVL history, so K can't be derived; it's calibrated on the real
 * positions (their real width `bins` and real hold time must reproduce their real fee_pct):
 *   per-setup K_i  per pool-hour (captures each pool's TVL/crowding), clipped to the p10-p90 of all K_i so pools
 *                  the replay barely saw in range can't produce absurd fee rates; global K when never in range
 *   global K       one constant: Σ real fees ÷ Σ raw replay fees over the real holds
 * Value uses the bin model (bins convert at their own price, path-independent). Cost per round trip and per
 * re-anchor: COST_FIXED_SOL + COST_SOL × the share of value still held as TOKEN at close (only that part is
 * swapped). Dynamic fees and our own liquidity's effect on price are ignored. Widths: 69 / 120 / 180 bins.
 */
const LAB = path.join(process.cwd(), "data", "lp");
const N_LATE = 1000;
const N_EARLY = 500;
const BAR = 300;
const HORIZON_H = 36;
const WIDTHS = [69, 120, 180];

interface Setup { pool: string; opened: number; hold_h: number; bins: number; bin_step: number; base_fee: number; pnl_pct: number; fee_pct: number }
interface Policy { name: string; kind: "hold" | "rules" | "trail"; holdH?: number; mom?: number; keep?: number; reanchor?: boolean }

const POLICIES: Policy[] = [
  { name: "hold12", kind: "hold", holdH: 12 },
  { name: "hold24", kind: "hold", holdH: 24 },
  { name: "rules", kind: "rules" },
];
for (const mom of [0.3, 0.4, 0.5]) for (const keep of [0.5, 0.6, 0.75]) for (const reanchor of [true, false]) POLICIES.push({ name: `trail_m${mom}_k${keep}${reanchor ? "_ra" : "_nora"}`, kind: "trail", mom, keep, reanchor });

function loadSetups(): Setup[] {
  const [h, ...rows] = readFileSync(path.join(LAB, "setups.csv"), "utf8").trim().split("\n");
  const cols = h.split(",");
  const now = Date.now() / 1000;
  return rows
    .map((r) => Object.fromEntries(r.split(",").map((v, i) => [cols[i], v])))
    .map((o) => ({ pool: o.pool, opened: +o.opened, hold_h: +o.hold_h, bins: Math.max(1, +o.bins || 69), bin_step: +o.bin_step, base_fee: +o.base_fee, pnl_pct: +o.pnl_pct, fee_pct: +o.fee_pct }))
    .filter((s) => s.hold_h >= 0.5 && s.opened < now - HORIZON_H * 3600 && s.bin_step > 0 && Number.isFinite(s.fee_pct))
    .sort((a, b) => a.opened - b.opened);
}

/** Even stride through time: ~N_EARLY from the earlier half, ~N_LATE from the later half (more like today). */
function sample(all: Setup[]): Setup[] {
  const mid = Math.floor(all.length / 2);
  const pick = (xs: Setup[], n: number) => (xs.length <= n ? xs : Array.from({ length: n }, (_, i) => xs[Math.floor((i * xs.length) / n)]));
  return [...pick(all.slice(0, mid), N_EARLY), ...pick(all.slice(mid), N_LATE)];
}

const lowOf = (entry: number, bs: number, bins: number) => entry * (1 + bs / 1e4) ** -bins;
/** Position value (fraction of size) and the part of it held as token, at `price`. */
function valueAt(entry: number, bs: number, price: number, bins: number) {
  const s = 1 / bins;
  let v = 0;
  let tok = 0;
  for (let k = 1; k <= bins; k++) {
    const pk = entry * (1 + bs / 1e4) ** -k;
    if (price < pk) {
      v += (s * price) / pk;
      tok += (s * price) / pk;
    } else v += s;
  }
  return { v, tok };
}
const roundTrip = (tokenShare: number) => COST_FIXED_SOL + COST_SOL * tokenShare;

/** Raw (K = 1) fee units a hold at `bins` width earns over the first `hours`: Σ in-range bar volume × fee ÷ bins. */
function rawFees(cs: Candle[], bs: number, baseFee: number, hours: number, bins: number) {
  const entry = cs[0].open;
  const low = lowOf(entry, bs, bins);
  let f = 0;
  for (const c of cs) {
    if (c.timestamp - cs[0].timestamp >= hours * 3600) break;
    if (c.close <= entry && c.close >= low) f += (c.volume * (baseFee / 100)) / bins;
  }
  return f;
}

interface Result { pnl: number; holdH: number; reanchors: number; fee: number; reason: string }
function simulate(cs: Candle[], bs: number, baseFee: number, K: number, p: Policy, bins: number): Result {
  let entry = cs[0].open;
  let low = lowOf(entry, bs, bins);
  let fees = 0;
  let banked = 0;
  let reanchors = 0;
  let peakGain = 0;
  let aboveBars = 0;
  let peakVol = 0;
  let feeTotal = 0;
  const t0 = cs[0].timestamp;
  const cap = p.kind === "hold" ? p.holdH! : 24;
  const vol1h = (i: number) => cs.slice(Math.max(0, i - 11), i + 1).reduce((s, c) => s + c.volume, 0);
  let firstHourVol = 0;
  let value = 1;
  let tok = 0;
  const close = (reason: string, holdH: number): Result => ({ pnl: banked + value + fees - 1 - roundTrip(tok), holdH, reanchors, fee: feeTotal, reason });
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    const h = (c.timestamp + BAR - t0) / 3600;
    if (c.close <= entry && c.close >= low) {
      const f = ((c.volume * (baseFee / 100)) / bins) * K;
      fees += f;
      feeTotal += f;
    }
    ({ v: value, tok } = valueAt(entry, bs, c.close, bins));
    const gain = value + fees - 1;
    peakGain = Math.max(peakGain, gain);
    const v1 = vol1h(i);
    if (i === 11) firstHourVol = v1;
    if (i >= 11) peakVol = Math.max(peakVol, v1);
    // Hard exits (all policies)
    if (c.close < low) return close("below_range", h);
    if (value + fees < 0.65) return close("stop_-35%", h);
    if (h >= cap) return close("time", h);
    if (p.kind === "rules" && h >= MIN_HOLD_H) {
      if (c.close > entry * 1.02) return close("out_above", h);
      if (firstHourVol > 0 && v1 < 0.25 * firstHourVol) return close("fee_fade", h);
    }
    if (p.kind === "trail") {
      aboveBars = c.close > entry ? aboveBars + 1 : 0;
      if (p.reanchor && aboveBars >= 2 && v1 >= 0.5 * peakVol) {
        banked += value + fees - 1 - roundTrip(tok);
        reanchors++;
        entry = c.close;
        low = lowOf(entry, bs, bins);
        fees = 0;
        value = 1;
        tok = 0;
        peakGain = 0;
        aboveBars = 0;
        continue;
      }
      if (h >= 1 && peakVol > 0 && v1 < p.mom! * peakVol) return close("momentum_fade", h);
      if (peakGain >= 0.01 && gain < p.keep! * peakGain) return close("trail_lock", h);
    }
  }
  const last = cs[cs.length - 1];
  return close("data_end", (last.timestamp + BAR - t0) / 3600);
}

function stats(rs: Result[]) {
  const p = rs.map((r) => r.pnl * 100).sort((a, b) => a - b);
  const q = (f: number) => p[Math.min(p.length - 1, Math.floor(p.length * f))];
  const mean = p.reduce((s, x) => s + x, 0) / p.length;
  const clip = p.reduce((s, x) => s + Math.max(-50, Math.min(50, x)), 0) / p.length;
  const days = rs.reduce((s, r) => s + r.holdH / 24, 0);
  const perDay = (rs.reduce((s, r) => s + r.pnl, 0) / days) * 100; // % of capital per capital-day
  const perDayClip = (rs.reduce((s, r) => s + Math.max(-0.5, Math.min(0.5, r.pnl)), 0) / days) * 100;
  const reasons: Record<string, number> = {};
  for (const r of rs) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
  return {
    n: rs.length,
    mean: +mean.toFixed(3),
    median: +q(0.5).toFixed(3),
    clipped_mean: +clip.toFixed(3),
    win: +((rs.filter((r) => r.pnl > 0).length / rs.length) * 100).toFixed(1),
    worst5: +q(0.05).toFixed(2),
    worst1: +q(0.01).toFixed(2),
    hold_h: +(rs.reduce((s, r) => s + r.holdH, 0) / rs.length).toFixed(2),
    reanchors: +(rs.reduce((s, r) => s + r.reanchors, 0) / rs.length).toFixed(2),
    fee_pct: +((rs.reduce((s, r) => s + r.fee, 0) / rs.length) * 100).toFixed(3),
    pct_per_capital_day: +perDay.toFixed(3),
    clipped_pct_per_capital_day: +perDayClip.toFixed(3),
    reasons,
  };
}

async function main() {
  const setups = sample(loadSetups());
  console.log(`exit lab: ${setups.length} setups (${N_EARLY} earlier half, ${N_LATE} later half), 5m candles × ${HORIZON_H}h`);
  const paths: { s: Setup; cs: Candle[] }[] = [];
  let done = 0;
  const work = async (s: Setup) => {
    const cs = (await ohlcv(s.pool, "5m", s.opened, s.opened + HORIZON_H * 3600).catch(() => [])).filter((c) => c.close > 0 && c.open > 0).sort((a, b) => a.timestamp - b.timestamp);
    if (cs.length >= 24) paths.push({ s, cs });
    if (++done % 200 === 0) console.log(`  candles ${done}/${setups.length} (${paths.length} usable)`);
  };
  for (let b = 0; b < setups.length; b += 8) await Promise.all(setups.slice(b, b + 8).map(work));
  paths.sort((a, b) => a.s.opened - b.s.opened);
  const midT = paths[Math.floor(paths.length / 2)].s.opened;

  // Calibrations (at each real position's own width and hold).
  const raws = paths.map(({ s, cs }) => rawFees(cs, s.bin_step, s.base_fee, s.hold_h, s.bins));
  const meanRealFee = paths.reduce((a, x) => a + x.s.fee_pct / 100, 0) / paths.length;
  const Kglobal = paths.reduce((a, x) => a + x.s.fee_pct / 100, 0) / raws.reduce((a, x) => a + x, 0);
  const kRaw = paths.map(({ s }, i) => (raws[i] > 0 ? s.fee_pct / 100 / raws[i] : NaN));
  const finite = kRaw.filter((k) => Number.isFinite(k) && k > 0).sort((a, b) => a - b);
  const [k10, k90] = [finite[Math.floor(finite.length * 0.1)], finite[Math.floor(finite.length * 0.9)]];
  const Ki = kRaw.map((k) => (Number.isFinite(k) && k > 0 ? Math.min(k90, Math.max(k10, k)) : Kglobal));
  console.log(`calibration: global K = ${Kglobal.toExponential(3)} · per-setup K clipped to [${k10.toExponential(2)}, ${k90.toExponential(2)}] · ${kRaw.filter((k) => !Number.isFinite(k)).length} setups never in range → global K · real mean fee ${(meanRealFee * 100).toFixed(3)}%, real median bins ${[...paths.map((x) => x.s.bins)].sort((a, b) => a - b)[Math.floor(paths.length / 2)]}`);

  const out: Record<string, unknown> = { generated: Math.floor(Date.now() / 1000), setups: paths.length, K_global: Kglobal, K_clip: [k10, k90], real_mean_fee_pct: meanRealFee * 100, results: {} };
  const hdr = `${"bins".padStart(4)} ${"policy".padEnd(22)} ${"median".padStart(7)} ${"clip".padStart(7)} ${"win".padStart(4)} ${"w5%".padStart(6)} ${"w1%".padStart(6)} ${"hold".padStart(5)} ${"re".padStart(4)} ${"fee%".padStart(5)} ${"%/day".padStart(6)} ${"late".padStart(6)} ${"early".padStart(6)} ${"gK".padStart(6)}`;
  const rows: { name: string; late: number; line: string }[] = [];
  for (const bins of WIDTHS)
    for (const p of POLICIES) {
      const rs = paths.map(({ s, cs }, i) => simulate(cs, s.bin_step, s.base_fee, Ki[i], p, bins));
      const rsG = paths.map(({ s, cs }) => simulate(cs, s.bin_step, s.base_fee, Kglobal, p, bins));
      const all = stats(rs);
      const late = stats(rs.filter((_, i) => paths[i].s.opened >= midT));
      const early = stats(rs.filter((_, i) => paths[i].s.opened < midT));
      const g = stats(rsG);
      (out.results as Record<string, unknown>)[`${bins}:${p.name}`] = { bins, policy: p, perSetupK: all, late, early, binstep_le50: stats(rs.filter((_, i) => paths[i].s.bin_step <= 50)), binstep_gt50: stats(rs.filter((_, i) => paths[i].s.bin_step > 50)), globalK: g };
      rows.push({
        name: `${bins}:${p.name}`,
        late: late.clipped_pct_per_capital_day,
        line: `${String(bins).padStart(4)} ${p.name.padEnd(22)} ${all.median.toFixed(2).padStart(7)} ${all.clipped_mean.toFixed(2).padStart(7)} ${all.win.toFixed(0).padStart(4)} ${all.worst5.toFixed(1).padStart(6)} ${all.worst1.toFixed(1).padStart(6)} ${all.hold_h.toFixed(1).padStart(5)} ${all.reanchors.toFixed(1).padStart(4)} ${all.fee_pct.toFixed(2).padStart(5)} ${all.clipped_pct_per_capital_day.toFixed(2).padStart(6)} ${late.clipped_pct_per_capital_day.toFixed(2).padStart(6)} ${early.clipped_pct_per_capital_day.toFixed(2).padStart(6)} ${g.clipped_pct_per_capital_day.toFixed(2).padStart(6)}`,
      });
    }
  writeFileSync(path.join(LAB, "exitlab.json"), JSON.stringify(out, null, 1));
  console.log(`\n(per-setup K; pnl % of size; %/day = clipped(±50%) pnl ÷ capital-days; late/early = time halves; gK = global K)\n${hdr}\n${rows.map((r) => r.line).join("\n")}`);
  console.log(`\nbest on the later half (clipped %/capital-day): ${[...rows].sort((a, b) => b.late - a.late).slice(0, 6).map((b) => `${b.name} ${b.late}`).join(" · ")}`);
}

if (process.argv[1]?.endsWith("exitlab.ts")) main();
