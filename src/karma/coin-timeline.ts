import type { KV } from "./cache";
import { RUNGS, nearestPerRung } from "./coin-ladder";
import { booksKarma, readSnapshots } from "./holders-now";
import { pumpFunCandles, pumpFunLaunch, type PumpCandle } from "./sources/pumpfun";

/**
 * How the coin aged, one row per rung (coin-ladder.ts): market cap at the rung and its move since the last one,
 * the high and the volume in between, then the holder book Karma snapshotted nearest that moment (holder count,
 * top-10 share, and the top 20 split by record).
 *
 * Price is pump.fun's own USD candles × supply: the real market by definition, bonding curve and PumpSwap pool
 * as one series, so it reaches back to launch for any pump coin. The book only exists where a snapshot was
 * taken; a rung from before Karma first looked says so instead of guessing.
 */
export interface TimelineRow {
  label: string;
  /** Unix seconds of the rung. */
  t: number;
  mcap: number | null;
  /** Change since the previous rung (or launch, for the first): 0.25 = +25%. */
  change: number | null;
  /** Highest market cap between the previous rung and this one. */
  high: number | null;
  volume_usd: number | null;
  book: {
    at: number;
    holders: number | null;
    top10: number;
    bad: number;
    good: number;
    unknown: number;
  } | null;
}

export interface Timeline {
  launch_t: number;
  source: "pump.fun";
  rows: TimelineRow[];
  /** Unix seconds of Karma's first stored book, if any. */
  first_book: number | null;
}

/** Candles covering [from, to): the last close at or before `to`, the high and the volume over the span. */
function span(cs: PumpCandle[], from: number, to: number, step: number) {
  let close: number | null = null;
  let high = 0;
  let vol = 0;
  for (const c of cs) {
    if (c.t + step <= from || c.t >= to) continue;
    high = Math.max(high, c.h);
    vol += c.v;
    close = c.c;
  }
  return { close, high: high || null, vol };
}

export async function coinTimeline(mint: string, cache: KV, now = Math.floor(Date.now() / 1000)): Promise<Timeline | null> {
  const coin = await pumpFunLaunch(mint, cache);
  if (!coin) return null;
  const launch = Math.floor(coin.created_ms / 1000);
  const rungs = RUNGS.filter((r) => launch + r.at <= now);
  if (!rungs.length) return null;

  // The finest candles that reach each rung: pump's hour candles sit on the clock hour, a launch at :15 doesn't.
  const [m1, m5, h1, { snaps }] = await Promise.all([
    pumpFunCandles(mint, coin.created_ms, "1m", cache),
    pumpFunCandles(mint, coin.created_ms, "5m", cache),
    pumpFunCandles(mint, coin.created_ms, "1h", cache),
    readSnapshots(mint),
  ]);
  const series = [{ cs: m1, step: 60 }, { cs: m5, step: 300 }, { cs: h1, step: 3600 }].filter((x) => x.cs.length);
  if (!series.length) return null;
  const covering = (to: number) => series.find((x) => x.cs[x.cs.length - 1].t + x.step >= Math.min(to, now - x.step)) ?? series[series.length - 1];
  const books = nearestPerRung(snaps, launch).slice(0, rungs.length);
  const karma = await booksKarma(books.filter((b): b is NonNullable<typeof b> => !!b).map((b) => b.h)).catch(() => []);
  let k = 0;

  const supply = coin.supply;
  const launchMcap = series[0].cs[0].o * supply;
  let prev = launchMcap;
  const rows: TimelineRow[] = rungs.map((r, i) => {
    const from = i ? launch + rungs[i - 1].at : launch;
    const { cs, step } = covering(launch + r.at);
    const s = span(cs, from, launch + r.at, step);
    const mcap = s.close != null ? s.close * supply : null;
    const change = mcap != null && prev > 0 ? mcap / prev - 1 : null;
    if (mcap != null) prev = mcap;
    const b = books[i];
    const kb = b ? karma[k++] : null;
    return {
      label: r.label,
      t: launch + r.at,
      mcap: mcap != null ? Math.round(mcap) : null,
      change,
      high: s.high != null ? Math.round(s.high * supply) : null,
      volume_usd: Math.round(s.vol),
      book: b && kb ? { at: b.t, holders: b.n ?? null, ...kb } : null,
    };
  });
  const first = snaps.length ? snaps[snaps.length - 1].t : null;
  return { launch_t: launch, source: "pump.fun", rows, first_book: first };
}
