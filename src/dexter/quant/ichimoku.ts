/**
 * Ichimoku, crypto-tuned (Pedro, 18 Oct: "one thing we should add to our thesis (so a chart analysis) is
 * https://github.com/kumotrader/ichimoku-crypto"). That repo's point is the settings: markets that never close double the
 * stock values: Tenkan 20, Kijun 60, Senkou B 120, cloud and Chikou shifted 30 (stock: 9/26/52/26). Formulas as theirs:
 *   tenkan  = (highest high + lowest low) / 2 over 20 bars        conversion line, fast equilibrium
 *   kijun   = same over 60 bars                                   base line, the level price returns to
 *   span A  = (tenkan + kijun) / 2, plotted 30 bars ahead         cloud edge, fast
 *   span B  = (highest high + lowest low) / 2 over 120 bars, 30 ahead   cloud edge, slow
 *   chikou  = close plotted 30 bars back                          momentum against 30 bars ago
 * Read on 4h candles (60 bars = 10 days, 120 = 20 days: the frame of a 72h-7d thesis) and 1h for entry timing.
 * A coin with fewer than 150 bars gets what its history allows (no span B under 120 bars), said plainly.
 */
export type Bar = { t: number; o: number; h: number; l: number; c: number; v?: number };
export const ICHI = { tenkan: 20, kijun: 60, spanB: 120, shift: 30 };

const mid = (b: Bar[], end: number, n: number) => {
  if (end + 1 < n) return null;
  let hi = -Infinity, lo = Infinity;
  for (let i = end - n + 1; i <= end; i++) { hi = Math.max(hi, b[i].h); lo = Math.min(lo, b[i].l); }
  return (hi + lo) / 2;
};

export function ichimoku(bars: Bar[] | null | undefined, tf: string) {
  const b = (bars ?? []).filter((x) => x && x.h > 0 && x.l > 0);
  const n = b.length, last = n - 1;
  if (n < ICHI.kijun) return { tf, bars: n, usable: false as const, why: `${n} ${tf} bars < ${ICHI.kijun} for the base line` };
  const price = b[last].c;
  const tenkan = mid(b, last, ICHI.tenkan)!, kijun = mid(b, last, ICHI.kijun)!;
  // the cloud under price now was computed SHIFT bars ago; the cloud ahead is computed now
  const at = last - ICHI.shift;
  const aNow = at >= 0 ? (() => { const t = mid(b, at, ICHI.tenkan), k = mid(b, at, ICHI.kijun); return t != null && k != null ? (t + k) / 2 : null; })() : null;
  const bNow = at >= 0 ? mid(b, at, ICHI.spanB) : null;
  const aAhead = (tenkan + kijun) / 2, bAhead = mid(b, last, ICHI.spanB);
  const top = aNow != null && bNow != null ? Math.max(aNow, bNow) : null, bottom = aNow != null && bNow != null ? Math.min(aNow, bNow) : null;
  const position = top == null ? "no cloud yet" : price > top ? "above cloud" : price < bottom! ? "below cloud" : "inside cloud";
  // the latest tenkan/kijun cross and how many bars ago
  let cross: { dir: "bull" | "bear"; bars_ago: number } | null = null;
  for (let i = last; i > Math.max(ICHI.kijun, last - 60); i--) {
    const t1 = mid(b, i, ICHI.tenkan)!, k1 = mid(b, i, ICHI.kijun)!, t0 = mid(b, i - 1, ICHI.tenkan)!, k0 = mid(b, i - 1, ICHI.kijun)!;
    if ((t0 - k0) * (t1 - k1) < 0 || (t0 === k0 && t1 !== k1)) { cross = { dir: t1 > k1 ? "bull" : "bear", bars_ago: last - i }; break; }
  }
  const chikou = n > ICHI.shift ? (price > b[last - ICHI.shift].h ? "above price 30 bars ago" : price < b[last - ICHI.shift].l ? "below price 30 bars ago" : "inside price 30 bars ago") : null;
  const kijunFlat = (() => { const k5 = mid(b, last - 5, ICHI.kijun); return k5 != null && Math.abs(kijun / k5 - 1) < 0.005; })();
  const pct = (x: number | null) => (x == null ? null : +(((x / price) - 1) * 100).toFixed(1));
  // a plain score of the classic signals, -5..+5: price vs cloud, tenkan vs kijun, chikou, cloud ahead colour, price vs kijun
  const score = [position === "above cloud" ? 1 : position === "below cloud" ? -1 : 0, tenkan > kijun ? 1 : tenkan < kijun ? -1 : 0, chikou?.startsWith("above") ? 1 : chikou?.startsWith("below") ? -1 : 0, bAhead == null ? 0 : aAhead > bAhead ? 1 : -1, price > kijun ? 1 : -1].reduce((a, x) => a + x, 0);
  return {
    tf, bars: n, usable: true as const, price,
    tenkan, kijun, cloud_top: top, cloud_bottom: bottom, cloud_ahead: bAhead == null ? null : { a: aAhead, b: bAhead, colour: aAhead > bAhead ? "green" : "red", thickness_pct: +((Math.abs(aAhead - bAhead) / price) * 100).toFixed(1) },
    position, tk_cross: cross, chikou, kijun_flat: kijunFlat,
    dist_pct: { tenkan: pct(tenkan), kijun: pct(kijun), cloud_top: pct(top), cloud_bottom: pct(bottom) },
    score, read: score >= 3 ? "bullish" : score <= -3 ? "bearish" : "mixed",
    note: n < ICHI.spanB + ICHI.shift ? `${n} bars: ${bAhead == null ? "no span B (under 120 bars), " : ""}${top == null ? "no cloud under price yet" : "cloud from partial history"}` : null,
  };
}

export type Ichi = ReturnType<typeof ichimoku>;

/**
 * The trade plan in levels (Pedro: "entry level, level to watch out (SL) and level to TP, in mcap terms").
 * Supports and resistances are Karma's chart levels plus the Ichimoku lines (kijun, cloud edges) on the plan's frame.
 * 18 Oct: a breakout above a thick cloud put ALLINU's entry at +99% and TROLL's at +26%: useless. Now by position:
 *   above the cloud   pullback: the strongest support under price (kijun / cloud top / Karma support)
 *   inside the cloud  aggressive: buy the cloud floor, stop under the cloud bottom (or a kijun reclaim when it sits
 *                     within 25% above); confirmed: a close over the cloud top, only if within 30%
 *   below the cloud   aggressive: the kijun reclaim (within 20%); confirmed: the cloud top (within 35%)
 *   nothing in reach  stand aside, and say why
 * Each leg: stop under the next structure below its entry (3% buffer, never deeper than -25%), TP1 / TP2 at the next
 * two resistances above it, else +1R / +2R. Reward/risk is reported; under 1.5R is labelled thin.
 */
type Leg = { style: string; entry: number; sl: number; tp1: number; tp2: number; hurdle: number | null; entry_vs_now_pct: number; sl_pct: number; tp1_pct: number; tp2_pct: number; rr1: number; rr2: number; thin: boolean };
export function plan(price: number, i4: Ichi, support: number[], resistance: number[]): (Leg & { alt: Leg | null; stand_aside?: undefined }) | { stand_aside: string; alt: null } | null {
  if (!(price > 0)) return null;
  const ichiLv = i4.usable ? [i4.kijun, i4.cloud_top, i4.cloud_bottom, i4.tenkan].filter((x): x is number => typeof x === "number" && x > 0) : [];
  const dedupe = (L: number[]) => L.filter((x, k) => !k || Math.abs(x / L[k - 1] - 1) > 0.015);
  const all = dedupe([...support, ...resistance, ...ichiLv].filter((x) => x > 0).sort((a, b) => a - b));
  const leg = (style: string, entry: number, floor?: number): Leg => {
    const under = all.filter((x) => x < entry * 0.985).sort((a, b) => b - a);
    const base = floor != null && floor < entry * 0.985 ? floor : under[0] ?? entry * 0.85;
    const sl = Math.max(entry * 0.75, base * 0.97);
    const risk = entry - sl;
    // TP1 is the first level paying at least 1R; a closer one is a hurdle to watch, not a target (PENGU 18 Oct: 0.6R)
    const over = all.filter((x) => x > entry * 1.03);
    const pays = over.filter((x) => (x - entry) / risk >= 1);
    const hurdle = over.find((x) => (x - entry) / risk < 1) ?? null;
    const tp1 = pays[0] ?? entry + risk, tp2 = pays[1] ?? Math.max(tp1 * 1.1, entry + 2 * risk);
    const rr = (tp: number) => +((tp - entry) / risk).toFixed(1);
    const pc = (x: number, y: number) => +(((x / y) - 1) * 100).toFixed(1);
    return { style, entry, sl, tp1, tp2, hurdle, entry_vs_now_pct: pc(entry, price), sl_pct: pc(sl, entry), tp1_pct: pc(tp1, entry), tp2_pct: pc(tp2, entry), rr1: rr(tp1), rr2: rr(tp2), thin: rr(tp1) < 1.5 };
  };
  const within = (x: number, maxUp: number) => x > price && x / price - 1 <= maxUp;
  const below = all.filter((x) => x < price).sort((a, b) => b - a);
  if (!i4.usable || i4.cloud_top == null || i4.cloud_bottom == null) return { ...leg("pullback", below[0] ?? price), alt: null };
  const { cloud_top: top, cloud_bottom: bot, kijun } = i4;
  if (i4.position === "above cloud") {
    const p1 = leg("pullback", below[0] ?? top);
    const deeper = below.find((x) => x < p1.entry * 0.97 && x >= bot);
    return { ...p1, alt: deeper ? leg("deeper pullback", deeper) : null };
  }
  if (i4.position === "inside cloud") {
    const floorEntry = below.find((x) => x >= bot * 0.98) ?? bot * 1.01;
    const aggressive = kijun > price && within(kijun, 0.25) ? leg("kijun reclaim", kijun * 1.01, Math.min(price, floorEntry)) : leg("cloud floor", floorEntry, bot);
    const confirmed = within(top * 1.01, 0.3) ? leg("cloud breakout", top * 1.01, Math.max(kijun < top ? kijun : bot, bot)) : null;
    return { ...aggressive, alt: confirmed };
  }
  // below the cloud
  const reclaim = kijun > price && within(kijun * 1.01, 0.2) ? leg("kijun reclaim", kijun * 1.01, below[0]) : null;
  const breakout = within(top * 1.01, 0.35) ? leg("cloud breakout", top * 1.01, Math.max(kijun, bot) < top ? Math.max(kijun, bot) : undefined) : null;
  const first = reclaim ?? breakout;
  if (!first) return { stand_aside: `below the cloud with the kijun ${(((kijun / price) - 1) * 100).toFixed(0)}% and the cloud top ${(((top / price) - 1) * 100).toFixed(0)}% above: no entry in reach`, alt: null };
  return { ...first, alt: reclaim && breakout ? breakout : null };
}

/**
 * Is the trend a market or a staircase? (Pedro, 18 Oct, on ATFS: a straight climb from $5M to $27.8M in 6 days, nearly
 * every 1h candle green, $7.3k volume in an hour on a $27.8M coin: "it's horrible ... I don't know why you think it's
 * clean". Ichimoku scored it +5, Jev read "trending up, holders adding", Karma said caution: every trend signal rewards a
 * smooth climb.) Over the last ~120 1h bars of the coin's own pool:
 *   fit     log-price linear fit R² (a straight line in log space = a stepped price)
 *   red     share of red candles
 *   dd      max drawdown from the running high
 *   flow    24h candle volume / market cap
 * Same rule as Karma's chart-shape lens (Karma 3b6f4d7, calibrated on 155 stored pump coins: 8 hits, all one fake-currency
 * family, nearest organic climb R² 0.84): 48h+ of bars, log-close R² >= 0.95, red <= 20%, drawdown <= 8%, rise >= 1.5x,
 * all of them. Flow (volume / mcap) is reported, not decided on: one pool's candles under-read migrated coins' volume.
 */
export function chartHealth(bars: Bar[] | null | undefined, mcapUsd: number) {
  const b = (bars ?? []).filter((x) => x && x.c > 0).slice(-120);
  if (b.length < 48) return null;
  const n = b.length, y = b.map((x) => Math.log(x.c)), mx = (n - 1) / 2, my = y.reduce((a, v) => a + v, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { sxy += (i - mx) * (y[i] - my); sxx += (i - mx) ** 2; syy += (y[i] - my) ** 2; }
  const r2 = syy > 0 ? (sxy * sxy) / (sxx * syy) : 0;
  const red = b.filter((x) => x.c < x.o).length / n;
  let peak = 0, dd = 0;
  for (const x of b) { peak = Math.max(peak, x.h); dd = Math.max(dd, 1 - x.l / peak); }
  const vol24 = b.slice(-24).reduce((a, x: any) => a + (Number(x.v) || 0), 0);
  const flow = mcapUsd > 0 ? vol24 / mcapUsd : null;
  const move = b[n - 1].c / b[0].c;
  const flags = [`log-linear fit R² ${r2.toFixed(3)}`, `${Math.round(red * 100)}% red candles`, `max drawdown ${(dd * 100).toFixed(1)}%`, ...(flow != null ? [`24h volume ${(flow * 100).toFixed(2)}% of mcap`] : [])];
  const manufactured = n >= 48 && r2 >= 0.95 && red <= 0.2 && dd <= 0.08 && move >= 1.5;
  return { bars: n, move: +move.toFixed(2), r2: +r2.toFixed(3), red_share: +red.toFixed(2), max_drawdown: +dd.toFixed(3), flow_24h: flow == null ? null : +flow.toFixed(4), flags, manufactured, why: manufactured ? `${move.toFixed(1)}x in ${Math.round(n / 24)} days with ${flags.join(", ")}: a staircase, not a market` : null };
}
