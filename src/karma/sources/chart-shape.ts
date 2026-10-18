import type { PumpCandle } from "./pumpfun";

/**
 * The manufactured chart: one hand stepping the price up on thin flow. ATFS (18 Oct) climbed $9.6M → $27.8M in five
 * days of 1h candles that fit a straight log line at R² 0.975, 15% of them red, never more than 2% off its high, on
 * 0.6% of mcap a day; the holder lenses saw nothing and every trend read scored it the best setup of the day.
 *
 * Calibrated on 155 stored pump scans with 2+ days of candles (18 Oct): the staircases (ATFS, WOTF, NODF, AORP ×2, and
 * IQD, GDF, XBC at 62 hours, one fake-currency family) sit at R² ≥ 0.96, ≤ 16% red, ≤ 2% drawdown; the nearest real
 * climb was R² 0.84 at 50% red. Volume isn't a gate: pump's candles only
 * carry its own pool, so a migrated coin trading elsewhere (Fartcoin, GOAT) reads near-zero there honestly.
 */
const WINDOW_BARS = 120; // five days of 1h candles
const MIN_SPAN_S = 48 * 3600;
const R2_MIN = 0.95;
const RED_MAX = 0.2;
const DRAWDOWN_MAX = 0.08;
const RISE_MIN = 1.5;

export interface ChartShape {
  bars: number;
  hours: number;
  /** Straight-line fit of log close over the window: 1 is a ruler. */
  r2: number;
  red_share: number;
  /** Deepest close below the running high. */
  max_drawdown: number;
  /** Last close over the window's first open. */
  rise: number;
  /** The last 24 bars' volume over mcap, own pool only (null without a supply). */
  vol_mcap_24h: number | null;
  staircase: boolean;
}

export function chartShape(candles: PumpCandle[], supply: number | null): ChartShape | null {
  const w = candles.slice(-WINDOW_BARS);
  if (w.length < 48) return null;
  const hours = (w[w.length - 1].t - w[0].t) / 3600;
  const y = w.map((c) => Math.log(c.c));
  const n = y.length;
  const xm = (n - 1) / 2;
  const ym = y.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  y.forEach((v, i) => {
    sxy += (i - xm) * (v - ym);
    sxx += (i - xm) ** 2;
    syy += (v - ym) ** 2;
  });
  const r2 = syy > 0 ? (sxy * sxy) / (sxx * syy) : 0;
  const red = w.filter((c) => c.c < c.o).length / n;
  let hi = 0, dd = 0;
  for (const c of w) {
    hi = Math.max(hi, c.c);
    dd = Math.max(dd, 1 - c.c / hi);
  }
  const rise = w[n - 1].c / w[0].o;
  const mcap = supply ? w[n - 1].c * supply : 0;
  const vol = w.slice(-24).reduce((a, c) => a + c.v, 0);
  return {
    bars: n,
    hours: Math.round(hours),
    r2,
    red_share: red,
    max_drawdown: dd,
    rise,
    vol_mcap_24h: mcap > 0 ? vol / mcap : null,
    staircase: hours * 3600 >= MIN_SPAN_S && r2 >= R2_MIN && red <= RED_MAX && dd <= DRAWDOWN_MAX && rise >= RISE_MIN && sxy > 0,
  };
}

/** The readout line for a staircase. */
export function staircaseText(c: ChartShape): string {
  const days = Math.round(c.hours / 24);
  const flow = c.vol_mcap_24h !== null && c.vol_mcap_24h < 0.02 ? ` on ${(c.vol_mcap_24h * 100).toFixed(1)}% of mcap a day in volume` : "";
  return `price climbed ${c.rise.toFixed(1)}× in ${days} days in a straight line (fit ${c.r2.toFixed(2)}), ${Math.round(c.red_share * 100)}% red hours, never more than ${Math.round(c.max_drawdown * 100)}% off its high${flow} — a staircase one hand is stepping up, not demand`;
}
