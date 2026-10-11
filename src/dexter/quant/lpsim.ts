import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ohlcv, type Candle } from "../lp/meteora";

/**
 * WHICH ONE-SIDED LP WINS (Pedro, 11 Oct): "I'll approach the coins 2 ways, either an LP SOL-only (the coins will drop
 * and then go up) or a coin-only LP (so the coin needs to go up). I just wanna know the best strategy for the current
 * market and coin condition."
 *
 * A DLMM bin holds SOL on one side of its price and the coin on the other, so what a position holds depends only on
 * where the price IS: it is valued from the final price, plus the fees it earned while the price traded inside its range:
 *
 *   SOL_BELOW  SOL in bins from p0 down to p0 x (1 - BELOW). The price falling through a bin turns its SOL into the coin
 *              at that bin's price; rising back turns it into SOL again at the same price. So the position alone can only
 *              lose (ending below p0 = holding a coin bought on the way down); it earns from fees while the price swings.
 *   TOKEN_ABOVE buy the coin at p0 (ENTRY_COST), then token in bins from p0 up to p0 x (1 + ABOVE). Rising through a bin
 *              sells it at that bin's price: the upside is the bin prices crossed, plus fees; falling is just holding.
 *   HOLD       buy at p0, mark at the end. NOTHING is 0.
 *
 * Fees: in each 5m candle whose range overlaps the position's range, fee rate x candle volume / pool TVL at the read,
 * per unit of capital: our capital earns what the pool's average dollar earns. Base fee only (dynamic fees ignored, so
 * fees are understated in volatile hours). Bid-Ask shape: more liquidity further from the price (weights rise linearly
 * across BINS bins). Marked at the end in USD, exit costs ignored. Ground truth: Meteora's own 5m candles of the pool.
 *
 * The test set is every saved LP read (data/quant/*.json, the sweep's Meteora pools), each pool weighted 1 / its reads.
 */
export const LP = { BELOW: 0.5, ABOVE: 1.0, BINS: 40, ENTRY_COST: 0.01, HORIZONS_H: [6, 24] as const };

type Bar = { t: number; h: number; l: number; c: number; v: number };

/** Bin prices and weights for a range, Bid-Ask shaped: weight grows away from p0. */
function bins(p0: number, side: "below" | "above") {
  const lo = side === "below" ? p0 * (1 - LP.BELOW) : p0, hi = side === "below" ? p0 : p0 * (1 + LP.ABOVE);
  const out: { b: number; w: number }[] = [];
  let tw = 0;
  for (let i = 0; i < LP.BINS; i++) {
    const b = lo * (hi / lo) ** ((i + 0.5) / LP.BINS);
    const w = side === "below" ? LP.BINS - i : i + 1; // far from p0 = heavier
    out.push({ b, w });
    tw += w;
  }
  return { lo, hi, bins: out.map((x) => ({ b: x.b, w: x.w / tw })) };
}

/** Value (as a multiple of the capital put in) when the price is p. */
export function valueAt(p0: number, p: number, side: "below" | "above") {
  const { bins: B } = bins(p0, side);
  if (side === "below") return B.reduce((a, { b, w }) => a + (p < b ? (w / b) * p : w), 0); // SOL w bought w/b coins at b
  // above: w of capital as coins bought at p0 (w/p0 coins); sold at b once crossed
  return (1 - LP.ENTRY_COST) * B.reduce((a, { b, w }) => a + (p >= b ? (w / p0) * b : (w / p0) * p), 0);
}

/** hold = mark at the horizon. stop75 = exit when SOL-below value is 75% of entry. tp = exit when a candle trades above p0. stop_tp checks the stop first. */
export type ExitMode = "hold" | "stop75" | "tp" | "stop_tp";

export function simulate(path: Bar[], p0: number, tvlUsd: number, feePct: number, exit: ExitMode = "hold") {
  const fee = feePct / 100;
  const res = (side: "below" | "above") => {
    const { lo, hi } = bins(p0, side);
    let fees = 0, inRange = 0;
    let exitPx = path[path.length - 1].c;
    let why: "hold" | "stop" | "tp" = "hold";
    const stopOn = side === "below" && (exit === "stop75" || exit === "stop_tp");
    const tpOn = side === "below" && (exit === "tp" || exit === "stop_tp");
    for (const k of path) {
      if (k.h >= lo && k.l <= hi) {
        // the share of the candle's travel inside the range: a candle mostly outside earns less
        const span = Math.max(k.h - k.l, 1e-18), inside = Math.max(0, Math.min(k.h, hi) - Math.max(k.l, lo));
        const frac = k.h === k.l ? 1 : inside / span;
        fees += (fee * k.v * frac) / Math.max(tvlUsd, 1);
        inRange += frac;
      }
      // stop uses the close. Take-profit uses the high, and loses to the stop on the same candle.
      if (stopOn && valueAt(p0, k.c, side) <= 0.75) { exitPx = k.c; why = "stop"; break; }
      if (tpOn && k.h > p0) { exitPx = k.c; why = "tp"; break; }
    }
    const pos = valueAt(p0, exitPx, side);
    return { pnl: +(pos + fees - 1).toFixed(4), position: +(pos - 1).toFixed(4), fees: +fees.toFixed(4), in_range_share: +(inRange / path.length).toFixed(2), exit: why };
  };
  const end = path[path.length - 1].c;
  return { sol_below: res("below"), token_above: res("above"), hold: +((1 - LP.ENTRY_COST) * (end / p0) - 1).toFixed(4), end_ratio: +(end / p0).toFixed(3), low_ratio: +(Math.min(...path.map((k) => k.l)) / p0).toFixed(3), high_ratio: +(Math.max(...path.map((k) => k.h)) / p0).toFixed(3) };
}

type H = Record<string, any>;
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : Number(x) || 0);

/** Before-the-read features, all from the dossier or from Meteora candles that closed before the read. */
function features(d: H, pre: Bar[]) {
  const c0 = pre.length ? pre[pre.length - 1].c : null, first = pre.length ? pre[0].c : null;
  const ret6h = c0 && first ? c0 / first - 1 : null;
  const range6h = pre.length ? Math.max(...pre.map((k) => k.h)) / Math.min(...pre.map((k) => k.l)) - 1 : null;
  const v = (a: Bar[]) => a.reduce((s, k) => s + k.v, 0);
  return {
    age_h: num(d.age_hours) || null, mcap_vs_ath: d.ath_mcap ? num(d.mcap_usd) / num(d.ath_mcap) : null,
    drawdown_4d: d.chart_1h_4d?.drawdown_from_4d_high ?? null, range_pos_4d: d.chart_1h_4d?.range_pos_4d ?? null, rsi14: d.chart_1h_4d?.rsi14 ?? null,
    fee_tvl_1h: d.fee_tvl_pct?.["1h"] ?? null, fee_tvl_24h: d.fee_tvl_pct?.["24h"] ?? null, base_fee: num(d.base_fee_pct), tvl: num(d.tvl_usd),
    ret_6h: ret6h, range_6h: range6h, vol_last2h_vs_prev: pre.length >= 48 ? v(pre.slice(-24)) / Math.max(1, v(pre.slice(-48, -24))) : null,
  };
}

/** Every saved LP read, simulated over each horizon. Meteora candles cached by the client; outcomes kept on disk. */
export async function lpBacktest(log = console.log) {
  const dir = path.join(process.cwd(), "data", "quant"), file = path.join(dir, "lp-outcomes.json");
  const done: Record<string, H> = (() => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } })();
  const now = Date.now() / 1000;
  const reads: { key: string; f: string; d: H; jev: H | null }[] = [];
  for (const f of readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\dT\d{4}\.json$/.test(f)).sort()) {
    let a: H[];
    try { a = JSON.parse(readFileSync(path.join(dir, f), "utf8")); } catch { continue; }
    for (const r of a) if (r?.kind === "lp" && r.dossier?.address) reads.push({ key: `${f}:${r.dossier.address}`, f, d: r.dossier, jev: r.jev ?? null });
  }
  let fetched = 0;
  for (const { key, f, d, jev } of reads) {
    if (done[key]?.status === "ok" || num(done[key]?.tries) >= 2) continue;
    const t0 = num(d.read_at) || Date.parse(`${f.slice(0, 13)}:${f.slice(13, 15)}:00Z`) / 1000;
    if (now < t0 + 24 * 3600 + 600) continue;
    const cs = (await ohlcv(d.address, "5m", Math.floor(t0 - 6 * 3600), Math.floor(t0 + 24 * 3600)).catch(() => [] as Candle[]))
      .map((k) => ({ t: k.timestamp, h: k.high, l: k.low, c: k.close, v: k.volume })).sort((a, b) => a.t - b.t);
    fetched++;
    const pre = cs.filter((k) => k.t + 300 <= t0), post = cs.filter((k) => k.t >= t0);
    const p0 = pre.length ? pre[pre.length - 1].c : post[0]?.c;
    if (!p0 || post.length < 12) { done[key] = { status: "no_data", tries: num(done[key]?.tries) + 1 }; continue; }
    const out: H = { status: "ok", pool: d.pool, address: d.address, token: d.token, read_at: t0, p0, features: features(d, pre), jev_setup: jev?.setup?.choice ?? null, jev_fees_beat: jev?.fees_beat_loss_6h?.noul ?? null };
    for (const h of LP.HORIZONS_H) {
      const p = post.filter((k) => k.t < t0 + h * 3600);
      out[`h${h}`] = p.length >= 6 ? simulate(p, p0, num(d.tvl_usd), num(d.base_fee_pct)) : null;
    }
    done[key] = out;
    if (fetched % 20 === 0) { log(`lp outcomes: ${fetched} fetched`); writeFileSync(file, JSON.stringify(done, null, 1)); }
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(done, null, 1));
  return Object.values(done).filter((x) => x.status === "ok");
}

// ---------- the report: which strategy wins, overall and by coin condition ----------
type O = H & { features: ReturnType<typeof features> };
const STRATS = ["sol_below", "token_above", "hold", "nothing"] as const;
type Strat = (typeof STRATS)[number];
const pnlOf = (o: O, h: number, s: Strat) => (s === "nothing" ? 0 : s === "hold" ? num(o[`h${h}`]?.hold) : num(o[`h${h}`]?.[s]?.pnl));
const weights = (L: O[]) => { const per = new Map<string, number>(); for (const o of L) per.set(o.address, (per.get(o.address) ?? 0) + 1); return L.map((o) => 1 / per.get(o.address)!); };
function wmean(L: O[], f: (o: O) => number) { const w = weights(L); const W = w.reduce((a, x) => a + x, 0); return W ? L.reduce((a, o, i) => a + w[i] * f(o), 0) / W : 0; }
const pct = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;

/** Bootstrap over POOLS (a pool read 10 times is one pool): 90% interval of the pool-weighted mean. */
function poolCI(L: O[], f: (o: O) => number, n = 1000) {
  const pools = [...new Set(L.map((o) => o.address))], by = new Map(pools.map((p) => [p, L.filter((o) => o.address === p)]));
  let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const ms: number[] = [];
  for (let i = 0; i < n; i++) { const S = Array.from({ length: pools.length }, () => by.get(pools[Math.floor(rnd() * pools.length)])!).flat(); ms.push(wmean(S, f)); }
  ms.sort((a, b) => a - b);
  return [ms[Math.floor(n * 0.05)], ms[Math.floor(n * 0.95)]];
}

const FEATS: [keyof ReturnType<typeof features>, string][] = [
  ["ret_6h", "price move, last 6h"], ["drawdown_4d", "off the 4-day high"], ["fee_tvl_1h", "fee/TVL last hour"], ["range_6h", "swing size, last 6h"],
  ["age_h", "pool's coin age (h)"], ["vol_last2h_vs_prev", "volume last 2h vs the 2h before"], ["mcap_vs_ath", "mcap / ATH"],
];

export function lpReport(all: O[], log = console.log) {
  for (const h of LP.HORIZONS_H) {
    const L = all.filter((o) => o[`h${h}`]);
    if (!L.length) continue;
    log(`\n${h}h after the read: ${L.length} reads, ${new Set(L.map((o) => o.address)).size} pools (each pool weighted 1 / its reads)`);
    for (const s of STRATS) {
      if (s === "nothing") continue;
      const m = wmean(L, (o) => pnlOf(o, h, s)), win = wmean(L, (o) => (pnlOf(o, h, s) > 0 ? 1 : 0)), [lo, hi] = poolCI(L, (o) => pnlOf(o, h, s));
      const extra = s === "hold" ? "" : ` (position ${pct(wmean(L, (o) => num(o[`h${h}`][s].position)))}, fees ${pct(wmean(L, (o) => num(o[`h${h}`][s].fees)))}, in range ${Math.round(wmean(L, (o) => num(o[`h${h}`][s].in_range_share)) * 100)}% of the time)`;
      log(`  ${s.padEnd(12)} mean ${pct(m)} [90% ${pct(lo)} .. ${pct(hi)}] · wins ${Math.round(win * 100)}%${extra}`);
    }
    log(`  by coin condition (thirds of the reads; mean result per strategy, best marked *):`);
    for (const [k, label] of FEATS) {
      const V = L.filter((o) => o.features[k] !== null && Number.isFinite(o.features[k] as number)).sort((a, b) => num(a.features[k]) - num(b.features[k]));
      if (V.length < 30) continue;
      const cut = [V[Math.floor(V.length / 3)], V[Math.floor((2 * V.length) / 3)]].map((o) => num(o.features[k]));
      const parts = [V.filter((o) => num(o.features[k]) < cut[0]), V.filter((o) => num(o.features[k]) >= cut[0] && num(o.features[k]) < cut[1]), V.filter((o) => num(o.features[k]) >= cut[1])];
      const fmtv = (x: number) => (Math.abs(x) < 10 ? x.toFixed(2) : Math.round(x).toString());
      const names = [`< ${fmtv(cut[0])}`, `${fmtv(cut[0])}..${fmtv(cut[1])}`, `>= ${fmtv(cut[1])}`];
      const cells = parts.map((P, i) => {
        const ms = STRATS.map((s) => wmean(P, (o) => pnlOf(o, h, s))), best = ms.indexOf(Math.max(...ms));
        return `${names[i]} (${new Set(P.map((o) => o.address)).size}p): ${STRATS.slice(0, 3).map((s, j) => `${s === "sol_below" ? "SOL" : s === "token_above" ? "TOK" : "HOLD"} ${pct(ms[j])}${best === j ? "*" : ""}`).join(" ")}${best === 3 ? " · nothing*" : ""}`;
      });
      log(`    ${label.padEnd(32)} ${cells.join("  |  ")}`);
    }
    // out of sample: rules (best strategy per third, per feature) learned on the first 60% of reads in time, applied to the rest
    const T = [...L].sort((a, b) => a.read_at - b.read_at), split = Math.floor(T.length * 0.6), train = T.slice(0, split), test = T.slice(split);
    log(`  out of sample (learn on reads before ${new Date(test[0].read_at * 1000).toISOString().slice(0, 16)}, ${train.length} reads; test on the ${test.length} after):`);
    for (const s of STRATS) log(`    always ${s.padEnd(12)} test mean ${pct(wmean(test, (o) => pnlOf(o, h, s)))}`);
    for (const [k, label] of FEATS) {
      const V = train.filter((o) => o.features[k] !== null).sort((a, b) => num(a.features[k]) - num(b.features[k]));
      if (V.length < 30) continue;
      const cut = [num(V[Math.floor(V.length / 3)].features[k]), num(V[Math.floor((2 * V.length) / 3)].features[k])];
      const third = (o: O) => (num(o.features[k]) < cut[0] ? 0 : num(o.features[k]) < cut[1] ? 1 : 2);
      const rule = [0, 1, 2].map((i) => { const P = V.filter((o) => third(o) === i); const ms = STRATS.map((s) => wmean(P, (o) => pnlOf(o, h, s))); return STRATS[ms.indexOf(Math.max(...ms))]; });
      const Tt = test.filter((o) => o.features[k] !== null);
      if (Tt.length < 10) continue;
      log(`    by ${label.padEnd(32)} rule [${rule.join(", ")}] → test mean ${pct(wmean(Tt, (o) => pnlOf(o, h, rule[third(o)])))} (always-nothing 0, best single strategy on the same ${Tt.length}: ${pct(Math.max(...STRATS.map((s) => wmean(Tt, (o) => pnlOf(o, h, s)))))})`);
    }
    // Jev's setup call, scored
    const J = L.filter((o) => o.jev_setup);
    if (J.length >= 20) {
      const map: Record<string, Strat> = { bid_ask_sol_below: "sol_below", token_side_above: "token_above", skip: "nothing" };
      const C = J.filter((o) => map[o.jev_setup]);
      if (C.length >= 10) log(`  Jev's setup when it said SOL-below / token-above / skip (${C.length} reads): followed → mean ${pct(wmean(C, (o) => pnlOf(o, h, map[o.jev_setup])))} · always SOL-below on those ${pct(wmean(C, (o) => pnlOf(o, h, "sol_below")))} · always token-above ${pct(wmean(C, (o) => pnlOf(o, h, "token_above")))}`);
    }
  }
}
