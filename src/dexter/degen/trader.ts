import Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bigMoneyFlow } from "../feeds/gecko";
import { hotSearches, kline, signals, tokenInfo, trending, type Trending } from "../feeds/gmgn";
import { jevAsk } from "../lp/dossier";
import { send as tgSend } from "../lp/notify";
import { tokenTraps, transferFeeSchedule } from "../lp/strategy";
import { LIVE, liveBuy, liveSell, solBalance, sweepAccounts, tokenRaw } from "./live";
import { emaSeries, rsi14, swingLows } from "../../karma/quant/indicators";
import { readChart } from "./chart";
import type { Candle as KCandle } from "../../karma/sources/ta";

/**
 * DEXTER · DEGEN (Pedro, 29 Sep: "no liquidity pools ... Dexter is a degen trader, he can see the coin's buzz on
 * pump.fun and X, decides to ape and take profit (or take initials and trail up), in and out, quick, profit driven
 * ... continuously scanning GMGN trending and pump.fun movers ... inherits Karma's chart analysis ... Claude works
 * every 10 trades to improve it ... paper with 3.5 SOL, report every trade").
 *
 *   scan     every params.scan_every_s: GMGN trending 1m + 5m (95 fields/token), signals, hot searches
 *   filter   hard safety (mint + freeze renounced, no honeypot, no wash trading) and params.filters (liquidity,
 *            mcap, holders, age, top-10, bundlers, rug ratio, bots, momentum band)
 *   rank     momentum + buzz: smart money, KOLs, GMGN hot level, visitors, signals, hot-search rank, pump.fun replies
 *   read     top candidates: Karma's indicators on 1m candles (RSI, EMA 9/21, MACD cross, VWAP distance, volume
 *            z-score, higher lows, drawdown from high), Token-2022 / mint / freeze traps (fail closed)
 *   decide   Jev: P(this trade reaches +TP1 before -SL within the time stop); ape when it beats break-even (sl / (tp1 + sl)) by params.jev_margin
 *   fill     PAPER: Jupiter quotes for the exact size both ways (price impact + pool fees included), plus a swap fee
 *   exits    every MARK_S on a fresh sell quote: SL; TP1 sells params.exits.tp1_sell (the initials), the rest trails
 *            params.exits.trail below its peak with the stop at breakeven; time stop; max hold; no route = rugged
 *   report   every open and close to Telegram; the tally to Pedro
 *   improve  every 10 closed trades Claude reviews them and tunes params within BOUNDS (logged, versioned, sent)
 *   DIP      (Pedro, 29 Sep: "Dexter should also remember and be smart, look at STONK ... coins worth checking in on
 *            price levels and see if buying dips"). A watchlist MEMORY (watchlist.json) of established coins: pinned
 *            (STONK) or auto-added from trending when mcap >= dip.min_mcap, liquidity >= dip.min_liq, age >= 3 days.
 *            Every DIP_EVERY_S a few of them get their levels from 1h candles (swing-low supports, EMA 20/50,
 *            multi-day high, RSI); a dip = trend intact + price at support or the EMA 50 + RSI cooled + a 5m bounce
 *            starting; Jev decides; own exits (tighter stop, smaller TP, longer holds). Telegram tag DIP.
 * State: data/degen/{state.json, log.jsonl, params.json, reviews/}. Go-live is never automatic.
 */
const DIR = process.env.DEGEN_DIR ?? path.join(process.cwd(), "data", "degen");
// Signals are shared: the LP scanner and the copy watcher write to data/degen whichever book (paper or live) trades.
const SIG_DIR = path.join(process.cwd(), "data", "degen");
const STATE = path.join(DIR, "state.json");
const LOG = path.join(DIR, "log.jsonl");
const PARAMS = path.join(DIR, "params.json");
const WSOL = "So11111111111111111111111111111111111111112";
const JUP = "https://lite-api.jup.ag/swap/v1";
// Live: what the wallet held at handover, the same number degen/report.ts counts the wallet against.
const START_SOL = Number(process.env.DEGEN_FUNDED_SOL ?? process.env.DEGEN_START_SOL ?? 3.5);
const MODE = LIVE ? "LIVE" : "paper";
// Telegram (Pedro, 30 Sep): per-trade messages go to the log only. The bags table (2h + on ask) and the daily report
// come from degen/report.ts via lp/notify.ts; only urgent things (drawdown pause, a failed live sell) are sent from here.
const send = async (text: string) => log({ ev: "msg", text: text.slice(0, 600) });
const urgent = (text: string) => tgSend(text);
// Live drawdown guard (Pedro, 30 Sep: 0.25 SOL a trade, 10 open): new buys stop when equity falls this far below the
// start; open positions keep their exits. Pedro resumes by deleting data/degen/live/PAUSE after a look.
const MAX_DRAWDOWN_SOL = Number(process.env.DEGEN_MAX_DRAWDOWN_SOL ?? 1.5);
// Never bought with: sells, account rent and sweeps need SOL even when every slot is full. The old book's lag
// (0.2 SOL under the wallet) was this buffer by accident.
const SOL_RESERVE = LIVE ? 0.05 : 0;
// Positions are priced every MARK_S from one batched Jupiter price call (all open coins + SOL); a full sell quote is
// pulled only near a stop/TP1/trail/floor line (at most every NEAR_QUOTE_S) or every QUOTE_EVERY_S. Pedro, 30 Sep:
// 10s marks with a quote per coin were slow (~20s per round with 10 open) and ran into Jupiter's rate limit.
const MARK_S = 3;
const QUOTE_EVERY_S = 60;
const NEAR_QUOTE_S = 5;
const NEAR = 0.03; // "near a line": within 3 points of it
// Pedro, 30 Sep (hardcoded, not a param: Claude's review never touches it): apes trail 30% (params.exits.trail) until
// the runner has been 2x its entry, then 20%. Replay of 30 buys: coins past 2x round-trip hard (one went +2.4x → -36%
// on the 30% trail, +54% on 20%); under 2x the 30% room still pays.
const TIGHT_TRAIL_FROM = 2;
const TIGHT_TRAIL = 0.2;
const trailWidth = (q: Pos, base: number, peakMultiple: number) => (q.mode !== "dip" && peakMultiple >= TIGHT_TRAIL_FROM ? Math.min(base, TIGHT_TRAIL) : base);
const TRAIL_CONFIRM = 2; // price reads in a row under the trail line before selling (one wick is not a turn)
// Pedro, 1 Oct (hardcoded from the backtest of 52 bought setups on 1m candles): apes stop at -35% (not the -15..-25%
// pullback low: 14 of 25 bought coins that touched -15% came back to +25% before -35%) and take profit on a ladder,
// 25% of the original position at 1.5x, 2x and 3x, the rest on the trail. +2.07 SOL vs +0.19 for "sell 40% at +25%"
// at -15%, ahead in both halves of the period. Dips keep their own exits (params.dip.exits).
const APE_STOP = 0.35;
const LADDER: [number, number][] = [[1.5, 0.25], [2, 0.25], [3, 0.25]];
/** Take-profit levels for this position: apes ladder (shifted up by a transfer fee's TP1 bump), dips one level. */
const levels = (q: Pos, p: Params): [number, number][] =>
  q.mode === "dip" ? [[1 + (q.tp1 ?? p.exits.tp1), p.exits.tp1_sell]] : LADDER.map(([m, f]) => [m + Math.max(0, (q.tp1 ?? 0.25) - 0.25), f]);
// Pedro, 1 Oct (neet, TROLL on -7% dip stops): "no stops lower than 15% in any type of plays". A floor, whatever
// params.json or a position's own stop says.
const MIN_STOP = 0.15;
const stopOf = (q: Pos, p: Params) => Math.max(MIN_STOP, q.mode === "dip" ? (q.stop ?? p.exits.sl) : APE_STOP);
const hitOf = (q: Pos) => q.ladderHit ?? (q.tp1Done ? 1 : 0); // ladder steps already sold (old runners: their TP1)
const SWAP_FEE_SOL = 0.002; // base + priority fee per swap (paper)
const COOLDOWN_H = 6;
const CHART_COOLDOWN_MIN = 10;
// Pedro, 29 Sep: after a close the coin may be bought again in 30 min (was 6h from the open). The chart rules decide
// whether it's a real pullback; a long ban only blocked the good re-entry (HOLDERS bounced after its stop).
const REENTRY_MIN = 30;
// Pedro, 1 Oct ("stop re-buying falling coins"): after a STOP the coin is bought again only once buyers have taken it
// back 10%+ above the price we were stopped out at, with buys at least matching sells. Of 10 live buybacks after a
// stop, the 4 winners came back in +10..+25% over the stop exit, the 5 losers -2..+8% (still lying where it broke);
// time since the stop did not separate them (BAGSPAY waited 7h and lost). A trail/TP exit clears the mark.
const RECLAIM = 0.1;
const RECLAIM_MIN_BUY_SELL = 1;
const STOP_MEMORY_H = 48;
const MAX_FEE_BPS = 300;
const FEE_TP1_PER_PCT = 0.05; // +5 points of first take-profit per 1% transfer fee
const FEE_CHECK_S = 3600;
const REVIEW_EVERY = 10;
const PROFIT_GOAL = 10; // Pedro: "if we hit 10 profits we can move out" (a review, never an automatic go-live)
const MODEL = process.env.DEGEN_REVIEW_MODEL ?? "claude-opus-5";
const WATCH = path.join(DIR, "watchlist.json");
const DIP_EVERY_S = 300;
const DIP_PER_ROUND = 4;
const PINNED: Record<string, string> = { "6GmAFSYs4gk3FDao5FzzySQpPZaWsa4rUJHacpMpUNgx": "STONK" }; // Pedro's pins

export const DEFAULTS = {
  version: 1,
  size_sol: 0.25,
  max_open: 10,
  scan_every_s: 45,
  // Pedro, 29 Sep: "since it's paper, loosen the filters and see how it goes, then slowly make it more stringent".
  // Loose start; Claude's reviews tighten from evidence. Safety (renounce, honeypot, traps, vamped/rapid) stays hard.
  candidates_per_scan: 3,
  jev_margin: 0,
  // Pedro, 30 Sep: pullback apes use a fixed bar. Checked 14 rejected pullbacks: 8 of 14 hit neither +TP1 nor -SL in
  // 30 min (the time stop exits them near flat), so break-even is P(TP1) vs P(stop), not sl/(tp1+sl). Jev ranked well:
  // every stop-first coin scored <= 0.24, none >= 0.25 stopped. Paper test at 0.25 for ~20 trades.
  ape_bar: 0.25,
  filters: { min_liq: 20000, min_mcap: 300_000, max_mcap: 50_000_000, min_holders: 80, min_age_min: 60, max_top10: 0.5, max_bundler: 0.7, max_rug_ratio: 0.2, max_bot_rate: 0.9, min_change_5m: -0.1, max_change_5m: 3, min_buy_sell: 0.9, min_money_buy_sell: 1 },
  // Pedro, 29 Sep (HOLDERS aped at its ATH, RSI 76, +56% in 15m): "we buy RSI 30-50 max and closer to the mid part of the
  // band" (then: "RSI 55 or less is fine if the coin is vetted and the mid-band is good"). Buy the pullback, never the top: RSI 30-55, Bollinger %B mid-band, 10%+ off the recent high and ATH.
  chart: { min_rsi: 30, max_rsi: 55, min_pctb: 0.3, max_pctb: 0.6, min_drawdown: 0.1, max_ath_share: 0.9, min_vol_z: -1 },
  exits: { sl: 0.15, tp1: 0.25, tp1_sell: 0.5, trail: 0.3 },
  dip: {
    min_mcap: 10_000_000, min_liq: 300_000, near_support: 0.04, near_ema50: 0.03, max_rsi_1h: 45, min_bounce_15m: 0.005,
    exits: { sl: 0.15, tp1: 0.1, tp1_sell: 0.5, trail: 0.06 },
  },
};
type Params = typeof DEFAULTS;
/** What Claude may change, and within what range. Anything else it proposes is ignored. */
// Pedro's (30 Sep): the runner trail (30%) is his, not Claude's; min mcap $300k and min age 1h are floors Claude can only raise.
const BOUNDS: Record<string, [number, number]> = {
  size_sol: [0.1, 0.35], max_open: [2, 10], ape_bar: [0.35, 0.5], jev_margin: [-0.05, 0.2], candidates_per_scan: [1, 3],
  "filters.min_liq": [5000, 100000], "filters.min_mcap": [300_000, 5_000_000], "filters.max_mcap": [500000, 50_000_000], "filters.min_holders": [50, 2000], "filters.min_age_min": [60, 1440],
  "filters.max_top10": [0.15, 0.5], "filters.max_bundler": [0.1, 0.8], "filters.max_rug_ratio": [0.05, 0.3], "filters.max_bot_rate": [0.3, 0.95], "filters.min_change_5m": [-0.2, 0.3], "filters.max_change_5m": [0.2, 5], "filters.min_buy_sell": [0.8, 2], "filters.min_money_buy_sell": [0.8, 1.5],
  "chart.min_rsi": [20, 40], "chart.max_rsi": [40, 55], "chart.min_pctb": [0, 0.4], "chart.max_pctb": [0.5, 0.8], "chart.min_drawdown": [0.05, 0.3], "chart.max_ath_share": [0.6, 0.95], "chart.min_vol_z": [-1, 3],
  "dip.near_support": [0.01, 0.1], "dip.near_ema50": [0.01, 0.08], "dip.max_rsi_1h": [30, 60], "dip.min_bounce_15m": [0, 0.03],
  "exits.sl": [0.08, 0.4], "exits.tp1": [0.15, 2], "exits.tp1_sell": [0.25, 0.8], 
};

type Pos = {
  id: string; mint: string; symbol: string; opened: number; size: number; cost: number; raw: string; rawLeft: string; realized: number; tp1Done: boolean; peakLeft: number;
  lastValue: number; lastRet: number; noRoute: number; stop?: number; tp1?: number; feeBps?: number; feeCheckedAt?: number; why: Record<string, unknown>; closed?: number; exitReason?: string; pnl?: number; ret?: number; version: number;
  mode?: "ape" | "dip";
  // chain bookkeeping (1 Oct): account rent credited back after the sweep, and the pre-restatement booked P&L
  rentBack?: number; pnlBooked?: number;
  // fast marking (Pedro, 30 Sep): price in SOL at the last full quote, the runner's peak price, when it was quoted,
  // and consecutive price reads under the trail line
  quotedValue?: number; lastPx?: number; peakPx?: number; quotedAt?: number; trailHits?: number; entryPx?: number; ladderHit?: number;
};
type Watch = { symbol: string; added: number; source: "pin" | "auto" | "traded"; lastRead?: number; read?: Record<string, unknown> };
type State = { cash: number; open: Pos[]; closed: Pos[]; cooldown: Record<string, number>; started: number; reviewedAt: number; goalSent?: boolean; lastDip?: number; lastDigest?: number; lastSweep?: number;
  /** coins whose last exit was a stop: when, and the market price (SOL) we were stopped out at */
  stopped?: Record<string, { at: number; px: number; symbol: string }> };
const loadWatch = (): Record<string, Watch> => {
  const w: Record<string, Watch> = existsSync(WATCH) ? JSON.parse(readFileSync(WATCH, "utf8")) : {};
  for (const [m, sym] of Object.entries(PINNED)) w[m] ??= { symbol: sym, added: now(), source: "pin" };
  return w;
};

const now = () => Math.floor(Date.now() / 1000);
const log = (e: Record<string, unknown>) => appendFileSync(LOG, JSON.stringify({ t: now(), ...e }) + "\n");
export const loadParams = (): Params => {
  if (!existsSync(PARAMS)) return structuredClone(DEFAULTS);
  const f = JSON.parse(readFileSync(PARAMS, "utf8")) as Partial<Params>;
  return { ...DEFAULTS, ...f, filters: { ...DEFAULTS.filters, ...f.filters }, chart: { ...DEFAULTS.chart, ...f.chart }, exits: { ...DEFAULTS.exits, ...f.exits }, dip: { ...DEFAULTS.dip, ...f.dip, exits: { ...DEFAULTS.dip.exits, ...f.dip?.exits } } };
};
const loadState = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { cash: START_SOL, open: [], closed: [], cooldown: {}, started: now(), reviewedAt: 0 });
const save = (s: State) => writeFileSync(STATE, JSON.stringify(s, null, 1));
const num = (x: unknown) => (typeof x === "number" ? x : Number(x ?? NaN));
/**
 * The ape bar is BREAK-EVEN plus a margin, not a fixed 0.5 (29 Sep: Jev answered 0.14-0.21 to "+50% before -20%
 * within 40 min", a question whose honest answer for a memecoin is usually 10-30%). With payoff +tp / -sl, a hit
 * rate p breaks even at p = sl / (tp + sl); Jev must beat that by params.jev_margin.
 */
const apeBar = (ex: { sl: number; tp1: number }, margin: number) => ex.sl / (ex.tp1 + ex.sl) + margin;
const pct = (x: number) => `${x >= 0 ? "+" : ""}${(100 * x).toFixed(1)}%`;

// ---------- fills (Jupiter quotes: what that exact size gets right now) ----------
// last quote failure: "no_route" only when Jupiter answers and says it can't route; 429s, timeouts and 5xx are "transient"
let lastQuoteFail: "no_route" | "transient" = "transient";
async function quote(inputMint: string, outputMint: string, amount: string): Promise<{ out: bigint; impact: number } | null> {
  lastQuoteFail = "transient";
  const r = await fetch(`${JUP}/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=500`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  if (!r) return null;
  const body = await r.text().catch(() => "");
  if (!r.ok) {
    if (r.status === 400 && /ROUTE|NOT_TRADABLE|TOKEN_NOT/i.test(body)) lastQuoteFail = "no_route";
    return null;
  }
  let q: { outAmount?: string; priceImpactPct?: string } | null = null;
  try { q = JSON.parse(body); } catch { return null; }
  return q?.outAmount ? { out: BigInt(q.outAmount), impact: Number(q.priceImpactPct ?? 0) } : null;
}
const sellValue = async (mint: string, raw: bigint) => (raw > 0n ? await quote(mint, WSOL, raw.toString()) : { out: 0n, impact: 0 });

// ---------- scan ----------
function hotRank(h: unknown): Map<string, number> {
  const m = new Map<string, number>();
  const groups = Array.isArray(h) ? (h as { tokens?: { address: string }[] }[]) : [];
  for (const g of groups) (g.tokens ?? []).forEach((t, i) => m.set(t.address, Math.min(m.get(t.address) ?? 999, i + 1)));
  return m;
}
function signalCount(sig: unknown): Map<string, number> {
  const m = new Map<string, number>();
  for (const s of Array.isArray(sig) ? (sig as { token_address: string; signal_times?: number }[]) : []) m.set(s.token_address, (m.get(s.token_address) ?? 0) + (s.signal_times ?? 1));
  return m;
}
async function pumpBuzz(mint: string) {
  if (!mint.endsWith("pump")) return null;
  const r = await fetch(`https://frontend-api-v3.pump.fun/coins/${mint}`, { headers: { accept: "application/json", origin: "https://pump.fun" }, signal: AbortSignal.timeout(8_000) }).catch(() => null);
  if (!r?.ok) return null;
  const c = (await r.json().catch(() => null)) as { reply_count?: number; is_currently_live?: boolean; king_of_the_hill_timestamp?: number | null; complete?: boolean } | null;
  return c ? { replies: c.reply_count ?? 0, live: !!c.is_currently_live, koth: !!c.king_of_the_hill_timestamp, graduated: !!c.complete } : null;
}


function filterReason(t: Trending, p: Params): string | null {
  const f = p.filters;
  const age = (now() - num(t.open_timestamp || t.creation_timestamp)) / 60;
  const ch5 = num(t.price_change_percent5m) / 100;
  const bs = num(t.buys) / Math.max(1, num(t.sells));
  if (num(t.renounced_mint) !== 1 || num(t.renounced_freeze_account) !== 1) return "not_renounced";
  if (num(t.is_honeypot) === 1 || t.is_wash_trading === true) return "honeypot_or_wash";
  if (num(t.liquidity) < f.min_liq) return "low_liquidity";
  if (num(t.market_cap) < f.min_mcap || num(t.market_cap) > f.max_mcap) return "mcap_band";
  if (num(t.holder_count) < f.min_holders) return "few_holders";
  if (!(age >= f.min_age_min)) return "too_new";
  if (num(t.top_10_holder_rate) > f.max_top10) return "top10_heavy";
  if (num(t.bundler_rate) > f.max_bundler) return "bundled";
  if (num(t.rug_ratio) > f.max_rug_ratio) return "rug_ratio";
  if (num(t.bot_degen_rate) > f.max_bot_rate) return "bots";
  if (!(ch5 >= f.min_change_5m && ch5 <= f.max_change_5m)) return "momentum_band";
  if (bs < f.min_buy_sell) return "sellers_win";
  return null;
}
/** Worthy LPs opened in the last 2h (the LP scanner, lp/live/runner.ts LP_SCAN_ONLY): mint → count. */
function lpSignals(): Map<string, number> {
  const f = path.join(SIG_DIR, "lp_signals.jsonl");
  const m = new Map<string, number>();
  if (!existsSync(f)) return m;
  for (const l of readFileSync(f, "utf8").trim().split("\n").slice(-300)) {
    const e = JSON.parse(l) as { t: number; mint: string };
    if (e.t >= now() - 7200) m.set(e.mint, (m.get(e.mint) ?? 0) + 1);
  }
  return m;
}
/**
 * Copy signals (Pedro, 30 Sep: "copy seems to have nice signals, use it for dexter as coins to check and more data to
 * Jev"): fresh positions opened by the listed LP wallets (lp/copy.ts writes copy_signals.jsonl), last 2h, per mint,
 * with each wallet's record from the paper copier (how copying it went: n, win rate, mean return).
 */
type CopySig = { symbol: string; wallets: string[]; last: number };
function copySignals(): Map<string, CopySig> {
  const f = path.join(SIG_DIR, "copy_signals.jsonl");
  const m = new Map<string, CopySig>();
  if (!existsSync(f)) return m;
  for (const l of readFileSync(f, "utf8").trim().split("\n").slice(-500)) {
    if (!l) continue;
    const e = JSON.parse(l) as { t: number; mint: string; symbol: string; wallet: string };
    if (e.t < now() - 7200) continue;
    const c = m.get(e.mint) ?? { symbol: e.symbol, wallets: [], last: 0 };
    if (!c.wallets.includes(e.wallet)) c.wallets.push(e.wallet);
    c.last = Math.max(c.last, e.t);
    m.set(e.mint, c);
  }
  return m;
}
function copyRecords(): Map<string, { copies: number; win_rate: number; mean_ret: number }> {
  const f = path.join(process.cwd(), "data", "lp", "copy_state.json");
  const out = new Map<string, { copies: number; win_rate: number; mean_ret: number }>();
  if (!existsSync(f)) return out;
  const by = new Map<string, number[]>();
  for (const q of (JSON.parse(readFileSync(f, "utf8")) as { closed: { wallet: string; pnl?: number; size: number }[] }).closed ?? [])
    (by.get(q.wallet) ?? by.set(q.wallet, []).get(q.wallet)!).push((q.pnl ?? 0) / q.size);
  for (const [w, r] of by) out.set(w, { copies: r.length, win_rate: +(r.filter((x) => x > 0).length / r.length).toFixed(2), mean_ret: +(r.reduce((a, b) => a + b, 0) / r.length).toFixed(3) });
  return out;
}
/** A copy-signal coin that isn't on the trending lists, shaped like a trending row from GMGN token info. */
export async function asTrending(mint: string, symbol: string): Promise<Trending | null> {
  const i = await tokenInfo(mint).catch(() => null);
  if (!i) return null;
  const pr = (i.price ?? {}) as Record<string, string | number>;
  const st = i.stat ?? {};
  const price = num(pr.price);
  const supply = num(i.circulating_supply) || num(i.total_supply);
  return {
    address: mint, symbol, price, market_cap: price * supply, liquidity: num((i as Record<string, unknown>).liquidity), holder_count: num(i.holder_count),
    open_timestamp: num((i as Record<string, unknown>).open_timestamp) || num(i.creation_timestamp), launchpad_platform: i.launchpad_platform ?? null,
    top_10_holder_rate: num(st.top_10_holder_rate), bundler_rate: num(st.top_bundler_trader_percentage), bot_degen_rate: num(st.bot_degen_rate),
    price_change_percent5m: num(pr.price_5m) > 0 ? (price / num(pr.price_5m) - 1) * 100 : 0, buys: num(pr.buys_1h), sells: num(pr.sells_1h),
    history_highest_market_cap: num(i.ath_price) * supply, hot_level: num(pr.hot_level), visiting_count: num((i as Record<string, unknown>).visiting_count),
    // Mint/freeze authority and Token-2022 traps are checked on-chain by tokenTraps before any buy; GMGN's rug ratio
    // isn't in token info, so a copy-signal coin is judged on the rest.
    renounced_mint: 1, renounced_freeze_account: 1, rug_ratio: null, source: "copy_signal",
  } as unknown as Trending;
}
const buzzScore = (t: Trending, hot: Map<string, number>, sig: Map<string, number>, lp: Map<string, number> = new Map(), cp: Map<string, CopySig> = new Map()) =>
  Math.min(4, 2 * (lp.get(t.address) ?? 0)) + Math.min(4, 2 * (cp.get(t.address)?.wallets.length ?? 0)) +
  Math.log1p(num(t.smart_degen_count) || 0) * 2 + Math.log1p(num(t.renowned_count) || 0) * 2 + (num(t.hot_level) || 0) + Math.log1p(num(t.visiting_count) || 0) * 0.5 +
  Math.min(3, sig.get(t.address) ?? 0) + (hot.has(t.address) ? 3 - Math.min(2, hot.get(t.address)! / 10) : 0) + (t.twitter_username ? 0.5 : 0);

// ---------- chart ----------
// Pedro, 30 Sep (SI 15m chart): the setup is read on 15m candles, like a human trader: buy near the Bollinger midline
// ($301k for SI, not $433k where the 1m read bought it), RSI 30-55. Bollinger(20) needs 20 candles = 5h of 15m; coins
// younger than that use 5m (100 min), younger still have no band and are skipped. The 1m read stays as context for Jev.
const toK = (ks: Awaited<ReturnType<typeof kline>>) => ks.map((k) => ({ t: Math.floor(k.time > 1e12 ? k.time / 1000 : k.time), o: +k.open, h: +k.high, l: +k.low, c: +k.close, v: +k.volume })).filter((k) => k.c > 0).sort((a, b) => a.t - b.t) as KCandle[];
export async function chart(mint: string) {
  const to = now();
  const m1 = toK(await kline(mint, "1m", to - 100 * 60, to).catch(() => []));
  let tf: "15m" | "5m" = "15m";
  let cs = toK(await kline(mint, "15m", to - 100 * 900, to).catch(() => []));
  if (cs.length < 21) {
    tf = "5m";
    cs = toK(await kline(mint, "5m", to - 100 * 300, to).catch(() => []));
  }
  return readChart(cs, m1, tf);
}

// ---------- the loop ----------
async function scan(st: State, p: Params) {
  const room = p.max_open - st.open.length;
  if (room <= 0 || st.cash < p.size_sol + 2 * SWAP_FEE_SOL + SOL_RESERVE) return;
  const [t1, t5, sig, hot] = await Promise.all([trending("1m", 100).catch(() => []), trending("5m", 100).catch(() => []), signals().catch(() => []), hotSearches().catch(() => [])]);
  const hotR = hotRank(hot);
  const sigC = signalCount(sig);
  const lpS = lpSignals();
  const seen = new Map<string, Trending>();
  // 1m list first, so its fields win (Pedro, 30 Sep): GMGN's rug ratio differs by list for the same coin seconds apart
  // (e/acc 0.02 on 1m, 0.34 on 1h). A coin only on the 5m list falls back to that list's value.
  for (const t of [...t1, ...t5]) if (!seen.has(t.address)) seen.set(t.address, t);
  const held = new Set(st.open.map((q) => q.mint));
  // Copy-signal coins join the candidates even when they aren't trending (at most 4 GMGN lookups a scan).
  const cpS = copySignals();
  const cpRec = copyRecords();
  let looked = 0;
  for (const [mint, c] of [...cpS].sort((a, b) => b[1].last - a[1].last)) {
    if (seen.has(mint) || held.has(mint) || (st.cooldown[mint] ?? 0) > now() || looked >= 4) continue;
    looked++;
    const t = await asTrending(mint, c.symbol);
    if (t) seen.set(mint, t);
  }
  const pass: { t: Trending; score: number }[] = [];
  const rejects: Record<string, number> = {};
  const reclaim = await reclaimCheck(st, [...seen.keys()].filter((m) => !held.has(m) && (st.cooldown[m] ?? 0) <= now()));
  for (const t of seen.values()) {
    if (held.has(t.address) || (st.cooldown[t.address] ?? 0) > now()) continue;
    const r = filterReason(t, p) ?? reclaim(t.address, num(t.buys) / Math.max(num(t.sells), 1));
    if (r) {
      rejects[r] = (rejects[r] ?? 0) + 1;
      continue;
    }
    pass.push({ t, score: buzzScore(t, hotR, sigC, lpS, cpS) }); // no bonus for the 5m pump: that ranked the tops first
  }
  pass.sort((a, b) => b.score - a.score);
  log({ ev: "scan", tokens: seen.size, pass: pass.length, rejects });
  for (const { t, score } of pass.slice(0, Math.min(room, p.candidates_per_scan))) {
    const traps = await tokenTraps(t.address).catch(() => null);
    // Transfer-fee coins (Pedro, 30 Sep): a fee up to 3% is accepted if it is the ONLY trap, and the first take-profit
    // rises by 5 points per 1% of fee (1% -> +30%, 2% -> +35%, 3% -> +40%), which keeps break-even near 0.40. Hooks,
    // delegates, live authorities and fees above 3% still block.
    const fees = (traps ?? []).map((x) => /^transferFee_(\d+)bps$/.exec(x));
    const feeBps = traps && traps.length && fees.every(Boolean) ? Math.max(...fees.map((m) => Number(m![1]))) : 0;
    if (traps === null || (traps.length && !(feeBps > 0 && feeBps <= MAX_FEE_BPS))) {
      log({ ev: "skip", symbol: t.symbol, mint: t.address, reason: traps === null ? "token_unverified" : "token_traps", traps });
      st.cooldown[t.address] = now() + COOLDOWN_H * 3600;
      continue;
    }
    const [c, pb] = await Promise.all([chart(t.address).catch(() => null), pumpBuzz(t.address)]);
    if (!c) {
      log({ ev: "skip", symbol: t.symbol, mint: t.address, reason: "no_chart" });
      st.cooldown[t.address] = now() + CHART_COOLDOWN_MIN * 60; // thin trading (<30 traded minutes of 100): don't let it hog a slot
      continue;
    }
    const rsi = c.rsi14 ?? 50;
    const ath = num(t.history_highest_market_cap);
    const why =
      rsi > p.chart.max_rsi ? "overbought" : rsi < p.chart.min_rsi ? "oversold_falling" :
      c.bb_pctb > p.chart.max_pctb ? "upper_band" : c.bb_pctb < p.chart.min_pctb ? "lower_band" :
      (c.drawdown_from_high ?? 0) < p.chart.min_drawdown ? "at_recent_high" :
      ath > 0 && num(t.market_cap) > ath * p.chart.max_ath_share ? "near_ath" :
      (c.volume_z ?? 0) < p.chart.min_vol_z ? "volume_fading" : null;
    if (why) {
      log({ ev: "skip", symbol: t.symbol, mint: t.address, reason: why, chart: c });
      st.cooldown[t.address] = now() + CHART_COOLDOWN_MIN * 60; // re-read the chart later, don't let one pumper hog the slots
      continue;
    }
    // Pedro, 2 Oct: count money, not trades. Big wallets ($500+ trades, last 6h) must buy at least what they sell.
    // A Gecko gap (throttle, no pool) doesn't block: the read goes to Jev and the log as null.
    const money = await bigMoneyFlow(t.address);
    if (money && money.ratio < p.filters.min_money_buy_sell) {
      log({ ev: "skip", symbol: t.symbol, mint: t.address, reason: "big_money_selling", money });
      st.cooldown[t.address] = now() + 3600;
      continue;
    }
    const facts = {
      symbol: t.symbol, age_min: Math.round((now() - num(t.open_timestamp || t.creation_timestamp)) / 60), mcap_usd: Math.round(num(t.market_cap)), liquidity_usd: Math.round(num(t.liquidity)), launchpad: t.launchpad_platform, graduated_pool: t.exchange,
      change: { m1: num(t.price_change_percent1m) / 100, m5: num(t.price_change_percent5m) / 100, h1: num(t.price_change_percent1h) / 100 }, volume_usd: Math.round(num(t.volume)), buys: num(t.buys), sells: num(t.sells),
      holders: num(t.holder_count), top10: num(t.top_10_holder_rate), bundler_rate: num(t.bundler_rate), rug_ratio: num(t.rug_ratio), bot_rate: num(t.bot_degen_rate), snipers: num(t.sniper_count), dev_sold_out: t.creator_close,
      worthy_lps_opened_2h: lpS.get(t.address) ?? 0,
      copy_wallets_opened_2h: (cpS.get(t.address)?.wallets ?? []).map((w) => ({ wallet: w.slice(0, 6), our_copies_of_it: cpRec.get(w) ?? null })),
      found_via: t.source === "copy_signal" ? "copy wallets (not trending)" : "gmgn trending",
      smart_money_holders: num(t.smart_degen_count), kol_holders: num(t.renowned_count), gmgn_hot_level: num(t.hot_level), visitors: num(t.visiting_count), gmgn_signals: sigC.get(t.address) ?? 0, hot_search_rank: hotR.get(t.address) ?? null,
      has_twitter: !!t.twitter_username, twitter_reused_by_tokens: num(t.twitter_dup), ath_mcap: Math.round(num(t.history_highest_market_cap)), pump_fun: pb,
      big_money_flow: money ?? "no read",
    };
    // Pedro, 29 Sep: Jev's question must fit the PULLBACK setup the chart rules now select. The old reference told Jev
    // to want momentum and called "first red after a vertical run" a warning: exactly what the pullback rules pick.
    const tp1 = p.exits.tp1 + FEE_TP1_PER_PCT * (feeBps / 100);
    const j = await jevAsk("Dexter degen pullback", {
      question: "Dexter is a fast memecoin spot trader. It only buys hot coins on a PULLBACK: the coin ran, then cooled back to its Bollinger midline on the 15m chart (RSI 30-55, 10%+ below its recent high and its ATH). Is this pullback a pause before the next leg up, or the start of the dump? Should it buy NOW? The trade: sell half at +TP1, trail the rest; stop-loss below; no time limit: it holds on conviction until one of those fires.",
      exits: p.exits, token: facts, chart_1m: c, buzz_score: +score.toFixed(2),
      setup: { timeframe: c.tf, pullback_from_recent_high: c.drawdown_from_high, bollinger_pctb: +c.bb_pctb.toFixed(2), vs_midline: c.bb_mid_dist, rsi14: c.rsi14, pullback_low: c.pullback_low_dist, stop: -c.stop_pct, run_60m: c.ret_60m, move_15m: c.ret_15m, below_ath: num(t.history_highest_market_cap) > 0 ? +(1 - num(t.market_cap) / num(t.history_highest_market_cap)).toFixed(3) : null },
      reference: "A healthy pullback holds higher lows, stays above VWAP or reclaims it, sees selling volume fade, and keeps buyers at least matching sellers (judge that by big_money_flow, dollars from $500+ trades; buys/sells are trade counts, which small bot buys inflate), while buzz (signals, hot searches, smart money, fresh holders) is still there. The next leg often starts from the middle band. A dump looks different: lower lows on rising sell volume, buyers vanishing, the dev or top holders selling, bundled supply unwinding, buzz gone. Judge the pullback, not the run before it. Listed LP wallets opening positions here (copy_wallets_opened_2h) are a buy-side signal, stronger when our past copies of those wallets won.",
      transfer_fee: feeBps ? { pct: feeBps / 100, note: `charged on the buy and the sell, so the take-profit is raised to +${Math.round(tp1 * 100)}%` } : null,
    }, { ape: { type: "noul", instructions: `Will this pullback buy reach +${Math.round(tp1 * 100)}% before breaking below its pullback low (stop -${Math.round(c.stop_pct * 100)}%)?` } }).catch(() => null);
    const pJ = j?.answers.ape?.noul ?? null;
    const bar = p.ape_bar;
    log({ ev: "decide", symbol: t.symbol, mint: t.address, p: pJ, bar: +bar.toFixed(3), score, facts, chart: c });
    if (pJ === null || pJ < bar) {
      st.cooldown[t.address] = now() + 3600; // look again in an hour
      continue;
    }
    await open(st, p, t, { p: pJ, score, facts, chart: c, tp1, fee_bps: feeBps });
  }
}

// ---------- DIP: the watchlist memory and its levels ----------
async function dipScan(st: State, p: Params) {
  const w = loadWatch();
  // Memory grows from trending: established coins (big, liquid, >= 3 days old).
  const big = await trending("1h", 100, ["--min-marketcap", String(p.dip.min_mcap), "--min-liquidity", String(p.dip.min_liq)]).catch(() => []);
  for (const t of big) {
    const age = (now() - num(t.open_timestamp || t.creation_timestamp)) / 86400;
    if (age >= 3 && !w[t.address] && num(t.renounced_mint) === 1 && num(t.renounced_freeze_account) === 1) w[t.address] = { symbol: t.symbol, added: now(), source: "auto" };
  }
  const due = Object.entries(w).sort((a, b) => (a[1].lastRead ?? 0) - (b[1].lastRead ?? 0)).slice(0, DIP_PER_ROUND);
  for (const [mint, entry] of due) {
    entry.lastRead = now();
    if (st.open.some((q) => q.mint === mint) || (st.cooldown[mint] ?? 0) > now()) continue;
    const to = now();
    const toC = (ks: Awaited<ReturnType<typeof kline>>) => ks.map((k) => ({ t: Math.floor(k.time > 1e12 ? k.time / 1000 : k.time), o: +k.open, h: +k.high, l: +k.low, c: +k.close, v: +k.volume })).filter((k) => k.c > 0).sort((a, b) => a.t - b.t) as KCandle[];
    const h1 = toC(await kline(mint, "1h", to - 100 * 3600, to).catch(() => []));
    if (h1.length < 60) continue;
    const m5 = toC(await kline(mint, "5m", to - 100 * 300, to).catch(() => []));
    const closes = h1.map((k) => k.c);
    const price = m5.at(-1)?.c ?? closes.at(-1)!;
    const e20 = emaSeries(closes, 20).at(-1)!;
    const e50 = emaSeries(closes, 50).at(-1)!;
    const supports = swingLows(h1, 3).map((s) => s.low).filter((x) => x < price);
    const support = supports.length ? Math.max(...supports) : null;
    const hi = Math.max(...h1.map((k) => k.h));
    const lo = Math.min(...h1.map((k) => k.l));
    const bounce = m5.length > 3 ? price / m5.at(-4)!.c - 1 : 0;
    const read = {
      price, ema20: e20, ema50: e50, rsi_1h: rsi14(closes), support, dist_support: support ? price / support - 1 : null, dist_ema50: price / e50 - 1,
      high_100h: hi, from_high: price / hi - 1, low_100h: lo, from_low: price / lo - 1, ret_24h: price / closes.at(-25)! - 1, ret_96h: price / closes[Math.max(0, closes.length - 97)] - 1, bounce_15m: bounce, last5m_green: (m5.at(-1)?.c ?? 0) >= (m5.at(-1)?.o ?? Infinity),
    };
    entry.read = read;
    // Trend intact = EMA 20 holding the EMA 50 AND no crash today (29 Sep: PAID, -58% in 24h and 43% under its EMA 50,
    // passed the old "OR up over 4 days" rule).
    const trendOk = e20 >= e50 * 0.98 && read.ret_24h > -0.25;
    const atLevel = (read.dist_support !== null && read.dist_support <= p.dip.near_support) || Math.abs(read.dist_ema50) <= p.dip.near_ema50;
    const cooled = (read.rsi_1h ?? 100) <= p.dip.max_rsi_1h;
    const bouncing = bounce >= p.dip.min_bounce_15m && read.last5m_green;
    const knife = read.from_low < 0.01; // printing new lows: not a dip, a knife
    log({ ev: "dip_read", symbol: entry.symbol, mint, trendOk, atLevel, cooled, bouncing, knife, read });
    if (!(trendOk && atLevel && cooled && bouncing && !knife)) continue;
    const notBack = (await reclaimCheck(st, [mint]))(mint, null);
    if (notBack) continue; // logged by reclaimCheck
    const traps = await tokenTraps(mint).catch(() => null);
    if (traps === null || traps.length) continue;
    const money = await bigMoneyFlow(mint);
    if (money && money.ratio < p.filters.min_money_buy_sell) {
      log({ ev: "skip", mode: "dip", symbol: entry.symbol, mint, reason: "big_money_selling", money });
      st.cooldown[mint] = now() + 2 * 3600;
      continue;
    }
    const j = await jevAsk("Dexter dip buy", {
      question: `Dexter watches established Solana memecoins and buys dips at price levels. ${entry.symbol} pulled back to a level; should it buy the dip NOW? Exits: +${Math.round(p.dip.exits.tp1 * 100)}% takes half, the rest trails ${Math.round(p.dip.exits.trail * 100)}%, stop -${Math.round(p.dip.exits.sl * 100)}%.`,
      levels_1h: read, big_money_flow: money ?? "no read", reference: "A dip worth buying holds its level with the trend intact and a bounce starting; a breakdown loses the level on volume. New lows, a falling EMA 20 under the EMA 50, and fading volume on the bounce argue against.",
    }, { buy: { type: "noul", instructions: `Will this reach +${Math.round(p.dip.exits.tp1 * 100)}% before -${Math.round(p.dip.exits.sl * 100)}%?` } }).catch(() => null);
    const pJ = j?.answers.buy?.noul ?? null;
    const bar = apeBar(p.dip.exits, p.jev_margin);
    log({ ev: "decide", mode: "dip", symbol: entry.symbol, mint, p: pJ, bar: +bar.toFixed(3), read });
    if (pJ === null || pJ < bar) {
      st.cooldown[mint] = now() + 2 * 3600;
      continue;
    }
    await open(st, p, { address: mint, symbol: entry.symbol, price, market_cap: NaN } as unknown as Trending, { p: pJ, read }, "dip");
  }
  writeFileSync(WATCH, JSON.stringify(w, null, 1));
}

async function open(st: State, p: Params, t: Trending, why: Record<string, unknown>, mode: "ape" | "dip" = "ape") {
  const lamports = BigInt(Math.floor(p.size_sol * 1e9));
  const q = await quote(WSOL, t.address, lamports.toString());
  if (!q || q.out <= 0n) return log({ ev: "skip", symbol: t.symbol, mint: t.address, reason: "no_buy_route" });
  // Jupiter counts a Token-2022 transfer fee inside its price impact (GP: 3% fee, $509k liquidity, quoted 7%): the cap
  // is 5% of real impact on top of the fee, which the fee ladder's higher take-profit already pays for.
  const feeCut = typeof why.fee_bps === "number" ? why.fee_bps / 1e4 : 0;
  if (q.impact > 0.05 + feeCut) return log({ ev: "skip", symbol: t.symbol, mint: t.address, reason: "price_impact", impact: q.impact, fee: feeCut });
  let cost = p.size_sol + SWAP_FEE_SOL;
  let raw = q.out;
  if (LIVE) {
    const r = await liveBuy(t.address, lamports).catch((e: Error) => (log({ ev: "error", where: "live_buy", symbol: t.symbol, mint: t.address, msg: e.message.slice(0, 300) }), null));
    if (!r) return;
    cost = r.solSpent;
    raw = r.tokenRaw;
    log({ ev: "live_fill", side: "buy", symbol: t.symbol, sig: r.sig, sol: +r.solSpent.toFixed(5), raw: r.tokenRaw.toString(), quoted_raw: q.out.toString() });
  }
  const pos: Pos = { mode, id: `degen:${t.address.slice(0, 6)}:${now()}`, mint: t.address, symbol: t.symbol, opened: now(), size: p.size_sol, cost, raw: raw.toString(), rawLeft: raw.toString(), realized: 0, tp1Done: false, peakLeft: 0, lastValue: p.size_sol, lastRet: 0, noRoute: 0, why: { ...why, entry_impact: q.impact, entry_mcap: num(t.market_cap) }, version: p.version, stop: mode === "ape" ? ((why.chart as { stop_pct?: number } | undefined)?.stop_pct ?? undefined) : undefined, tp1: typeof why.tp1 === "number" ? why.tp1 : undefined, feeBps: typeof why.fee_bps === "number" && why.fee_bps > 0 ? why.fee_bps : undefined };
  st.cash -= cost;
  st.open.push(pos);
  log({ ev: "open", mode, id: pos.id, symbol: t.symbol, mint: t.address, size: p.size_sol, p: why.p, impact: q.impact, mcap: num(t.market_cap) });
  if (mode === "dip") {
    const r = why.read as { price: number; support: number | null; rsi_1h: number | null; from_high: number; dist_support: number | null };
    const ex = p.dip.exits;
    return send(`🔵 DIP BUY ${t.symbol} · ${p.size_sol} SOL (${MODE})
${pct(r.from_high)} from the 100h high · ${r.dist_support === null ? "no support below" : `${pct(r.dist_support)} above support`} · RSI 1h ${r.rsi_1h?.toFixed(0)}
Jev ${(why.p as number).toFixed(2)} · TP1 ${pct(ex.tp1)} (sell ${Math.round(ex.tp1_sell * 100)}%) · SL -${Math.round(ex.sl * 100)}% · trail ${Math.round(ex.trail * 100)}%\nhttps://gmgn.ai/sol/token/${t.address}`);
  }
  const f = why.facts as { mcap_usd: number; smart_money_holders: number; kol_holders: number; change: { m5: number } };
  await send(`🟢 APE ${t.symbol} · ${p.size_sol} SOL (${MODE})\nmcap $${Math.round(f.mcap_usd / 1000)}k · 5m ${pct(f.change.m5)} · smart ${f.smart_money_holders} · KOL ${f.kol_holders}\nJev ${(why.p as number).toFixed(2)} · TP1 ${pct(p.exits.tp1)} (sell ${Math.round(p.exits.tp1_sell * 100)}%) · SL -${Math.round(p.exits.sl * 100)}% · trail ${Math.round(p.exits.trail * 100)}%\nhttps://gmgn.ai/sol/token/${t.address}`);
}

/** Jupiter prices in SOL for many mints in one call (usd / SOL usd). Missing mints are simply absent. */
async function pricesSol(mints: string[]): Promise<Map<string, number>> {
  const m = new Map<string, number>();
  if (!mints.length) return m;
  const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${[WSOL, ...new Set(mints)].join(",")}`, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
  const j = r?.ok ? ((await r.json().catch(() => null)) as Record<string, { usdPrice?: number }> | null) : null;
  const sol = j?.[WSOL]?.usdPrice;
  if (!j || !sol) return m;
  for (const k of mints) if ((j[k]?.usdPrice ?? 0) > 0) m.set(k, j[k].usdPrice! / sol);
  return m;
}

/**
 * Buyback gate after a stop (RECLAIM): one batched price call for the stopped coins among `mints`, then a check per
 * coin. Returns null when the coin may be bought, else the skip reason. Coins never stopped (or stopped > 48h ago) pass.
 */
async function reclaimCheck(st: State, mints: string[]): Promise<(mint: string, buySell: number | null) => string | null> {
  const stopped = st.stopped ?? {};
  for (const [m, s] of Object.entries(stopped)) if (now() - s.at > STOP_MEMORY_H * 3600) delete stopped[m];
  const want = mints.filter((m) => stopped[m]);
  const px = await pricesSol(want);
  return (mint, buySell) => {
    const s = stopped[mint];
    if (!s) return null;
    const cur = px.get(mint);
    const over = cur !== undefined ? cur / s.px - 1 : null;
    const why = over === null ? "stopped_no_price" : over < RECLAIM ? "stopped_not_reclaimed" : buySell !== null && buySell < RECLAIM_MIN_BUY_SELL ? "stopped_sellers_lead" : null;
    if (why) {
      log({ ev: "skip", symbol: s.symbol, mint, reason: why, over_stop: over === null ? null : +over.toFixed(3), buy_sell: buySell === null ? null : +buySell.toFixed(2), since_stop_min: Math.round((now() - s.at) / 60) });
      st.cooldown[mint] = now() + CHART_COOLDOWN_MIN * 60; // look again in 10 min
    }
    return why;
  };
}

/** Seed the stop memory once from history: coins whose latest exit, in the last 48h, was a stop. */
function seedStopped(st: State) {
  if (st.stopped) return;
  st.stopped = {};
  const last = new Map<string, Pos>();
  for (const q of [...st.closed].sort((a, b) => (a.closed ?? 0) - (b.closed ?? 0))) last.set(q.mint, q);
  for (const [m, q] of last)
    if (q.exitReason === "stop_loss" && q.lastPx && !st.open.some((x) => x.mint === m) && now() - (q.closed ?? 0) <= STOP_MEMORY_H * 3600)
      st.stopped[m] = { at: q.closed!, px: q.lastPx, symbol: q.symbol };
}

/** Is this position close enough to any exit line (on the price estimate) that it needs a real quote now? */
function nearLine(q: Pos, est: number, p: Params): boolean {
  if (!q.tp1Done) {
    const ret = (q.realized + est - SWAP_FEE_SOL) / q.cost - 1;
    const full = est / (Number(BigInt(q.rawLeft)) / Number(BigInt(q.raw))) / q.size - 1;
    return ret <= -stopOf(q, p) + NEAR || full >= levels(q, p)[0][0] - 1 - NEAR;
  }
  const next = levels(q, p)[hitOf(q)];
  const full = q.entryPx && q.lastPx ? q.lastPx / q.entryPx : 0;
  return (q.trailHits ?? 0) >= 1 || q.realized + est - SWAP_FEE_SOL <= q.cost * (1 + NEAR) || (!!next && full >= next[0] - NEAR);
}

async function mark(st: State, p0: Params) {
  const px = await pricesSol(st.open.map((q) => q.mint));
  let quotes = 0;
  for (const q of [...st.open]) {
    const p = { ...p0, exits: q.mode === "dip" ? p0.dip.exits : p0.exits };
    const cur = px.get(q.mint);
    if (q.tp1Done && q.peakPx && cur !== undefined) {
      q.peakPx = Math.max(q.peakPx, cur);
      const w = trailWidth(q, p.exits.trail, q.entryPx ? q.peakPx / q.entryPx : 0);
      q.trailHits = cur <= q.peakPx * (1 - w) ? (q.trailHits ?? 0) + 1 : 0;
    }
    const est = cur !== undefined && q.lastPx && q.quotedValue !== undefined ? (q.quotedValue * cur) / q.lastPx : null;
    const age = now() - (q.quotedAt ?? 0);
    const due = est === null || age >= QUOTE_EVERY_S || (q.trailHits ?? 0) >= TRAIL_CONFIRM || (age >= NEAR_QUOTE_S && nearLine(q, est, p));
    if (!due) {
      q.lastValue = est!;
      q.lastRet = (q.realized + est! - SWAP_FEE_SOL) / q.cost - 1;
      continue;
    }
    if (quotes++) await new Promise((r) => setTimeout(r, 1_000)); // Jupiter lite-api rate-limits back-to-back quotes
    const left = BigInt(q.rawLeft);
    const v = await sellValue(q.mint, left);
    if (!v) {
      // a rate limit is not a rug: only Jupiter's own "no route" answers count toward writing a position off
      if (lastQuoteFail === "no_route" && ++q.noRoute >= 6) await close(st, q, 0, "no_route_rugged");
      continue;
    }
    q.noRoute = 0;
    const value = Number(v.out) / 1e9;
    const leftShare = Number(left) / Number(BigInt(q.raw));
    const total = q.realized + value - SWAP_FEE_SOL; // what we'd hold if we sold the rest now
    const ret = total / q.cost - 1;
    q.lastValue = value;
    q.lastRet = ret;
    q.quotedValue = value;
    q.quotedAt = now();
    if (cur !== undefined) {
      q.lastPx = cur;
      if (q.tp1Done && !q.peakPx && value > 0) q.peakPx = (cur * q.peakLeft) / value; // runner from before fast marking
    }
    const fullMultiple = leftShare > 0 ? value / leftShare / q.size : 0; // price move vs entry, impact included
    if (!q.entryPx && cur !== undefined && fullMultiple > 0) q.entryPx = cur / fullMultiple; // entry in the feed's units, impact included like TP1
    if (q.feeBps && now() - (q.feeCheckedAt ?? q.opened) >= FEE_CHECK_S) {
      q.feeCheckedAt = now();
      const fs = await transferFeeSchedule(q.mint).catch(() => null);
      if (fs && Math.max(fs.bps, fs.nextBps) > q.feeBps) {
        log({ ev: "fee_raise", symbol: q.symbol, mint: q.mint, entry_bps: q.feeBps, ...fs });
        await close(st, q, value, "fee_raise");
        continue;
      }
    }
    if (!q.tp1Done && ret <= -stopOf(q, p)) { // apes: -35% (Pedro, 1 Oct); dips: their own stop
      await close(st, q, value, "stop_loss");
      continue;
    }
    const lv = levels(q, p);
    const hit = hitOf(q);
    if (hit < lv.length && fullMultiple >= lv[hit][0]) {
      const [lvl, frac] = lv[hit];
      const want = (BigInt(q.raw) * BigInt(Math.round(frac * 1000))) / 1000n; // a share of the ORIGINAL position
      const sellRaw = want < left ? want : left;
      const s = await sellValue(q.mint, sellRaw);
      if (s) {
        let got = Number(s.out) / 1e9 - SWAP_FEE_SOL;
        let sold = sellRaw;
        if (LIVE) {
          const r = await liveSell(q.mint, sellRaw).catch((e: Error) => (log({ ev: "error", where: "live_tp1", symbol: q.symbol, msg: e.message.slice(0, 300) }), null));
          if (!r) {
            await sellAlarm(q, `TP ${lvl}x`);
            continue; // not sold: try again on the next mark
          }
          got = r.solGot;
          sold = r.sold;
          log({ ev: "live_fill", side: "sell_tp1", level: lvl, symbol: q.symbol, sig: r.sig, sol: +r.solGot.toFixed(5), raw: r.sold.toString() });
        }
        q.realized += got;
        q.rawLeft = (left - sold).toString();
        q.ladderHit = hit + 1;
        const leftValue = value - Number(s.out) / 1e9;
        if (!q.tp1Done) {
          q.tp1Done = true;
          q.peakLeft = leftValue;
          if (cur !== undefined) q.peakPx = cur;
        } else q.peakLeft = Math.max(q.peakLeft * (leftValue / Math.max(value, 1e-9)), leftValue);
        q.quotedValue = leftValue;
        log({ ev: "tp1", id: q.id, symbol: q.symbol, level: lvl, sold_sol: +got.toFixed(4), multiple: +fullMultiple.toFixed(3) });
        await send(`💰 ${q.symbol}: sold ${Math.round(frac * 100)}% at ${lvl}x (${pct(fullMultiple - 1)}) → +${got.toFixed(3)} SOL (${MODE}).`);
        if (BigInt(q.rawLeft) <= 0n) await close(st, q, 0, "ladder_done");
      }
      continue;
    }
    if (q.tp1Done) {
      q.peakLeft = Math.max(q.peakLeft, value);
      if (q.realized + value - SWAP_FEE_SOL <= q.cost) {
        await close(st, q, value, "breakeven_stop");
        continue;
      }
      // the trail runs on the market price's peak (not the sell quote's) and needs TRAIL_CONFIRM reads under the line;
      // without a price feed it falls back to the quote's peak
      const trailHit = q.peakPx && cur !== undefined ? (q.trailHits ?? 0) >= TRAIL_CONFIRM : value <= q.peakLeft * (1 - trailWidth(q, p.exits.trail, q.peakLeft / leftShare / q.size));
      if (trailHit) {
        await close(st, q, value, "trail_stop");
        continue;
      }
    }
    // Pedro, 30 Sep: "I don't want timed actions, I want conviction." No time stop, no max hold, on apes or dips:
    // a position closes only on the stop, TP1, the trail, the break-even floor or a dead route. swordcat, the night
    // before: bought near the low twice, sold flat by the clock twice, then ran ~2.4x.
  }
}

const alarmed = new Map<string, number>();
async function sellAlarm(q: Pos, what: string) {
  if (Date.now() - (alarmed.get(q.id) ?? 0) < 3600_000) return;
  alarmed.set(q.id, Date.now());
  await urgent(`⚠️ Dexter LIVE: the ${what} sell of ${q.symbol} failed (slippage > 3% or RPC). Still held on-chain; retrying every mark. https://gmgn.ai/sol/token/${q.mint}`);
}

let sweepSoon = true; // a full exit leaves an empty token account: sweep its rent on the next loop
const SWEEP_EVERY_S = 1800;
/** Live: close empty token accounts and burn+close dust worth less than its rent (Pedro, 1 Oct). */
async function sweep(st: State) {
  const r = await sweepAccounts(new Set(st.open.map((q) => q.mint)), async (mint, raw) => {
    await new Promise((res) => setTimeout(res, 1_000)); // Jupiter lite-api rate limit
    const v = await quote(mint, WSOL, raw.toString());
    return v ? Number(v.out) / 1e9 : lastQuoteFail === "no_route" ? 0 : null; // no route at all: worthless dust
  });
  if (r.closed || r.failed.length) log({ ev: "rent_sweep", ...r });
  // The rent came back from the coin's token account: it was paid inside that trade's buy cost, so it goes back to the
  // trade (1 Oct: unbooked refunds left the closed-trade P&L ~0.002 SOL low per trade).
  for (const [mint, sol] of Object.entries(r.refunds)) {
    const q = st.closed.filter((x) => x.mint === mint).at(-1);
    if (!q || q.pnl === undefined) continue;
    q.pnl = +(q.pnl + sol).toFixed(6);
    q.ret = +(q.pnl / q.cost).toFixed(4);
    q.rentBack = +((q.rentBack ?? 0) + sol).toFixed(6);
    log({ ev: "rent_credited", id: q.id, symbol: q.symbol, sol: +sol.toFixed(6) });
  }
}

/**
 * RESTATEMENT (data/degen/live/RESTATE.json: {"<closed id>": {"pnl": sol, "note": "why"}}): a closed trade's P&L set to
 * what the chain says (1 Oct: rebuilt from every wallet transaction since the 30 Sep handover). The booked number is
 * kept as pnlBooked. Applied by the running bot, so a deploy or the next save can't overwrite it.
 */
function restate(st: State) {
  const f = path.join(DIR, "RESTATE.json");
  if (!existsSync(f)) return;
  const fix = JSON.parse(readFileSync(f, "utf8")) as Record<string, { pnl: number; note?: string }>;
  let n = 0;
  for (const [id, r] of Object.entries(fix)) {
    const q = st.closed.find((x) => x.id === id);
    if (!q) continue;
    q.pnlBooked ??= q.pnl;
    q.pnl = +r.pnl.toFixed(6);
    q.ret = +(q.pnl / q.cost).toFixed(4);
    n++;
  }
  log({ ev: "restated", trades: n, of: Object.keys(fix).length, net: +st.closed.reduce((a, x) => a + (x.pnl ?? 0), 0).toFixed(6) });
  unlinkSync(f);
  save(st);
}

async function close(st: State, q: Pos, value: number, reason: string) {
  sweepSoon = true;
  if (LIVE && BigInt(q.rawLeft) > 0n) {
    const r = await liveSell(q.mint, BigInt(q.rawLeft)).catch((e: Error) => (log({ ev: "error", where: "live_close", symbol: q.symbol, reason, msg: e.message.slice(0, 300) }), null));
    if (!r) {
      if (reason !== "no_route_rugged") {
        await sellAlarm(q, reason);
        return; // still held on-chain: stays open, the next mark retries the exit
      }
    } else {
      value = r.solGot + SWAP_FEE_SOL; // the formulas below take SWAP_FEE_SOL off; solGot is already net of fees
      log({ ev: "live_fill", side: "sell_close", symbol: q.symbol, sig: r.sig, sol: +r.solGot.toFixed(5), raw: r.sold.toString(), reason });
    }
  }
  const back = q.realized + value - (value > 0 ? SWAP_FEE_SOL : 0);
  q.pnl = +(back - q.cost).toFixed(5);
  q.ret = +(back / q.cost - 1).toFixed(4);
  q.closed = now();
  q.exitReason = reason;
  st.cooldown[q.mint] = now() + (reason === "no_route_rugged" ? COOLDOWN_H * 3600 : REENTRY_MIN * 60);
  st.stopped ??= {};
  if (reason === "stop_loss" && q.lastPx) st.stopped[q.mint] = { at: now(), px: q.lastPx, symbol: q.symbol };
  else delete st.stopped[q.mint];
  // live cash is the wallet, which already holds the banked take-profits: only the sale itself is new SOL
  st.cash += (LIVE ? 0 : q.realized) + value - (value > 0 ? SWAP_FEE_SOL : 0);
  st.open = st.open.filter((x) => x !== q);
  st.closed.push(q);
  const wins = st.closed.filter((x) => (x.pnl ?? 0) > 0).length;
  const net = st.closed.reduce((a, x) => a + (x.pnl ?? 0), 0);
  const equity = equityOf(st);
  if (q.mode !== "dip" && (q.pnl ?? 0) > 0) {
    const w = loadWatch();
    if (!w[q.mint]) {
      w[q.mint] = { symbol: q.symbol, added: now(), source: "traded" };
      writeFileSync(WATCH, JSON.stringify(w, null, 1));
    }
  }
  log({ ev: "close", mode: q.mode ?? "ape", id: q.id, symbol: q.symbol, reason, pnl: q.pnl, ret: q.ret, held_min: Math.round((q.closed - q.opened) / 60), wins, trades: st.closed.length });
  await send(`${(q.pnl ?? 0) > 0 ? "✅" : "🔴"} CLOSE${q.mode === "dip" ? " DIP" : ""} ${q.symbol} · ${reason} · ${pct(q.ret ?? 0)} (${(q.pnl ?? 0) >= 0 ? "+" : ""}${(q.pnl ?? 0).toFixed(3)} SOL) · ${Math.round((q.closed - q.opened) / 60)}m\nTally: ${st.closed.length} trades · ${wins} profitable · net ${net >= 0 ? "+" : ""}${net.toFixed(3)} SOL · equity ≈${equity.toFixed(3)} SOL (start ${START_SOL})`);
}

// ---------- Claude: every 10 closed trades ----------
function applyChanges(p: Params, changes: Record<string, number>) {
  const applied: Record<string, [number, number]> = {};
  const next = structuredClone(p) as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(changes)) {
    const b = BOUNDS[k];
    if (!b || typeof v !== "number" || !Number.isFinite(v)) continue;
    const val = Math.min(b[1], Math.max(b[0], v));
    const [a, c] = k.split(".");
    const tgt = (c ? next[a] : next) as Record<string, number>;
    const key = c ?? a;
    if (typeof tgt[key] !== "number") continue;
    applied[k] = [tgt[key], +val.toFixed(4)];
    tgt[key] = +val.toFixed(4);
  }
  (next as { version: number }).version = p.version + 1;
  return { next: next as unknown as Params, applied };
}

async function review(st: State, p: Params) {
  if (!process.env.ANTHROPIC_API_KEY) return;
  const batch = st.closed.slice(-REVIEW_EVERY);
  const slim = batch.map((q) => ({ symbol: q.symbol, reason: q.exitReason, ret: q.ret, pnl: q.pnl, held_min: Math.round(((q.closed ?? 0) - q.opened) / 60), tp1: q.tp1Done, jev_p: q.why.p, buzz: q.why.score, entry_impact: q.why.entry_impact, token: q.why.facts, chart_1m: q.why.chart, params_version: q.version }));
  const recentSkips = readFileSync(LOG, "utf8").trim().split("\n").slice(-400).map((l) => JSON.parse(l)).filter((e) => e.ev === "decide").slice(-20).map((e) => ({ symbol: e.symbol, p: e.p }));
  const client = new Anthropic();
  const res = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    thinking: { type: "adaptive" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: `You tune Dexter, a paper memecoin spot trader on Solana. Every ${REVIEW_EVERY} closed trades you get the trades (entry facts, 1m chart read, Jev's probability, exit reason and result) and the current parameters. Find what separated winners from losers and propose small, evidence-backed parameter changes. Ten trades is a small sample: change at most 3 parameters, move each by a modest step, and prefer changes that cut clear losers over ones that chase a single winner. Allowed keys and ranges: ${JSON.stringify(BOUNDS)}. Reply with a short plain-text rationale (under 900 characters, no Markdown), then one line: CHANGES {json object of key: new value}. Use {} when nothing should change.`,
    messages: [{ role: "user", content: `Current params (v${p.version}): ${JSON.stringify(p)}\nLast ${batch.length} trades: ${JSON.stringify(slim)}\nOverall: ${st.closed.length} trades, ${st.closed.filter((x) => (x.pnl ?? 0) > 0).length} profitable, net ${st.closed.reduce((a, x) => a + (x.pnl ?? 0), 0).toFixed(3)} SOL.\nRecent Jev decisions (incl. rejected): ${JSON.stringify(recentSkips)}` }],
  } as Anthropic.Beta.MessageCreateParamsNonStreaming);
  if (res.stop_reason === "refusal") return log({ ev: "review_refused" });
  const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
  const m = text.match(/CHANGES\s*(\{[\s\S]*\})/);
  let changes: Record<string, number> = {};
  try {
    changes = m ? JSON.parse(m[1]) : {};
  } catch {
    changes = {};
  }
  // Pedro, 1 Oct: "Claude review should make suggestions not decisions". The review never writes params.json: it files
  // a suggestion (reviews/suggest-<trades>.json, the log, the daily report) and Pedro decides what goes live.
  const { applied: suggested } = applyChanges(p, changes);
  const rationale = text.replace(/CHANGES[\s\S]*$/, "").trim();
  mkdirSync(path.join(DIR, "reviews"), { recursive: true });
  writeFileSync(path.join(DIR, "reviews", `suggest-${st.closed.length}.json`), JSON.stringify({ t: now(), params_version: p.version, rationale, proposed: changes, suggested, trades: slim }, null, 1));
  log({ ev: "review", version: p.version, suggested, rationale: rationale.slice(0, 900) });
  await send(`🧠 Claude review after ${st.closed.length} trades (suggestion only)\n${rationale.slice(0, 1500)}\n${Object.keys(suggested).length ? `Suggests: ${Object.entries(suggested).map(([k, [a, b]]) => `${k} ${a}→${b}`).join(", ")}` : "No changes suggested."}`);
}

/** Live only: the chain is the book. A position written off as rugged whose tokens still sit in the wallet and
 *  still quote is reopened (30 Sep: a Jupiter rate limit wrote off all 10 open positions at -100% without a sell). */
async function reconcile(st: State) {
  if (!LIVE) return;
  for (const q of st.closed.filter((x) => x.exitReason === "no_route_rugged")) {
    const held = await tokenRaw(q.mint).catch(() => 0n);
    const v = held > 0n ? await quote(q.mint, WSOL, held.toString()) : null;
    if (!v) continue;
    q.rawLeft = (held < BigInt(q.rawLeft) ? held : BigInt(q.rawLeft)).toString();
    q.lastValue = Number(v.out) / 1e9;
    q.noRoute = 0;
    delete q.closed; delete q.exitReason; delete q.pnl; delete q.ret;
    delete st.cooldown[q.mint];
    st.closed = st.closed.filter((x) => x !== q);
    st.open.push(q);
    log({ ev: "reopen", symbol: q.symbol, mint: q.mint, raw: q.rawLeft, value: +q.lastValue.toFixed(4) });
    await new Promise((r) => setTimeout(r, 1_000));
  }
  st.reviewedAt = Math.min(st.reviewedAt, Math.floor(st.closed.length / REVIEW_EVERY) * REVIEW_EVERY);
}

/**
 * Live cash IS the wallet's free SOL (1 Oct: the book said 0.98, the wallet held 1.21). The book drifted because
 * account rent left with each buy (inside its cost) and came back through the rent sweep unbooked, and fees were
 * estimates. Synced between trades, so no swap is ever half-booked; drift over 0.002 SOL is logged.
 */
/** Equity: cash plus every open coin at its sell quote. Live cash is the wallet, which already holds each coin's
 *  banked take-profits; paper keeps them on the position until it closes. (1 Oct: live counted them twice.) */
const equityOf = (st: State) => st.cash + st.open.reduce((a, x) => a + x.lastValue + (LIVE ? 0 : x.realized), 0);
const CASH_SYNC_MS = 60_000;
let lastCashSync = 0;
async function syncCash(st: State) {
  const sol = await solBalance();
  const drift = sol - st.cash;
  if (Math.abs(drift) > 0.002) log({ ev: "cash_sync", book: +st.cash.toFixed(6), wallet: +sol.toFixed(6), drift: +drift.toFixed(6) });
  st.cash = sol;
}

async function main() {
  mkdirSync(DIR, { recursive: true });
  const st = loadState();
  await reconcile(st).catch((e) => log({ ev: "error", where: "reconcile", msg: (e as Error).message.slice(0, 300) }));
  seedStopped(st);
  save(st);
  if (!existsSync(PARAMS)) writeFileSync(PARAMS, JSON.stringify(DEFAULTS, null, 1));
  console.log(`dexter degen (${MODE}): ${st.cash.toFixed(3)} SOL cash, ${st.open.length} open, ${st.closed.length} closed`);
  if (!st.closed.length && !st.open.length) await send(`🚀 Dexter DEGEN started (${MODE}, ${START_SOL} SOL). Scanning GMGN trending + signals + hot searches + pump.fun buzz; Jev apes, Karma reads the 1m chart; TP1 takes the initials, the rest trails. Every trade reported here; Claude reviews every ${REVIEW_EVERY} trades.`);
  let lastScan = 0;
  for (;;) {
    const p = loadParams();
    try {
      await mark(st, p);
      // Pedro's manual exits: a CLOSE file with one mint per line sells those positions at the next mark
      const closeFile = path.join(DIR, "CLOSE");
      if (existsSync(closeFile)) {
        const mints = new Set(readFileSync(closeFile, "utf8").split(/\s+/).filter(Boolean));
        for (const q of st.open.filter((x) => mints.has(x.mint))) await close(st, q, q.lastValue, "manual");
        if (!st.open.some((x) => mints.has(x.mint))) unlinkSync(closeFile);
      }
      if (LIVE) restate(st);
      if (LIVE && Date.now() - lastCashSync >= CASH_SYNC_MS) {
        lastCashSync = Date.now();
        await syncCash(st).catch((e) => log({ ev: "error", where: "cash_sync", msg: (e as Error).message.slice(0, 300) }));
      }
      const equity = equityOf(st);
      if (LIVE && equity < START_SOL - MAX_DRAWDOWN_SOL && !existsSync(path.join(DIR, "PAUSE"))) {
        writeFileSync(path.join(DIR, "PAUSE"), `drawdown guard ${new Date().toISOString()}: equity ${equity.toFixed(3)} < ${START_SOL} - ${MAX_DRAWDOWN_SOL}\n`);
        log({ ev: "paused", reason: "drawdown", equity: +equity.toFixed(4) });
        await urgent(`🛑 Dexter LIVE paused: equity ${equity.toFixed(3)} SOL is ${MAX_DRAWDOWN_SOL} below the ${START_SOL} start. No new buys; open positions keep their exits. Delete data/degen/live/PAUSE to resume.`);
      }
      if (LIVE && (sweepSoon || now() - (st.lastSweep ?? 0) >= SWEEP_EVERY_S)) {
        sweepSoon = false;
        st.lastSweep = now();
        await sweep(st).catch((e) => log({ ev: "error", where: "rent_sweep", msg: (e as Error).message.slice(0, 300) }));
      }
      const paused = existsSync(path.join(DIR, "PAUSE"));
      if (!paused && Date.now() - lastScan >= p.scan_every_s * 1000) {
        lastScan = Date.now();
        await scan(st, p);
      }
      if (!paused && now() - (st.lastDip ?? 0) >= DIP_EVERY_S && st.open.length < p.max_open && st.cash >= p.size_sol + 2 * SWAP_FEE_SOL + SOL_RESERVE) {
        st.lastDip = now();
        await dipScan(st, p).catch((e) => log({ ev: "error", where: "dip", msg: (e as Error).message.slice(0, 300) }));
      }
      if (st.closed.length >= st.reviewedAt + REVIEW_EVERY) {
        st.reviewedAt = st.closed.length;
        save(st);
        await review(st, p).catch((e) => log({ ev: "error", where: "review", msg: (e as Error).message.slice(0, 300) }));
      }
      const wins = st.closed.filter((x) => (x.pnl ?? 0) > 0).length;
      if (wins >= PROFIT_GOAL && !st.goalSent) {
        st.goalSent = true;
        await send(`🏁 ${PROFIT_GOAL} profitable paper trades reached (${st.closed.length} trades, net ${st.closed.reduce((a, x) => a + (x.pnl ?? 0), 0).toFixed(3)} SOL). Time to review before going live: nothing goes live automatically.`);
      }
    } catch (e) {
      log({ ev: "error", msg: (e as Error).message.slice(0, 300) });
    }
    save(st);
    await new Promise((r) => setTimeout(r, MARK_S * 1000));
  }
}

if (path.basename(process.argv[1] ?? "") === "trader.ts") main();
