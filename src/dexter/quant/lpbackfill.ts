import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  WSOL,
  meteoraStats,
  ohlcv,
  pool as fetchPool,
  pools,
  portfolio,
  positionsPnl,
  volumeHistory,
  type Candle,
  type DlmmPool,
  type PortfolioPool,
  type PositionPnl,
  type VolumeBar,
} from "../feeds/meteora";
import topLps from "../lp/top_lps.json";

/**
 * Read-only backfill of closed Meteora DLMM positions for the public top-LP wallets.
 * Writes data/quant/lp-real.json (gitignored). Does not sign, does not scan chain owners,
 * and does not print wallet addresses (prefixes only).
 *
 * Pool fee/TVL and TVL at the open are not in the API. They stay null. Today's /pools
 * fee_tvl_ratio is not used as a stand-in.
 */

const YEAR_SEC = 365 * 86400;
const HOUR = 3600;
const STABLE_MINTS = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB", // USD1
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", // PYUSD
]);
const STABLE_SYMBOLS = new Set([
  "USDC", "USDT", "USD1", "PYUSD", "USDS", "UXD", "EURC", "USDH", "FDUSD",
  "SOL", "WSOL", "MSOL", "BSOL", "JITOSOL", "JUPSOL", "INF", "HSOL",
]);

const PER_MONTH = numEnv("LPBACKFILL_PER_MONTH", 3);
const MAX_POOLS = numEnv("LPBACKFILL_MAX_POOLS", 36);
const PAGE_SIZE = numEnv("LPBACKFILL_PAGE_SIZE", 20);
const MAX_POSITIONS = numEnv("LPBACKFILL_MAX_POSITIONS", 9000);
const PORTFOLIO_PAGES = numEnv("LPBACKFILL_PORTFOLIO_PAGES", 12);
const FEATURE_CALLS = numEnv("LPBACKFILL_FEATURE_CALLS", 700);
const MIN_DEPOSIT_SOL = 0.05;

function numEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" && v !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};
const round = (v: number | null, d = 4): number | null => (v == null || !Number.isFinite(v) ? null : +v.toFixed(d));
const iso = (sec: number) => new Date(sec * 1000).toISOString().replace(".000Z", "Z");
const dayKey = (sec: number) => iso(sec).slice(0, 10);
const prefix = (addr: string) => addr.slice(0, 4);

export function isStable(symbol: string | undefined, mint: string | undefined): boolean {
  if (mint && (mint === WSOL || STABLE_MINTS.has(mint))) return true;
  const s = (symbol ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return STABLE_SYMBOLS.has(s);
}

/** Seconds if the API sent seconds, milliseconds if it sent milliseconds. */
export function toSec(t: number | null | undefined): number | null {
  if (t == null || !Number.isFinite(t) || t <= 0) return null;
  return t > 1e11 ? t / 1000 : t;
}

export type Side = "sol_below" | "token" | "two_sided";

/** SOL-only deposits sit in bins under the active price. A 2% dust leg does not flip the side. */
export function classifySide(depTokenSol: number, depQuoteSol: number): Side | null {
  const tot = depTokenSol + depQuoteSol;
  if (!(tot > 0)) return null;
  if (depTokenSol / tot <= 0.02) return "sol_below";
  if (depQuoteSol / tot <= 0.02) return "token";
  return "two_sided";
}

export function holdBucket(hours: number): "<1h" | "1-6h" | "6-24h" | "1-3d" | ">3d" {
  if (hours < 1) return "<1h";
  if (hours < 6) return "1-6h";
  if (hours < 24) return "6-24h";
  if (hours < 72) return "1-3d";
  return ">3d";
}

export type RangeVsOpen = "below" | "through" | "above";
export function rangeVsOpen(minPrice: number, maxPrice: number, price: number | null): RangeVsOpen | null {
  if (!(price != null && price > 0 && minPrice > 0 && maxPrice > 0)) return null;
  if (maxPrice <= price * 1.001) return "below";
  if (minPrice >= price * 0.999) return "above";
  return "through";
}

/**
 * Features knowable at openSec. Hourly highs and closes of the in-progress candle are after the open, so
 * the price is that candle's open, and ranges use only candles that finished before openSec.
 */
/** Open of the hourly candle that contains t. That open is known at the candle's start, which is <= t. */
export function priceKnownAt(bars: Candle[], t: number): number | null {
  let best: Candle | null = null;
  for (const b of bars) {
    if (b.timestamp <= t && t < b.timestamp + HOUR && b.open > 0 && (!best || b.timestamp > best.timestamp)) best = b;
  }
  return best?.open ?? null;
}

export function featuresAtOpen(bars: Candle[], openSec: number, createdMs: number | null, priceNow: number | null, mcapNow: number | null) {
  const price = priceKnownAt(bars, openSec);
  const earlier = priceKnownAt(bars, openSec - 6 * HOUR);
  const complete = (lookback: number) => bars.filter((b) => b.timestamp >= openSec - lookback && b.timestamp + HOUR <= openSec && b.high > 0 && b.low > 0);
  const rangeOf = (lookback: number, minBars: number) => {
    const xs = complete(lookback);
    if (xs.length < minBars || !(price != null && price > 0)) return null;
    const hi = Math.max(...xs.map((b) => b.high));
    const lo = Math.min(...xs.map((b) => b.low));
    return (hi - lo) / price;
  };
  const pre6 = complete(6 * HOUR);
  const pre3d = complete(72 * HOUR);
  const vol6 = pre6.length ? pre6.reduce((a, b) => a + (b.volume || 0), 0) : null;
  const hi3 = pre3d.length >= 12 ? Math.max(...pre3d.map((b) => b.high)) : null;
  const createdSec = createdMs == null ? null : toSec(createdMs);
  const ageH = createdSec != null && openSec > createdSec ? (openSec - createdSec) / 3600 : null;
  const mcap = price != null && price > 0 && priceNow != null && priceNow > 0 && mcapNow != null && mcapNow > 0 ? mcapNow * (price / priceNow) : null;
  return {
    price,
    pool_age_h: ageH,
    mcap_usd: mcap,
    mcap_method: mcap != null ? ("const_supply" as const) : null,
    fee_tvl: null as null,
    vol_tvl: null as null,
    vol_6h: vol6,
    ret_6h: price != null && earlier != null && earlier > 0 ? price / earlier - 1 : null,
    range_2h: rangeOf(2 * HOUR, 2),
    range_6h: rangeOf(6 * HOUR, 4),
    drawdown_3d: hi3 != null && price != null && hi3 > 0 ? 1 - price / hi3 : null,
  };
}

/** Age in [1d, 10d] and 6h return not worse than -10%. Fee/TVL at open is unavailable, so this is not the full rule. */
export function loopholePartial(ageH: number | null, ret6: number | null): boolean | null {
  if (ageH == null || ret6 == null) return null;
  return ageH >= 24 && ageH <= 240 && ret6 >= -0.1;
}

/** Drawdown from the 3-day high (not the lifetime ATH) plus a tight 2h and 6h range. Two-way flow is not in pool candles. */
export function stablesPartial(drawdown: number | null, range2: number | null, range6: number | null): boolean | null {
  if (drawdown == null || range2 == null || range6 == null) return null;
  return drawdown >= 0.5 && range2 <= 0.15 && range6 <= 0.25;
}

export interface LpRealRow {
  wallet_id: string;
  wallet_prefix: string;
  pool: string;
  symbol: string;
  mint: string;
  opened: number;
  closed: number;
  hold_h: number;
  side: Side | null;
  deposit_sol: number;
  fees_sol: number;
  pnl_sol: number;
  pool_age_h: number | null;
  mcap_usd: number | null;
  ret_6h: number | null;
  range_2h: number | null;
  range_6h: number | null;
  drawdown_3d: number | null;
  fee_usd: number | null;
  pool_fees_usd: number | null;
  fee_share_of_pool: number | null;
  fee_window: "1h" | "24h" | null;
}

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const quantile = (xs: number[], p: number): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
};
const ratio = (r: LpRealRow): number | null => (r.deposit_sol > 0 && Number.isFinite(r.pnl_sol) ? r.pnl_sol / r.deposit_sol : null);
const feeRatio = (r: LpRealRow): number | null => (r.deposit_sol > 0 && Number.isFinite(r.fees_sol) ? r.fees_sol / r.deposit_sol : null);

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => (s = (1664525 * s + 1013904223) >>> 0) / 4294967296;
}

/** Equal weight inside the group, then equal weight across groups. Sorted keys so the interval does not move with hash seed. */
function grouped(rows: LpRealRow[], key: (r: LpRealRow) => string, value: (r: LpRealRow) => number | null) {
  const g = new Map<string, number[]>();
  for (const r of rows) {
    const y = value(r);
    if (y == null || !Number.isFinite(y)) continue;
    const k = key(r);
    const a = g.get(k) ?? [];
    a.push(y);
    g.set(k, a);
  }
  const keys = [...g.keys()].sort();
  const means = keys.map((k) => mean(g.get(k)!)!);
  return { means, nGroups: keys.length, n: [...g.values()].reduce((a, xs) => a + xs.length, 0) };
}

function withCi(rows: LpRealRow[], key: (r: LpRealRow) => string, value: (r: LpRealRow) => number | null, seed = 7) {
  const g = grouped(rows, key, value);
  const pos = rows.map(value).filter((x): x is number => x != null && Number.isFinite(x));
  const wins = grouped(rows, key, (r) => (r.deposit_sol > 0 ? (r.pnl_sol > 0 ? 1 : 0) : null));
  let lo: number | null = null;
  let hi: number | null = null;
  if (g.means.length === 1) lo = hi = g.means[0];
  else if (g.means.length > 1) {
    const rnd = lcg(seed);
    const boots: number[] = [];
    for (let i = 0; i < 1000; i++) {
      let s = 0;
      for (let j = 0; j < g.means.length; j++) s += g.means[Math.floor(rnd() * g.means.length)];
      boots.push(s / g.means.length);
    }
    boots.sort((a, b) => a - b);
    lo = boots[50];
    hi = boots[949];
  }
  return {
    n: g.n,
    groups: g.nGroups,
    mean: round(mean(g.means), 4),
    ci90: [round(lo, 4), round(hi, 4)] as [number | null, number | null],
    median: round(median(pos), 4),
    p25: round(quantile(pos, 0.25), 4),
    p75: round(quantile(pos, 0.75), 4),
    win_rate: round(mean(wins.means), 4),
  };
}

function bucket<T extends string>(rows: LpRealRow[], label: (r: LpRealRow) => T, order: T[]) {
  return order.map((name) => ({ bucket: name, ...withCi(rows.filter((r) => label(r) === name), (r) => r.pool, ratio) }));
}

function mcapBucket(m: number | null): "under_200k" | "200k_1M" | "1M_5M" | "over_5M" | "unknown" {
  if (m == null) return "unknown";
  if (m < 200_000) return "under_200k";
  if (m < 1_000_000) return "200k_1M";
  if (m < 5_000_000) return "1M_5M";
  return "over_5M";
}
function ageBucket(h: number | null): "<6h" | "6h-1d" | "1-3d" | "3-10d" | "10-30d" | ">30d" | "unknown" {
  if (h == null) return "unknown";
  if (h < 6) return "<6h";
  if (h < 24) return "6h-1d";
  if (h < 72) return "1-3d";
  if (h < 240) return "3-10d";
  if (h < 720) return "10-30d";
  return ">30d";
}

export function buildReport(rows: LpRealRow[]) {
  const sol = rows.filter((r) => r.side === "sol_below");
  const byHold = bucket(sol, (r) => holdBucket(r.hold_h), ["<1h", "1-6h", "6-24h", "1-3d", ">3d"]);
  const days = [...new Set(sol.map((r) => dayKey(r.opened)))].sort().map((day) => ({
    day,
    ...withCi(sol.filter((r) => dayKey(r.opened) === day), (r) => r.pool, ratio),
  }));
  const months = [...new Set(days.map((d) => d.day.slice(0, 7)))].map((month) => ({
    month,
    ...withCi(sol.filter((r) => dayKey(r.opened).startsWith(month)), (r) => r.pool, ratio),
  }));
  const ruleRows = (flag: boolean | null) => sol.filter((r) => loopholePartial(r.pool_age_h, r.ret_6h) === flag);
  const stableRows = (flag: boolean | null) => sol.filter((r) => stablesPartial(r.drawdown_3d, r.range_2h, r.range_6h) === flag);
  const feeByHold = (["<1h", "1-6h", "6-24h", "1-3d", ">3d"] as const).map((name) => {
    const xs = sol.filter((r) => holdBucket(r.hold_h) === name);
    const shares = (window: "1h" | "24h" | null) => xs
      .filter((r) => (window == null || r.fee_window === window) && r.fee_share_of_pool != null && r.fee_share_of_pool >= 0 && r.fee_share_of_pool < 5)
      .map((r) => r.fee_share_of_pool!);
    const all = shares(null);
    const hourly = shares("1h");
    return {
      bucket: name,
      n: xs.length,
      fee_over_deposit_median: round(median(xs.map(feeRatio).filter((x): x is number => x != null)), 4),
      pnl_over_deposit_pool_weighted: withCi(xs, (r) => r.pool, ratio).mean,
      fee_share_of_pool_fees_median: round(median(all), 4),
      n_with_pool_fees: all.length,
      fee_share_1h_median: round(median(hourly), 4),
      n_fee_share_1h: hourly.length,
    };
  });
  const wallets = [...new Set(sol.map((r) => r.wallet_id))].sort();
  const consistent = wallets.map((id) => {
    const xs = sol.filter((r) => r.wallet_id === id);
    const byDay = new Map<string, number>();
    for (const r of xs) byDay.set(dayKey(r.opened), (byDay.get(dayKey(r.opened)) ?? 0) + r.pnl_sol);
    const green = [...byDay.values()].filter((p) => p > 0).length;
    return {
      wallet_prefix: xs[0]?.wallet_prefix ?? id,
      days: byDay.size,
      green_days: green,
      consistent: green >= 5,
      pnl_over_deposit: round(mean(xs.map(ratio).filter((x): x is number => x != null)), 4),
      n: xs.length,
    };
  }).sort((a, b) => b.green_days - a.green_days || b.days - a.days);
  return {
    n: rows.length,
    sides: {
      sol_below: rows.filter((r) => r.side === "sol_below").length,
      token: rows.filter((r) => r.side === "token").length,
      two_sided: rows.filter((r) => r.side === "two_sided").length,
    },
    sol_below: {
      pool_weighted: withCi(sol, (r) => r.pool, ratio),
      wallet_weighted: withCi(sol, (r) => r.wallet_id, ratio, 11),
      by_hold: byHold,
      days_n: days.length,
      days_green: days.filter((d) => d.n > 0 && (d.mean ?? 0) > 0).length,
      by_day: days,
      by_month: months,
      by_mcap: bucket(sol, (r) => mcapBucket(r.mcap_usd), ["under_200k", "200k_1M", "1M_5M", "over_5M", "unknown"]),
      by_age: bucket(sol, (r) => ageBucket(r.pool_age_h), ["<6h", "6h-1d", "1-3d", "3-10d", "10-30d", ">30d", "unknown"]),
      by_fee_tvl: [{ bucket: "unavailable_at_open", n: sol.length, mean: null, note: "fee/TVL at the open is not in the API; today's pool fee_tvl_ratio was not used" }],
    },
    loophole: {
      full_rule: null,
      full_rule_reason: "Needs 24h fee/TVL at open >= 10%. That number is not in the API at the open, so the rule is not applied.",
      partial_age_and_6h: {
        match: withCi(ruleRows(true), (r) => r.pool, ratio),
        miss: withCi(ruleRows(false), (r) => r.pool, ratio),
        unknown: ruleRows(null).length,
      },
    },
    stables: {
      two_way_flow: null,
      two_way_reason: "Pool candles are aggregate volume. They do not show two-way flow.",
      partial_drawdown_and_tight_range: {
        match: withCi(stableRows(true), (r) => r.pool, ratio),
        miss: withCi(stableRows(false), (r) => r.pool, ratio),
        unknown: stableRows(null).length,
        drawdown_note: "Drawdown is from the high of completed 1h candles in the 72h before open, not from a lifetime ATH.",
      },
    },
    fee_capture: {
      capture_multiple_vs_pool_average: null,
      answers_2_2x: false,
      reason: "Break-even of 2.2x is fees earned divided by the pool's fee/TVL on the same capital over the same window. Volume history has fees and volume and no TVL. Today's /pools TVL and fee_tvl_ratio are a different window and are not used. The multiple is not identified.",
      by_hold: feeByHold,
    },
    consistent_wallets: {
      rule: "SOL-below pnl in SOL summed by open-day > 0 on at least 5 distinct days, inside this sample.",
      selection: "Wallets are the committed top-LP list (ranked 2026-09-28: at least 30 positions, 5 days, net > 0), not a random draw of LPs.",
      wallets: consistent,
    },
  };
}

export function formatReport(report: ReturnType<typeof buildReport>, extra: Record<string, unknown> = {}): string {
  const pct = (x: number | null | undefined) => (x == null ? "n/a" : `${(x * 100).toFixed(2)}%`);
  const line = (name: string, s: { n: number; groups: number; mean: number | null; ci90: [number | null, number | null]; median: number | null; win_rate: number | null }) =>
    `${name.padEnd(16)} n ${String(s.n).padStart(5)} pools ${String(s.groups).padStart(4)}  pool-wt ${pct(s.mean)}  90% [${pct(s.ci90[0])}, ${pct(s.ci90[1])}]  median ${pct(s.median)}  win ${pct(s.win_rate)}`;
  const sb = report.sol_below;
  const out = [
    `positions ${report.n}  SOL-below ${report.sides.sol_below}  token ${report.sides.token}  two-sided ${report.sides.two_sided}`,
    line("SOL-below", sb.pool_weighted),
    `wallet-weighted ${pct(sb.wallet_weighted.mean)}  90% [${pct(sb.wallet_weighted.ci90[0])}, ${pct(sb.wallet_weighted.ci90[1])}]  wallets ${sb.wallet_weighted.groups}`,
    `open-days with a positive pool-weighted SOL-below mean: ${sb.days_green}/${sb.days_n}`,
    "by hold (realized close, not a mark at 6h/24h/3d):",
    ...sb.by_hold.map((b) => line(b.bucket, b)),
    "by month (open day):",
    ...sb.by_month.map((b) => line(b.month, b)),
    "by mcap at open (constant-supply estimate):",
    ...sb.by_mcap.map((b) => line(b.bucket, b)),
    "by pool age at open:",
    ...sb.by_age.map((b) => line(b.bucket, b)),
    "by fee/TVL at open: unavailable (not substituted from the live pool)",
    `loophole full rule: not applied. partial (age 1-10d and 6h >= -10%) match ${line("", report.loophole.partial_age_and_6h.match).trim()}`,
    `loophole partial miss ${line("", report.loophole.partial_age_and_6h.miss).trim()}  unknown ${report.loophole.partial_age_and_6h.unknown}`,
    `stables partial (3d drawdown >= 50% and tight 2h/6h; two-way unobserved) match ${line("", report.stables.partial_drawdown_and_tight_range.match).trim()}`,
    `stables partial miss ${line("", report.stables.partial_drawdown_and_tight_range.miss).trim()}  unknown ${report.stables.partial_drawdown_and_tight_range.unknown}`,
    "fee capture vs pool average: not identified (no TVL history). 2.2x is unanswered.",
    ...report.fee_capture.by_hold.map((b) => `${b.bucket.padEnd(8)} fee/deposit median ${pct(b.fee_over_deposit_median)}  pool-wt pnl ${pct(b.pnl_over_deposit_pool_weighted)}  share of pool fees ${pct(b.fee_share_of_pool_fees_median)}  1h-window share ${pct(b.fee_share_1h_median)} (n ${b.n_fee_share_1h})`),
    "consistent wallets (prefix, green days / days, SOL-below pnl/deposit):",
    ...report.consistent_wallets.wallets.filter((w) => w.consistent).map((w) => `  ${w.wallet_prefix}…  ${w.green_days}/${w.days} days  ${pct(w.pnl_over_deposit)}  n ${w.n}`),
  ];
  if (extra.discovery) out.unshift(JSON.stringify(extra.discovery));
  return out.join("\n");
}

interface SlimPool {
  address: string;
  name: string;
  mint: string;
  symbol: string;
  createdMs: number;
  price: number;
  mcap: number | null;
  binStep: number | null;
}

function slimFrom(p: DlmmPool): SlimPool | null {
  const createdMs = p.created_at > 1e11 ? p.created_at : p.created_at > 0 ? p.created_at * 1000 : 0;
  if (!(createdMs > 1_704_067_200_000)) return null; // before 2024-01-01 is epoch junk
  return {
    address: p.address,
    name: p.name,
    mint: p.token_x?.address ?? "",
    symbol: p.token_x?.symbol ?? "",
    createdMs,
    price: num(p.current_price),
    mcap: num(p.token_x?.market_cap) || null,
    binStep: p.pool_config?.bin_step ?? null,
  };
}

export async function discoverSolPools(nowSec = Date.now() / 1000) {
  const cutoffMs = (nowSec - YEAR_SEC) * 1000;
  const index = new Map<string, SlimPool>();
  let pages = 0;
  let stables = 0;
  let epoch = 0;
  let total = 0;
  let newest = 0;
  let oldest = Infinity;
  const filter = `token_y=${WSOL}`;
  for (let page = 1; page <= 200; page++) {
    const j = await pools({ sortBy: "pool_created_at:desc", filterBy: filter, pageSize: 1000, page });
    total = j.total;
    const rows = j.data ?? [];
    pages++;
    if (!rows.length) break;
    let pageNewest = 0;
    for (const raw of rows) {
      const s = slimFrom(raw);
      if (!s) {
        epoch++;
        continue;
      }
      pageNewest = Math.max(pageNewest, s.createdMs);
      if (s.createdMs < cutoffMs) continue;
      newest = Math.max(newest, s.createdMs);
      oldest = Math.min(oldest, s.createdMs);
      if (isStable(s.symbol, s.mint)) {
        stables++;
        continue;
      }
      index.set(s.address, s);
    }
    console.log(`discover page ${page} indexed ${index.size}`);
    if (pageNewest < cutoffMs || rows.length < 1000) break;
  }
  let apiOldest: string | null = null;
  const lastPage = Math.max(1, Math.ceil(total / 1000));
  for (let page = lastPage; page > lastPage - 5 && page >= 1 && !apiOldest; page--) {
    try {
      const far = await pools({ sortBy: "pool_created_at:desc", filterBy: filter, pageSize: 1000, page });
      const times = (far.data ?? []).map((p) => slimFrom(p)?.createdMs ?? 0).filter((t) => t > 0);
      if (times.length) apiOldest = iso(Math.min(...times) / 1000);
    } catch {
      break;
    }
  }
  return {
    index,
    summary: {
      sol_quote_pools: total,
      pages_scanned: pages,
      memecoin_pools_created_past_year: index.size,
      stables_skipped: stables,
      epoch_rows: epoch,
      newest: newest ? iso(newest / 1000) : null,
      oldest_in_year: oldest < Infinity ? iso(oldest / 1000) : null,
      api_oldest_real_on_last_page: apiOldest,
      note: "Counted SOL-quote pools whose created_at is inside the past 365 days, dropping stables, SOL, and liquid-staking symbols. The API list continues further back; the last page is probed only for its oldest real date. Positions are not listed on the pool, so closed positions come from the public top-LP wallets.",
    },
  };
}

function pickPools(rows: PortfolioPool[]): PortfolioPool[] {
  const sol = rows.filter((p) => p.tokenYMint === WSOL && !isStable(p.tokenX, p.tokenXMint));
  const byMonth = new Map<string, PortfolioPool[]>();
  for (const p of sol) {
    const t = toSec(p.lastClosedAt ?? null);
    if (!t) continue;
    const k = iso(t).slice(0, 7);
    const a = byMonth.get(k) ?? [];
    a.push(p);
    byMonth.set(k, a);
  }
  const out: PortfolioPool[] = [];
  for (const month of [...byMonth.keys()].sort().reverse()) {
    const ranked = byMonth.get(month)!.sort((a, b) => num(b.totalDepositSol) - num(a.totalDepositSol));
    for (const p of ranked.slice(0, PER_MONTH)) out.push(p);
    if (out.length >= MAX_POOLS) break;
  }
  return out.slice(0, MAX_POOLS);
}

function legSol(book: PositionPnl["allTimeDeposits"], side: "tokenX" | "tokenY"): number {
  return num(book?.[side]?.amountSol);
}

function mergeRanges(ranges: [number, number][]): [number, number][] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + HOUR) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function chunks(ranges: [number, number][], span: number): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of ranges) {
    for (let t = a; t < b; t += span) out.push([t, Math.min(b, t + span)]);
  }
  return out;
}

/** Cache hits do not spend the budget. A miss spends one call. */
async function spend<T>(budget: { left: number }, fn: () => Promise<T>): Promise<T | null> {
  if (budget.left <= 0) return null;
  const before = meteoraStats.network;
  try {
    const v = await fn();
    if (meteoraStats.network > before) budget.left--;
    return v;
  } catch {
    if (meteoraStats.network > before) budget.left--;
    return null;
  }
}

function topChunks(ranges: [number, number][], span: number, score: (c: [number, number]) => number, cap: number): [number, number][] {
  return chunks(ranges, span)
    .map((c) => ({ c, n: score(c) }))
    .filter((s) => s.n > 0)
    .sort((a, b) => b.n - a.n || a.c[0] - b.c[0])
    .slice(0, cap)
    .map((s) => s.c);
}

function feesInWindow(bars: VolumeBar[], open: number, close: number, width: number) {
  let fees = 0;
  let volume = 0;
  let hit = false;
  for (const b of bars) {
    if (b.timestamp < close && b.timestamp + width > open) {
      fees += num(b.fees);
      volume += num(b.volume);
      hit = true;
    }
  }
  return hit ? { fees, volume } : null;
}

interface Built {
  row: LpRealRow;
  record: Record<string, unknown>;
}

function buildPosition(walletId: string, walletPrefix: string, meta: SlimPool, binStep: number | null, p: PositionPnl, bars: Candle[], vol: VolumeBar[] | null, volWidth: number | null): Built | null {
  const opened = toSec(p.createdAt);
  const closed = toSec(p.closedAt);
  if (!opened || !closed || closed <= opened || !p.isClosed) return null;
  const depX = legSol(p.allTimeDeposits, "tokenX");
  const depY = legSol(p.allTimeDeposits, "tokenY");
  const deposit = num(p.allTimeDeposits?.total?.sol) || depX + depY;
  if (deposit < MIN_DEPOSIT_SOL) return null;
  const feat = featuresAtOpen(bars, opened, meta.createdMs, meta.price || null, meta.mcap);
  const minPrice = num(p.minPrice);
  const maxPrice = num(p.maxPrice);
  const side = classifySide(depX, depY);
  const window = vol && volWidth ? feesInWindow(vol, opened, closed, volWidth) : null;
  const feeUsdRaw = p.allTimeFees?.total?.usd;
  const feeUsd = feeUsdRaw == null || feeUsdRaw === "" ? null : num(feeUsdRaw);
  const share = window && feeUsd != null && window.fees > 0 ? feeUsd / window.fees : null;
  const row: LpRealRow = {
    wallet_id: walletId,
    wallet_prefix: walletPrefix,
    pool: meta.address,
    symbol: meta.symbol,
    mint: meta.mint,
    opened,
    closed,
    hold_h: (closed - opened) / 3600,
    side,
    deposit_sol: deposit,
    fees_sol: num(p.allTimeFees?.total?.sol),
    pnl_sol: num(p.pnlSol),
    pool_age_h: feat.pool_age_h,
    mcap_usd: feat.mcap_usd,
    ret_6h: feat.ret_6h,
    range_2h: feat.range_2h,
    range_6h: feat.range_6h,
    drawdown_3d: feat.drawdown_3d,
    fee_usd: feeUsd,
    pool_fees_usd: window ? window.fees : null,
    fee_share_of_pool: share,
    fee_window: volWidth === HOUR ? "1h" : volWidth === 24 * HOUR ? "24h" : null,
  };
  const record = {
    wallet_id: walletId,
    wallet_prefix: walletPrefix,
    pool: meta.address,
    pool_name: meta.name,
    mint: meta.mint,
    symbol: meta.symbol,
    bin_step: binStep,
    opened: iso(opened),
    closed: iso(closed),
    hold_h: round(row.hold_h, 2),
    side,
    range_vs_open: rangeVsOpen(minPrice, maxPrice, feat.price),
    width: minPrice > 0 && maxPrice > 0 ? round(maxPrice / minPrice - 1, 4) : null,
    bins: p.upperBinId - p.lowerBinId + 1,
    shape: null,
    deposit_sol: round(deposit, 6),
    deposit_token_sol: round(depX, 6),
    deposit_quote_sol: round(depY, 6),
    fees_claimed_sol: round(row.fees_sol, 6),
    fees_claimed_usd: feeUsd != null ? round(feeUsd, 4) : null,
    pnl_sol: round(row.pnl_sol, 6),
    at_open: {
      pool_age_h: round(feat.pool_age_h, 2),
      mcap_usd: feat.mcap_usd != null ? round(feat.mcap_usd, 0) : null,
      mcap_method: feat.mcap_method,
      fee_tvl: null,
      vol_tvl: null,
      vol_6h: feat.vol_6h != null ? round(feat.vol_6h, 2) : null,
      ret_6h: round(feat.ret_6h, 4),
      range_2h: round(feat.range_2h, 4),
      range_6h: round(feat.range_6h, 4),
      drawdown_3d: round(feat.drawdown_3d, 4),
    },
    pool_fees_usd: window ? round(window.fees, 2) : null,
    pool_volume_usd: window ? round(window.volume, 2) : null,
    fee_share_of_pool: share != null ? round(share, 6) : null,
    fee_window: volWidth === HOUR ? "1h" : volWidth === 24 * HOUR ? "24h" : null,
  };
  return { row, record };
}

async function metaFor(p: PortfolioPool, index: Map<string, SlimPool>): Promise<SlimPool | null> {
  const hit = index.get(p.poolAddress);
  if (hit) return hit;
  const raw = await fetchPool(p.poolAddress).catch(() => null);
  if (!raw) return null;
  const s = slimFrom(raw);
  if (!s || (s.mint && isStable(s.symbol, s.mint))) return null;
  if (raw.token_y?.address && raw.token_y.address !== WSOL) return null;
  return s;
}

function usable(p: PositionPnl): boolean {
  const opened = toSec(p.createdAt);
  const closed = toSec(p.closedAt);
  if (!opened || !closed || closed <= opened || !p.isClosed) return false;
  const deposit = num(p.allTimeDeposits?.total?.sol) || legSol(p.allTimeDeposits, "tokenX") + legSol(p.allTimeDeposits, "tokenY");
  return deposit >= MIN_DEPOSIT_SOL;
}

interface Job {
  id: string;
  pref: string;
  meta: SlimPool;
  binStep: number | null;
  positions: PositionPnl[];
}

export async function lpBackfill() {
  const wallets = (topLps as { wallets: string[] }).wallets;
  console.log(`lpbackfill: ${wallets.length} public top-LP wallets, portfolio 365d, no chain scan`);
  const { index, summary } = await discoverSolPools();
  console.log(`discovery ${summary.memecoin_pools_created_past_year} memecoin SOL pools created in the past year, API oldest ${summary.api_oldest_real_on_last_page}`);
  const queues: { id: string; pref: string; pools: PortfolioPool[] }[] = [];
  for (let i = 0; i < wallets.length; i++) {
    const held: PortfolioPool[] = [];
    for (let page = 1; page <= PORTFOLIO_PAGES; page++) {
      const j = await portfolio(wallets[i], { daysBack: 365, page, pageSize: 100 });
      held.push(...(j.pools ?? []));
      if (!j.hasNext) break;
    }
    const chosen = pickPools(held);
    console.log(`w${i} ${prefix(wallets[i])}… portfolio pools ${held.length}, selected ${chosen.length}`);
    queues.push({ id: `w${i}`, pref: prefix(wallets[i]), pools: chosen });
  }
  const jobs: Job[] = [];
  let collected = 0;
  let truncatedPools = 0;
  let round = 0;
  while (collected < MAX_POSITIONS) {
    round++;
    let moved = false;
    for (const q of queues) {
      const pp = q.pools.shift();
      if (!pp) continue;
      moved = true;
      const meta = await metaFor(pp, index);
      if (!meta) continue;
      const j = await positionsPnl(pp.poolAddress, wallets[Number(q.id.slice(1))], { status: "closed", page: 1, pageSize: PAGE_SIZE }).catch(() => null);
      if (!j) continue;
      if (j.hasNext) truncatedPools++;
      const keep = (j.positions ?? []).filter(usable).slice(0, MAX_POSITIONS - collected);
      if (keep.length) {
        jobs.push({ id: q.id, pref: q.pref, meta, binStep: num(pp.binStep) || meta.binStep, positions: keep });
        collected += keep.length;
      }
      if (collected >= MAX_POSITIONS) break;
    }
    if (!moved) break;
    if (round % 5 === 0) console.log(`fetch round ${round}, positions ${collected}`);
  }
  console.log(`closed positions kept ${collected} across ${jobs.length} wallet-pools`);
  const budget = { left: FEATURE_CALLS };
  const solN = (job: Job) => job.positions.filter((p) => classifySide(legSol(p.allTimeDeposits, "tokenX"), legSol(p.allTimeDeposits, "tokenY")) === "sol_below").length;
  jobs.sort((a, b) => solN(b) - solN(a) || a.meta.address.localeCompare(b.meta.address));
  const built: Built[] = [];
  for (const job of jobs) {
    const spans = job.positions
      .map((p) => [toSec(p.createdAt), toSec(p.closedAt)] as const)
      .filter((x): x is [number, number] => x[0] != null && x[1] != null && x[1] > x[0]);
    const opens = spans.map((s) => s[0]);
    let bars: Candle[] = [];
    let vol: VolumeBar[] = [];
    let volWidth: number | null = null;
    if (opens.length && budget.left > 0) {
      const look = mergeRanges(opens.map((t) => [t - 72 * HOUR, t]));
      for (const [a, b] of topChunks(look, 48 * HOUR, (c) => opens.filter((t) => t - 72 * HOUR < c[1] && t > c[0]).length, 8)) {
        const part = await spend(budget, () => ohlcv(job.meta.address, "1h", a, b));
        if (part) bars.push(...part);
      }
      const holds = mergeRanges(spans.map(([a, b]) => [a, b]));
      volWidth = chunks(holds, 48 * HOUR).length <= 8 ? HOUR : 24 * HOUR;
      const spanChunk = volWidth === HOUR ? 48 * HOUR : 60 * 86400;
      for (const [a, b] of topChunks(holds, spanChunk, (c) => spans.filter(([o, cl]) => o < c[1] && cl > c[0]).length, 8)) {
        const tf = volWidth === HOUR ? "1h" as const : "24h" as const;
        const part = await spend(budget, () => volumeHistory(job.meta.address, tf, a, b));
        if (part) vol.push(...part);
      }
    }
    for (const p of job.positions) {
      const one = buildPosition(job.id, job.pref, job.meta, job.binStep, p, bars, volWidth ? vol : null, volWidth);
      if (one) built.push(one);
    }
    if (built.length % 200 < job.positions.length) console.log(`features left ${budget.left}, rows ${built.length}`);
  }
  const rows = built.map((b) => b.row);
  const report = buildReport(rows);
  const withFeatures = rows.filter((r) => r.ret_6h != null).length;
  const payload = {
    generated_at: new Date().toISOString(),
    source: "https://dlmm.datapi.meteora.ag",
    read_only: true,
    discovery: summary,
    sample_limits: {
      wallets: "src/dexter/lp/top_lps.json",
      portfolio_days: 365,
      pools_per_wallet: MAX_POOLS,
      per_month: PER_MONTH,
      closed_positions_per_pool: PAGE_SIZE,
      max_positions: MAX_POSITIONS,
      min_deposit_sol: MIN_DEPOSIT_SOL,
      truncated_pools: truncatedPools,
      feature_calls_left: budget.left,
      positions_with_6h_return: withFeatures,
    },
    http: { ...meteoraStats },
    notes: [
      "Side sol_below means the token deposit was under 2% of the SOL-valued deposit. Those bins are under the active price. The position's max price can still sit above the open if the empty token bins extend up. shape is null: historical events are not per-bin.",
      "at_open uses only candles that were complete before the open, plus the open of the hour that contains the open. fee_tvl and vol_tvl are null.",
      "mcap_usd is market cap now times price-at-open over price-now, a constant-supply estimate.",
      "One page of newest closed positions per selected pool. Pools are stratified by the month of last close so the year is covered. This is not every position those wallets closed.",
      "Labels at 6h/24h/3d are the realized result of positions whose hold fell in that bucket, not a mark-to-market of every entry at that horizon.",
      "Pool-weighted and wallet-weighted means give each pool or wallet one vote after an equal-position mean inside it. They are not deposit-weighted.",
    ],
    report,
    positions: built.map((b) => b.record),
  };
  const dir = path.join(process.cwd(), "data", "quant");
  mkdirSync(dir, { recursive: true });
  const outFile = path.join(dir, "lp-real.json");
  writeFileSync(outFile, JSON.stringify(payload));
  const sample = pickSample(built.map((b) => b.record));
  const sampleFile = path.join(process.cwd(), "docs", "lp-real.sample.json");
  mkdirSync(path.dirname(sampleFile), { recursive: true });
  writeFileSync(sampleFile, JSON.stringify({ note: "Redacted sample of data/quant/lp-real.json. Wallet addresses are prefixes. shape is null because the API does not report per-bin liquidity. One row per hold bucket, then a second row from a different pool.", positions: sample }, null, 1));
  console.log(formatReport(report, { discovery: summary }));
  console.log(`saved ${outFile} (${built.length} positions) and ${sampleFile}`);
  console.log(`http network ${meteoraStats.network} cache ${meteoraStats.cache}`);
  return payload;
}

export function pickSample(records: Record<string, unknown>[]): Record<string, unknown>[] {
  const sol = records.filter((r) => r.side === "sol_below" && (r.at_open as { ret_6h?: number | null })?.ret_6h != null);
  const want = ["<1h", "1-6h", "6-24h", "1-3d", ">3d"];
  const out: Record<string, unknown>[] = [];
  const used = new Set<string>();
  for (const pass of [1, 2]) {
    for (const name of want) {
      if (pass === 2 && out.length >= 8) break;
      const hit = sol.find((r) => holdBucket(num(r.hold_h)) === name && !out.includes(r) && !used.has(String(r.pool)));
      if (!hit) continue;
      out.push(hit);
      used.add(String(hit.pool));
    }
  }
  return out.slice(0, 8);
}

// Allow `tsx src/dexter/quant/lpbackfill.ts` as well as the quant command.
if (path.basename(process.argv[1] ?? "") === "lpbackfill.ts") {
  lpBackfill().catch((e) => {
    console.error(e instanceof Error ? e.message : "lpbackfill failed");
    process.exit(1);
  });
}
