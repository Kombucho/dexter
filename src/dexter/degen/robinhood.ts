import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { jevAsk } from "../lp/dossier";
import { send as tgSend } from "../lp/notify";
import type { Candle as KCandle } from "../../karma/sources/ta";
import { readChart } from "./chart";
import { loadParams } from "./trader";

/**
 * DEXTER · ROBINHOOD PAPER WATCHER (Pedro, 1 Oct: "expand our whole bot to include robinhood coins"; agreed plan: a
 * paper shadow first, no wallet, no swaps, live only if it beats Solana live and Solana is profitable).
 *
 * The same trade as the Solana degen, on Robinhood Chain (4663) memecoins:
 *   scan     every SCAN_S: GeckoTerminal's top pools by 24h volume + trending, memecoins only (no stables, majors or
 *            "• Robinhood Token" stocks), one pool per coin (the deepest)
 *   filter   the live params' mcap / liquidity / age / momentum / buyers-vs-sellers bands, plus a wash filter
 *            (24h volume > WASH_X × liquidity: Robinhood's top volume is mostly bots trading with themselves)
 *   safety   GoPlus (supports 4663): honeypot, can't sell, taxes > 3%, mintable, hidden owner, owner can move
 *            balances, pausable, blacklist, modifiable slippage, and an unlocked LP held by one wallet (the dev can
 *            pull the pool: GOOSE's creator holds 99.6% of its LP); holders >= min_holders, top-10 non-contract share
 *   chart    the shared 15m pullback read (degen/chart.ts) on GeckoTerminal candles
 *   decide   Jev, same question and bar as Solana live
 *   fill     PAPER at the pool price ± a constant-product impact on the smaller of GeckoTerminal's and GoPlus's
 *            liquidity (GT reports v4 pools' liquidity far too high) + the pool fee + gas
 *   exits    Solana's: -35% stop, 25% at 1.5x/2x/3x, the rest trails 30% (20% once past 2x), break-even floor
 * Booked in USD; compare with Solana by % return per trade. State: data/degen/robinhood/{state.json, log.jsonl}.
 * SILENT (Pedro, 1 Oct: "keep the paper on the background for 2 weeks and return the results then, don't want
 * visibility on that"): nothing in the bags table or the daily report. After RESULTS_AFTER_D days it sends ONE
 * Telegram message comparing it with Solana live over the same window, and writes results.json; then keeps running.
 */
const DIR = path.join(process.cwd(), "data", "degen", "robinhood");
const STATE = path.join(DIR, "state.json");
const LOG = path.join(DIR, "log.jsonl");
const GT = "https://api.geckoterminal.com/api/v2/networks/robinhood";
const GOPLUS = "https://api.gopluslabs.io/api/v1/token_security/4663";
const START_USD = 1000;
const SIZE_USD = 50; // 10 open × $50: about the share of the book Solana live puts into each coin
const SCAN_S = 300;
const MARK_S = 60;
const WASH_X = 30;
const GAS_USD = 0.05; // per swap on Robinhood Chain (an Arbitrum Orbit L2)
const MAX_TAX = 0.03;
const MAX_IMPACT = 0.05;
const LP_DEV_MAX = 0.5; // one non-contract wallet holding more than half the LP, unlocked
const NO_PRICE_MARKS = 30; // 30 min without a price: the pool is gone, written off at 0
// Solana live's exits (trader.ts APE_STOP, LADDER, TIGHT_TRAIL): copied, not imported, so this file can't change them
const APE_STOP = 0.35;
const LADDER: [number, number][] = [[1.5, 0.25], [2, 0.25], [3, 0.25]];
const TRAIL = 0.3;
const TIGHT_TRAIL_FROM = 2;
const TIGHT_TRAIL = 0.2;
const TRAIL_CONFIRM = 2;
const REENTRY_MIN = 30;
const RESULTS_AFTER_D = 14;
const SOL_LIVE = path.join(process.cwd(), "data", "degen", "live", "state.json");
const NOT_MEME = /^(W?ETH|USD.?|USDC|USDT|DAI|W?BTC|BTC.?|PONS)$/i;

type Pos = {
  id: string; token: string; pool: string; symbol: string; opened: number; cost: number; qty: number; qtyLeft: number; entryPx: number; feePct: number;
  realized: number; lastPx: number; lastValue: number; lastRet: number; peakPx?: number; ladderHit: number; trailHits: number; misses: number;
  why: Record<string, unknown>; closed?: number; exitReason?: string; pnl?: number; ret?: number;
};
type State = { cash: number; open: Pos[]; closed: Pos[]; cooldown: Record<string, number>; started: number; reported?: number };

const now = () => Math.floor(Date.now() / 1000);
const num = (x: unknown) => (typeof x === "number" ? x : Number(x ?? NaN));
const log = (e: Record<string, unknown>) => appendFileSync(LOG, JSON.stringify({ t: now(), ...e }) + "\n");
const loadState = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { cash: START_USD, open: [], closed: [], cooldown: {}, started: now() });
const save = (s: State) => writeFileSync(STATE, JSON.stringify(s, null, 1));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// GeckoTerminal's public API allows 30 calls/min per IP, shared with the other services on this machine: space ours.
let lastGt = 0;
async function gt<T>(p: string): Promise<T | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = lastGt + 2500 - Date.now();
    if (wait > 0) await sleep(wait);
    lastGt = Date.now();
    const r = await fetch(`${GT}${p}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (r?.ok) return (await r.json().catch(() => null)) as T | null;
    if (r && r.status !== 429 && r.status < 500) return null;
    await sleep(15_000 * (attempt + 1));
  }
  return null;
}

type GtPool = {
  id: string;
  attributes: {
    address: string; name: string; pool_created_at: string; base_token_price_usd: string; market_cap_usd: string | null; fdv_usd: string | null; reserve_in_usd: string;
    price_change_percentage: Record<string, string>; transactions: Record<string, { buys: number; sells: number; buyers: number; sellers: number }>; volume_usd: Record<string, string>;
  };
  relationships: { base_token: { data: { id: string } }; dex: { data: { id: string } } };
};
type GtTok = { id: string; attributes: { address: string; name: string; symbol: string; coingecko_coin_id: string | null } };
type Cand = { pool: GtPool; tok: GtTok; ageMin: number; mcap: number; liq: number; trending: boolean };

const feeOf = (name: string) => {
  const m = /([\d.]+)%\s*$/.exec(name);
  return m ? Number(m[1]) / 100 : 0.003; // v4 pools don't name their fee: assume 0.3%
};
/** Constant-product price impact of a trade worth `usd` against a pool with `liq` USD on both sides. */
const impact = (usd: number, liq: number) => (liq > 0 ? usd / (liq / 2 + usd) : 1);

async function candidates(): Promise<Cand[]> {
  const pages = await Promise.all([1, 2, 3].map((pg) => gt<{ data: GtPool[]; included?: GtTok[] }>(`/pools?sort=h24_volume_usd_desc&page=${pg}&include=base_token`)));
  const trend = await gt<{ data: GtPool[]; included?: GtTok[] }>(`/trending_pools?include=base_token`);
  const toks = new Map<string, GtTok>();
  for (const pg of [...pages, trend]) for (const t of pg?.included ?? []) toks.set(t.id, t);
  const trendIds = new Set((trend?.data ?? []).map((p) => p.id));
  const byTok = new Map<string, Cand>();
  const oldest = new Map<string, number>();
  for (const p of [...pages.flatMap((pg) => pg?.data ?? []), ...(trend?.data ?? [])]) {
    const tok = toks.get(p.relationships.base_token.data.id);
    if (!tok) continue;
    const a = tok.attributes;
    if (NOT_MEME.test(a.symbol) || /robinhood token/i.test(a.name) || /tokenized-stock/.test(a.coingecko_coin_id ?? "")) continue;
    const created = Date.parse(p.attributes.pool_created_at);
    oldest.set(a.address, Math.min(oldest.get(a.address) ?? Infinity, created));
    const liq = num(p.attributes.reserve_in_usd);
    const c: Cand = { pool: p, tok, ageMin: 0, mcap: num(p.attributes.market_cap_usd ?? p.attributes.fdv_usd), liq, trending: trendIds.has(p.id) };
    const prev = byTok.get(a.address);
    if (!prev || liq > prev.liq) byTok.set(a.address, { ...c, trending: c.trending || !!prev?.trending });
  }
  for (const [addr, c] of byTok) c.ageMin = (Date.now() - oldest.get(addr)!) / 60_000;
  return [...byTok.values()];
}

function filterReason(c: Cand, f: ReturnType<typeof loadParams>["filters"]): string | null {
  const a = c.pool.attributes;
  const h1 = a.transactions.h1 ?? { buys: 0, sells: 0 };
  const ch5 = num(a.price_change_percentage.m5) / 100;
  if (c.liq < f.min_liq) return "low_liquidity";
  if (!(c.mcap >= f.min_mcap && c.mcap <= f.max_mcap)) return "mcap_band";
  if (!(c.ageMin >= f.min_age_min)) return "too_new";
  if (num(a.volume_usd.h24) > WASH_X * c.liq) return "wash_volume";
  if (!(ch5 >= f.min_change_5m && ch5 <= f.max_change_5m)) return "momentum_band";
  if (h1.buys / Math.max(1, h1.sells) < f.min_buy_sell) return "sellers_win";
  return null;
}

type GoPlus = Record<string, unknown> & { holders?: { percent: string; is_contract: number; is_locked: number }[]; lp_holders?: { percent: string; is_contract: number; is_locked: number }[]; dex?: { liquidity: string; pair: string }[] };
/** GoPlus safety: null when it can't vouch for the token (fail closed), else the traps found and the facts for Jev. */
async function safety(token: string, pool: string, f: ReturnType<typeof loadParams>["filters"]) {
  const r = await fetch(`${GOPLUS}?contract_addresses=${token}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  const g = r?.ok ? (Object.values(((await r.json().catch(() => null)) as { result?: Record<string, GoPlus> } | null)?.result ?? {})[0] as GoPlus | undefined) : undefined;
  if (!g) return null;
  const flag = (k: string) => g[k] === "1";
  const tax = (k: string) => (g[k] === "" || g[k] === undefined ? 0 : num(g[k]));
  const traps: string[] = [];
  for (const k of ["is_honeypot", "cannot_sell_all", "cannot_buy", "is_mintable", "hidden_owner", "owner_change_balance", "can_take_back_ownership", "transfer_pausable", "is_blacklisted", "slippage_modifiable", "personal_slippage_modifiable", "selfdestruct", "honeypot_with_same_creator"])
    if (flag(k)) traps.push(k);
  const maxTax = Math.max(tax("buy_tax"), tax("sell_tax"), tax("transfer_tax"));
  if (maxTax > MAX_TAX) traps.push(`tax_${Math.round(maxTax * 100)}pct`);
  const lpDev = Math.max(0, ...(g.lp_holders ?? []).filter((h) => !h.is_contract && !h.is_locked).map((h) => num(h.percent)));
  if (lpDev > LP_DEV_MAX) traps.push("lp_unlocked_dev");
  const holders = num(g.holder_count);
  const top10 = (g.holders ?? []).filter((h) => !h.is_contract).slice(0, 10).reduce((a, h) => a + num(h.percent), 0);
  if (holders < f.min_holders) traps.push("few_holders");
  if (top10 > f.max_top10) traps.push("top10_heavy");
  const pairLiq = num((g.dex ?? []).find((d) => d.pair.toLowerCase() === pool.toLowerCase())?.liquidity);
  return { traps, facts: { holders, top10_non_contract: +top10.toFixed(3), tax: maxTax, lp_top_unlocked_wallet: +lpDev.toFixed(3), creator_pct: num(g.creator_percent), open_source: flag("is_open_source"), proxy: flag("is_proxy") }, pairLiq: Number.isFinite(pairLiq) ? pairLiq : null };
}

async function candles(pool: string, agg: 1 | 5 | 15): Promise<KCandle[]> {
  const j = await gt<{ data: { attributes: { ohlcv_list: number[][] } } }>(`/pools/${pool}/ohlcv/minute?aggregate=${agg}&limit=100&currency=usd`);
  return (j?.data.attributes.ohlcv_list ?? []).map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }) as KCandle).filter((k) => k.c > 0).sort((a, b) => a.t - b.t);
}

async function scan(st: State) {
  const p = loadParams();
  const room = p.max_open - st.open.length;
  if (room <= 0 || st.cash < SIZE_USD) return;
  const cs = await candidates();
  const held = new Set(st.open.map((q) => q.token));
  const rejects: Record<string, number> = {};
  const pass: { c: Cand; score: number }[] = [];
  for (const c of cs) {
    const addr = c.tok.attributes.address;
    if (held.has(addr) || (st.cooldown[addr] ?? 0) > now()) continue;
    const r = filterReason(c, p.filters);
    if (r) {
      rejects[r] = (rejects[r] ?? 0) + 1;
      continue;
    }
    // No GMGN buzz on this chain: rank by real wallets (unique buyers), not volume, plus trending
    const tx = c.pool.attributes.transactions;
    pass.push({ c, score: 2 * Math.log1p(tx.h1?.buyers ?? 0) + Math.log1p(tx.h24?.buyers ?? 0) + (c.trending ? 3 : 0) });
  }
  pass.sort((a, b) => b.score - a.score);
  log({ ev: "scan", tokens: cs.length, pass: pass.length, rejects });
  for (const { c, score } of pass.slice(0, Math.min(room, p.candidates_per_scan))) {
    const a = c.pool.attributes;
    const token = c.tok.attributes.address;
    const symbol = c.tok.attributes.symbol;
    const s = await safety(token, a.address, p.filters);
    if (!s || s.traps.length) {
      log({ ev: "skip", symbol, token, reason: s ? "token_traps" : "token_unverified", traps: s?.traps });
      st.cooldown[token] = now() + 6 * 3600;
      continue;
    }
    let tf: "15m" | "5m" = "15m";
    let k = await candles(a.address, 15);
    if (k.length < 21) {
      tf = "5m";
      k = await candles(a.address, 5);
    }
    const m1 = await candles(a.address, 1);
    const ch = readChart(k, m1, tf);
    if (!ch) {
      log({ ev: "skip", symbol, token, reason: "no_chart" });
      st.cooldown[token] = now() + 600;
      continue;
    }
    const rsi = ch.rsi14 ?? 50;
    const why =
      rsi > p.chart.max_rsi ? "overbought" : rsi < p.chart.min_rsi ? "oversold_falling" :
      ch.bb_pctb > p.chart.max_pctb ? "upper_band" : ch.bb_pctb < p.chart.min_pctb ? "lower_band" :
      (ch.drawdown_from_high ?? 0) < p.chart.min_drawdown ? "at_recent_high" : (ch.volume_z ?? 0) < p.chart.min_vol_z ? "volume_fading" : null;
    if (why) {
      log({ ev: "skip", symbol, token, reason: why, chart: ch });
      st.cooldown[token] = now() + 600;
      continue;
    }
    const liq = Math.min(c.liq, s.pairLiq ?? Infinity);
    const imp = impact(SIZE_USD, liq);
    if (imp > MAX_IMPACT) {
      log({ ev: "skip", symbol, token, reason: "price_impact", impact: +imp.toFixed(4), liq: Math.round(liq) });
      st.cooldown[token] = now() + 3600;
      continue;
    }
    const tx = a.transactions;
    const facts = {
      chain: "Robinhood Chain (EVM L2)", symbol, name: c.tok.attributes.name, age_min: Math.round(c.ageMin), mcap_usd: Math.round(c.mcap), liquidity_usd: Math.round(liq), dex: c.pool.relationships.dex.data.id,
      change: { m5: num(a.price_change_percentage.m5) / 100, h1: num(a.price_change_percentage.h1) / 100, h24: num(a.price_change_percentage.h24) / 100 },
      volume_usd: { h1: Math.round(num(a.volume_usd.h1)), h24: Math.round(num(a.volume_usd.h24)) },
      txns_h1: tx.h1, txns_h24: tx.h24, gecko_trending: c.trending, ...s.facts,
    };
    const tp1 = p.exits.tp1;
    const j = await jevAsk("Dexter robinhood pullback", {
      question: "Dexter is a fast memecoin spot trader, here on Robinhood Chain (an EVM L2; Pons launchpad and Uniswap pools). It only buys hot coins on a PULLBACK: the coin ran, then cooled back to its Bollinger midline on the 15m chart (RSI 30-55, 10%+ below its recent high). Is this pullback a pause before the next leg up, or the start of the dump? Should it buy NOW? The trade: sell 25% at 1.5x, 2x and 3x, trail the rest; stop-loss below; no time limit.",
      exits: p.exits, token: facts, chart: ch, buzz_score: +score.toFixed(2),
      setup: { timeframe: ch.tf, pullback_from_recent_high: ch.drawdown_from_high, bollinger_pctb: +ch.bb_pctb.toFixed(2), vs_midline: ch.bb_mid_dist, rsi14: ch.rsi14, pullback_low: ch.pullback_low_dist, stop: -ch.stop_pct, run_60m: ch.ret_60m, move_15m: ch.ret_15m },
      reference: "A healthy pullback holds higher lows, stays above VWAP or reclaims it, sees selling volume fade, and keeps unique buyers at least matching sellers. A dump looks different: lower lows on rising sell volume, buyers vanishing, the creator or top holders selling. On this chain much of the volume is bots trading with themselves: judge by unique buyers and sellers, not volume.",
    }, { ape: { type: "noul", instructions: `Will this pullback buy reach +${Math.round(tp1 * 100)}% before breaking below its pullback low (stop -${Math.round(ch.stop_pct * 100)}%)?` } }).catch(() => null);
    const pJ = j?.answers.ape?.noul ?? null;
    log({ ev: "decide", symbol, token, p: pJ, bar: p.ape_bar, score, facts, chart: ch });
    if (pJ === null || pJ < p.ape_bar) {
      st.cooldown[token] = now() + 3600;
      continue;
    }
    // PAPER fill: pool price + impact + pool fee + gas
    const px = num(a.base_token_price_usd);
    const feePct = feeOf(a.name);
    const entryPx = px * (1 + imp);
    const qty = (SIZE_USD * (1 - feePct)) / entryPx;
    const pos: Pos = {
      id: `rh:${token.slice(2, 8)}:${now()}`, token, pool: a.address, symbol, opened: now(), cost: SIZE_USD + GAS_USD, qty, qtyLeft: qty, entryPx, feePct,
      realized: 0, lastPx: px, lastValue: SIZE_USD, lastRet: 0, ladderHit: 0, trailHits: 0, misses: 0, why: { p: pJ, score, facts, chart: ch, impact: imp },
    };
    st.cash -= pos.cost;
    st.open.push(pos);
    log({ ev: "open", id: pos.id, symbol, token, pool: a.address, usd: SIZE_USD, p: pJ, impact: +imp.toFixed(4), mcap: Math.round(c.mcap), px });
  }
}

/** What selling `qty` at `px` would bring, net of impact, pool fee and gas. */
const sellUsd = (q: Pos, qty: number, px: number, liq: number) => {
  const gross = qty * px;
  return gross * (1 - impact(gross, liq)) * (1 - q.feePct) - GAS_USD;
};

async function mark(st: State) {
  if (!st.open.length) return;
  const pools = [...new Set(st.open.map((q) => q.pool))];
  const got = new Map<string, { px: number; liq: number }>();
  for (let i = 0; i < pools.length; i += 30) {
    const j = await gt<{ data: GtPool[] }>(`/pools/multi/${pools.slice(i, i + 30).join(",")}`);
    if (!j) return; // GeckoTerminal down or rate-limited: not a reason to sell anything
    for (const p of j.data) got.set(p.attributes.address.toLowerCase(), { px: num(p.attributes.base_token_price_usd), liq: num(p.attributes.reserve_in_usd) });
  }
  for (const q of [...st.open]) {
    const g = got.get(q.pool.toLowerCase());
    if (!g || !(g.px > 0)) {
      if (++q.misses >= NO_PRICE_MARKS) close(st, q, q.lastPx, 0, "no_price_rugged");
      continue;
    }
    q.misses = 0;
    const liq = Math.min(g.liq, num((q.why.facts as { liquidity_usd?: number }).liquidity_usd) || Infinity);
    q.lastPx = g.px;
    q.lastValue = Math.max(0, sellUsd(q, q.qtyLeft, g.px, liq));
    q.lastRet = (q.realized + q.lastValue) / q.cost - 1;
    const multiple = g.px / q.entryPx;
    if (q.ladderHit === 0 && q.lastRet <= -APE_STOP) {
      close(st, q, g.px, liq, "stop_loss");
      continue;
    }
    if (q.ladderHit < LADDER.length && multiple >= LADDER[q.ladderHit][0]) {
      const [lvl, frac] = LADDER[q.ladderHit];
      const sell = Math.min(q.qtyLeft, q.qty * frac);
      const usd = sellUsd(q, sell, g.px, liq);
      q.realized += usd;
      q.qtyLeft -= sell;
      q.ladderHit++;
      q.peakPx = Math.max(q.peakPx ?? 0, g.px);
      log({ ev: "tp", id: q.id, symbol: q.symbol, level: lvl, usd: +usd.toFixed(2), multiple: +multiple.toFixed(3) });
      if (q.qtyLeft <= 0) close(st, q, g.px, liq, "ladder_done");
      continue;
    }
    if (q.ladderHit > 0) {
      q.peakPx = Math.max(q.peakPx ?? g.px, g.px);
      const w = q.peakPx / q.entryPx >= TIGHT_TRAIL_FROM ? TIGHT_TRAIL : TRAIL;
      q.trailHits = g.px <= q.peakPx * (1 - w) ? q.trailHits + 1 : 0;
      if (q.realized + q.lastValue <= q.cost) close(st, q, g.px, liq, "breakeven_stop");
      else if (q.trailHits >= TRAIL_CONFIRM) close(st, q, g.px, liq, "trail_stop");
    }
  }
}

function close(st: State, q: Pos, px: number, liq: number, reason: string) {
  const value = liq > 0 ? Math.max(0, sellUsd(q, q.qtyLeft, px, liq)) : 0;
  const back = q.realized + value;
  q.qtyLeft = 0;
  q.lastValue = 0;
  q.pnl = +(back - q.cost).toFixed(2);
  q.ret = +(back / q.cost - 1).toFixed(4);
  q.closed = now();
  q.exitReason = reason;
  st.cash += back;
  st.open = st.open.filter((x) => x !== q);
  st.closed.push(q);
  st.cooldown[q.token] = now() + (reason === "no_price_rugged" ? 6 * 3600 : REENTRY_MIN * 60);
  log({ ev: "close", id: q.id, symbol: q.symbol, reason, pnl: q.pnl, ret: q.ret, held_min: Math.round((q.closed - q.opened) / 60) });
}

/** The 2-week verdict: Robinhood paper vs Solana live on the same window, by % return per trade (books differ in size). */
export function results(st: State) {
  const stats = (rets: number[]) => {
    const n = rets.length;
    const mean = n ? rets.reduce((a, b) => a + b, 0) / n : 0;
    const sd = n > 1 ? Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
    return { trades: n, win_rate: n ? +(rets.filter((r) => r > 0).length / n).toFixed(2) : null, mean_ret: +mean.toFixed(4), se: n > 1 ? +(sd / Math.sqrt(n)).toFixed(4) : null };
  };
  const rh = stats(st.closed.map((q) => q.ret ?? 0));
  const sol = existsSync(SOL_LIVE) ? (JSON.parse(readFileSync(SOL_LIVE, "utf8")) as { closed: { opened: number; ret?: number; pnl?: number }[] }).closed.filter((q) => q.opened >= st.started) : [];
  const so = stats(sol.map((q) => q.ret ?? 0));
  const rhPnl = st.closed.reduce((a, q) => a + (q.pnl ?? 0), 0);
  const solPnl = sol.reduce((a, q) => a + (q.pnl ?? 0), 0);
  const equity = st.cash + st.open.reduce((a, q) => a + q.lastValue, 0);
  const reasons: Record<string, number> = {};
  for (const q of st.closed) reasons[q.exitReason ?? "?"] = (reasons[q.exitReason ?? "?"] ?? 0) + 1;
  // Go-live gate (agreed 1 Oct): Robinhood beats Solana per trade by more than the noise, and Solana itself is profitable
  const beats = rh.trades >= 20 && rh.mean_ret - so.mean_ret > 2 * Math.hypot(rh.se ?? 0, so.se ?? 0);
  const gate = beats && solPnl > 0;
  return { days: +((now() - st.started) / 86400).toFixed(1), robinhood: { ...rh, pnl_usd: +rhPnl.toFixed(2), book_usd: +equity.toFixed(2), open: st.open.length, exits: reasons }, solana_live: { ...so, pnl_sol: +solPnl.toFixed(3) }, beats_solana: beats, go_live_gate: gate };
}

async function report(st: State) {
  const r = results(st);
  writeFileSync(path.join(DIR, "results.json"), JSON.stringify({ t: now(), ...r }, null, 1));
  const pc = (x: number) => `${x >= 0 ? "+" : ""}${(100 * x).toFixed(1)}%`;
  const wr = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);
  await tgSend(
    `🟢 Robinhood paper: ${r.days}-day results\n` +
      `Robinhood (paper): ${r.robinhood.trades} trades · ${wr(r.robinhood.win_rate)} green · ${pc(r.robinhood.mean_ret)} avg per trade · ${r.robinhood.pnl_usd >= 0 ? "+" : "-"}$${Math.abs(r.robinhood.pnl_usd).toFixed(0)} on $1000 (${r.robinhood.open} still open)\n` +
      `Solana live, same window: ${r.solana_live.trades} trades · ${wr(r.solana_live.win_rate)} green · ${pc(r.solana_live.mean_ret)} avg per trade · ${r.solana_live.pnl_sol >= 0 ? "+" : ""}${r.solana_live.pnl_sol} SOL\n` +
      (r.go_live_gate ? "Verdict: passes the gate (beats Solana beyond noise, Solana profitable). Your call on going live." : `Verdict: does NOT pass the gate (${r.robinhood.trades < 20 ? "fewer than 20 trades" : !r.beats_solana ? "not clearly better than Solana per trade" : "Solana live isn't profitable"}). Stays paper.`),
  );
  log({ ev: "results", ...r });
}

async function main() {
  mkdirSync(DIR, { recursive: true });
  const st = loadState();
  console.log(`dexter robinhood (paper): $${st.cash.toFixed(0)} cash, ${st.open.length} open, ${st.closed.length} closed`);
  let lastScan = 0;
  for (;;) {
    try {
      await mark(st);
      if (Date.now() - lastScan >= SCAN_S * 1000) {
        lastScan = Date.now();
        await scan(st);
      }
      if (!st.reported && now() - st.started >= RESULTS_AFTER_D * 86400) {
        st.reported = now();
        save(st);
        await report(st);
      }
    } catch (e) {
      log({ ev: "error", msg: (e as Error).message.slice(0, 300) });
    }
    save(st);
    await sleep(MARK_S * 1000);
  }
}

if (path.basename(process.argv[1] ?? "") === "robinhood.ts") {
  if (process.argv.includes("results")) console.log(JSON.stringify(results(loadState()), null, 1));
  else main();
}
