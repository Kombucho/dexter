import type { KV } from "../cache";

/**
 * The tide under every coin: is the broad crypto market risk-on or risk-off right now. Not a call on
 * any coin, context — aping a fresh launch into a bleeding BTC is a different bet than into a green
 * one, and the scan should say which world you're in.
 *
 * All keyless from Binance (verified): spot klines for trend, futures "data" endpoints for the
 * derivatives skew. There is NO free market-wide liquidation feed (Binance retired the public one,
 * Coinglass paywalls it), so "squeeze pressure" is an honest PROXY built from funding + open
 * interest + the gap between retail and top-trader positioning, never labelled as real liquidations.
 */

const SPOT = "https://api.binance.com/api/v3";
const FUT = "https://fapi.binance.com";

const SYMBOLS = [
  { key: "BTC", pair: "BTCUSDT" },
  { key: "SOL", pair: "SOLUSDT" },
  { key: "ETH", pair: "ETHUSDT" },
] as const;

export type AssetKey = (typeof SYMBOLS)[number]["key"];

export type Trend = "up" | "down" | "chop";

export interface AssetRegime {
  symbol: AssetKey;
  price: number | null;
  /** The tide's frame, on CLOSED 4h candles: this asset's multi-speed score through the same 0.3/0.1 band. */
  trend: Trend | null;
  /** Multi-speed 4h trend score, −1..1 (see scoreSeries). */
  score: number | null;
  /** Timing only, never the label: EMA20/50 structure on 1h closes (flips within an afternoon). */
  trend_1h: Trend | null;
  /** The backdrop: EMA20/50 structure on daily closes. */
  trend_1d: Trend | null;
  chg_24h: number | null; // fraction, e.g. -0.03 = down 3%
  chg_7d: number | null;
  funding: number | null; // latest funding rate (positive = longs pay shorts = crowded longs)
  oi_change_24h: number | null; // fraction change in open interest over ~24h
  /** Honest proxy for where a liquidation cascade would accumulate, from funding + OI direction. */
  squeeze: "longs-crowded" | "shorts-crowded" | "balanced" | null;
}

export type Risk = "risk-on" | "risk-off" | "mixed";

export interface MarketRegime {
  as_of: number;
  assets: AssetRegime[];
  risk: Risk;
  /** BTC-weighted multi-speed 4h score, −1..1, the number under the label (BTC 0.5, SOL 0.25, ETH 0.25). */
  score: number | null;
  /** Unix seconds of the 4h close where the current label took hold. */
  since: number | null;
  /** What the 1h read would say right now, when it disagrees with the tide: the timing note. */
  hourly: Risk | null;
  /** One-line human read of the tide. */
  note: string;
}

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** EMA of `xs` at every index (null until `period` values). */
function emaSeries(xs: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(xs.length).fill(null);
  if (xs.length < period) return out;
  const k = 2 / (period + 1);
  let e = xs.slice(0, period).reduce((s, x) => s + x, 0) / period;
  out[period - 1] = e;
  for (let i = period; i < xs.length; i++) out[i] = e = xs[i] * k + e * (1 - k);
  return out;
}

/** EMA20/50 structure at every close (the 1h timing note and the daily backdrop): up = close above EMA50 with EMA20 over it. */
function trendSeries(closes: number[]): (Trend | null)[] {
  const e20 = emaSeries(closes, 20);
  const e50 = emaSeries(closes, 50);
  return closes.map((c, i) => {
    const a = e20[i];
    const b = e50[i];
    if (a == null || b == null) return null;
    return c > b && a > b ? "up" : c < b && a < b ? "down" : "chop";
  });
}

/** 4h EMA speeds, geometric-ish from ~3 to ~27 days: brackets crypto's 5-20 day momentum band. */
const SPEEDS = [20, 30, 40, 80, 120, 160];
/** Volatility window for scaling the distances, in 4h bars (30 days). */
const VOL_BARS = 180;
/** Schmitt band on the score: enter a side at ±ENTER, leave it only back inside ±LEAVE. Not tuned (see below). */
const ENTER = 0.3;
const LEAVE = 0.1;

/**
 * The tide's number at every 4h close: for each speed n, how far the close sits from EMA(n) in units of the move that
 * speed expects (σ of 4h log returns × √n), clipped to ±2 and halved, then the median across speeds. One tuned EMA pair
 * becomes a median of six, the way systematic crypto books build trend (median of weak estimators, geometric lookbacks).
 *
 * Measured 18 Oct 2026 on BTC/SOL/ETH 4h, 2022→now, forward 72h SOL: no label separates the mean return (±1pp either
 * way out of sample, a regime read is not a forecast), but the left tail splits. P(SOL falls >10% inside 72h) out of
 * sample: on 4%, mixed 10%, off 13% here, against 8% / 11% / 11% for the EMA20/50 + 8h-hold rule it replaces, at about
 * one flip a week (median state ~4.5 days). Same direction in sample (13% vs 19%). ~290 independent 72h windows OOS,
 * so ~2 standard errors: real, not precise. 0.3/0.1 kept as first picked; stricter bands split more, label less.
 */
function scoreSeries(closes: number[]): (number | null)[] {
  const emas = SPEEDS.map((n) => emaSeries(closes, n));
  const r = closes.map((c, i) => (i === 0 ? 0 : Math.log(c / closes[i - 1])));
  return closes.map((c, i) => {
    if (i < VOL_BARS) return null;
    const w = r.slice(i - VOL_BARS + 1, i + 1);
    const m = w.reduce((a, x) => a + x, 0) / w.length;
    const sd = Math.sqrt(w.reduce((a, x) => a + (x - m) ** 2, 0) / w.length);
    if (!(sd > 0)) return null;
    const zs = SPEEDS.map((n, k) => Math.max(-2, Math.min(2, (c - emas[k][i]!) / (c * sd * Math.sqrt(n)))) / 2).sort((a, b) => a - b);
    return (zs[2] + zs[3]) / 2;
  });
}

/** The band replayed over a score series: the label at every step, and the step where the current one took hold. */
function schmitt(xs: Array<number | null>): { labels: Risk[]; since: number | null } {
  let lab: Risk = "mixed";
  let since: number | null = null;
  const labels = xs.map((x, i) => {
    if (x == null) return lab;
    const next: Risk =
      lab === "risk-on"
        ? x > LEAVE ? "risk-on" : x <= -ENTER ? "risk-off" : "mixed"
        : lab === "risk-off"
          ? x < -LEAVE ? "risk-off" : x >= ENTER ? "risk-on" : "mixed"
          : x >= ENTER ? "risk-on" : x <= -ENTER ? "risk-off" : "mixed";
    if (next !== lab || since === null) since = i;
    lab = next;
    return lab;
  });
  return { labels, since };
}

const AS_TREND: Record<Risk, Trend> = { "risk-on": "up", "risk-off": "down", mixed: "chop" };

/** Closes of fully closed candles only: Binance's last kline is the one still forming, a live price that twitches. */
async function closedCandles(pair: string, interval: string, limit: number): Promise<Array<{ t: number; c: number }>> {
  const k = await getJson<unknown[][]>(`${SPOT}/klines?symbol=${pair}&interval=${interval}&limit=${limit}`);
  const now = Date.now();
  return (k ?? [])
    .filter((r) => Number(r[6]) < now)
    .map((r) => ({ t: Math.floor(Number(r[6]) / 1000) + 1, c: Number(r[4]) }))
    .filter((r) => Number.isFinite(r.c));
}

async function assetRegime(sym: (typeof SYMBOLS)[number]): Promise<{ a: AssetRegime; h4: Array<{ t: number; s: number | null }> }> {
  const out: AssetRegime = {
    symbol: sym.key,
    price: null,
    trend: null,
    score: null,
    trend_1h: null,
    trend_1d: null,
    chg_24h: null,
    chg_7d: null,
    funding: null,
    oi_change_24h: null,
    squeeze: null,
  };

  // Price and changes from 1h (200 ≈ 8.3 days); the 1h trend is the timing note. The tide itself is 4h (1000 ≈ 166
  // days: EMA160 and the 30-day vol need the warm-up), daily the backdrop.
  const [klines, h4, d1] = await Promise.all([
    getJson<unknown[][]>(`${SPOT}/klines?symbol=${sym.pair}&interval=1h&limit=200`),
    closedCandles(sym.pair, "4h", 1000),
    closedCandles(sym.pair, "1d", 120),
  ]);
  if (klines && klines.length) {
    const closes = klines.map((k) => Number(k[4])).filter((n) => Number.isFinite(n));
    const price = closes.at(-1) ?? null;
    out.price = price;
    if (price !== null && closes.length >= 24) out.chg_24h = price / closes[closes.length - 24] - 1;
    if (price !== null && closes.length >= 168) out.chg_7d = price / closes[closes.length - 168] - 1;
    out.trend_1h = trendSeries(closes.slice(0, -1)).at(-1) ?? null;
  }
  const s4 = scoreSeries(h4.map((x) => x.c));
  out.score = s4.at(-1) ?? null;
  out.trend = out.score == null ? null : AS_TREND[schmitt(s4).labels.at(-1)!];
  out.trend_1d = trendSeries(d1.map((x) => x.c)).at(-1) ?? null;

  // Derivatives: latest funding + open-interest direction over ~24h.
  const funding = await getJson<Array<{ fundingRate: string }>>(`${FUT}/fapi/v1/fundingRate?symbol=${sym.pair}&limit=1`);
  if (funding && funding[0]) out.funding = Number(funding[0].fundingRate);

  const oi = await getJson<Array<{ sumOpenInterestValue: string }>>(
    `${FUT}/futures/data/openInterestHist?symbol=${sym.pair}&period=1h&limit=24`,
  );
  if (oi && oi.length >= 2) {
    const first = Number(oi[0].sumOpenInterestValue);
    const last = Number(oi[oi.length - 1].sumOpenInterestValue);
    if (first > 0) out.oi_change_24h = last / first - 1;
  }

  // Squeeze proxy: crowded longs (positive funding + rising OI) liquidate on a dip; crowded shorts
  // (negative funding) are squeeze fuel on a pop. Not real liquidation data — a positioning read.
  if (out.funding !== null) {
    const oiRising = (out.oi_change_24h ?? 0) > 0.02;
    if (out.funding > 0.0002 && oiRising) out.squeeze = "longs-crowded";
    else if (out.funding < -0.00005) out.squeeze = "shorts-crowded";
    else out.squeeze = "balanced";
  }

  return { a: out, h4: h4.map((x, i) => ({ t: x.t, s: s4[i] })) };
}

/** Breadth across the three, BTC first (it leads). The hourly timing read only; the tide itself is the score. */
function riskOf(trends: Partial<Record<AssetKey, Trend | null>>): Risk {
  const ts = Object.values(trends);
  const ups = ts.filter((t) => t === "up").length;
  const downs = ts.filter((t) => t === "down").length;
  if (ups >= 2 && downs === 0) return "risk-on";
  if (downs >= 2 && ups === 0) return "risk-off";
  if (trends.BTC === "down" && downs >= ups) return "risk-off";
  if (trends.BTC === "up" && ups >= downs) return "risk-on";
  return "mixed";
}

/** The basket's weights: BTC leads. */
const WEIGHT: Record<AssetKey, number> = { BTC: 0.5, SOL: 0.25, ETH: 0.25 };

/** The market tide, cached 10 minutes (it can only move on a 4h close). */
export async function fetchMarketRegime(cache: KV, now: number): Promise<MarketRegime | null> {
  const key = "market_regime3"; // v3: multi-speed 4h score + band, `score`, `since`, `hourly`
  const hit = await cache.get<MarketRegime>(key);
  if (hit) return hit;

  const reads = await Promise.all(SYMBOLS.map((s) => assetRegime(s).catch(() => null)));
  const ok = reads.filter((r): r is NonNullable<typeof r> => r !== null);
  if (!ok.length) return null;
  const assets = ok.map((r) => r.a);

  // The tide: the BTC-weighted score at every shared 4h close, through the band, replayed from the start so every
  // instance reaches the same label with no stored state and knows when it took hold.
  const byT = new Map<number, Partial<Record<AssetKey, number | null>>>();
  for (const r of ok) for (const x of r.h4) byT.set(x.t, { ...(byT.get(x.t) ?? {}), [r.a.symbol]: x.s });
  const steps = [...byT].sort((a, b) => a[0] - b[0]);
  const basket = steps.map(([, sc]) => {
    const keys = ok.map((r) => r.a.symbol);
    if (keys.some((k) => sc[k] == null)) return null;
    const w = keys.reduce((a, k) => a + WEIGHT[k], 0);
    return keys.reduce((a, k) => a + WEIGHT[k] * sc[k]!, 0) / w;
  });
  const band = schmitt(basket);
  const risk: Risk = band.labels.at(-1) ?? "mixed";
  const score = basket.at(-1) ?? null;
  const since = band.since != null ? steps[band.since][0] : null;
  const hourlyRisk = riskOf(Object.fromEntries(assets.map((a) => [a.symbol, a.trend_1h])));
  const hourly = hourlyRisk !== risk ? hourlyRisk : null;

  const btc = assets.find((a) => a.symbol === "BTC");
  const pct = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;
  const btcTxt = btc && btc.chg_7d !== null ? `BTC ${pct(btc.chg_7d)} on the week` : "BTC flat";
  const timing = hourly ? ` Hourly reads ${hourly}: timing, not a turn yet.` : "";
  // What the label measured out of sample is the left tail, not the direction: say that, never "it will go up".
  const sc = score != null ? ` (score ${score >= 0 ? "+" : ""}${score.toFixed(2)})` : "";
  const note =
    (risk === "risk-on"
      ? `The tide is risk-on${sc}: ${btcTxt}, majors trending up across speeds on the 4h. Sharp drops have been rarer in this state, not ruled out.`
      : risk === "risk-off"
        ? `The tide is risk-off${sc}: ${btcTxt}, majors trending down across speeds on the 4h. Sharp drops have been more common here: every fresh launch is swimming against it.`
        : `The tide is mixed${sc}: ${btcTxt}, no strong 4h trend across majors.`) + timing;

  const regime: MarketRegime = { as_of: now, assets, risk, score, since, hourly, note };
  await cache.set(key, regime, 600);
  return regime;
}
