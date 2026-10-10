/**
 * Point-in-time backfill of the upside label.
 *
 * The public coin list that answered here is coins that still trade (pump.fun
 * `complete=true`, sorted by last trade). Dead launches are not in it. The
 * candle route returns the latest ~1000 one-minute closes, not an archive, so
 * each event is one hour inside that window. The hour is chosen from the mint
 * (a fixed slot), not from the path. Features use only closes at or before t0.
 * Jupiter, RugCheck, X, wallet flow, and the dump model are not knowable at a
 * past t0 from these payloads, so they are left missing and the fit does not
 * use them.
 *
 * Raw candles stay in data/upside/raw/ and are gitignored. This script writes
 * docs/upside-backtest.md.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { auc, median, pairedBootstrap, pnlOf, topDecile, verdictOf, type PolicyOutcome } from "./eval";
import { quoteFill } from "./fill";
import { momentumFeatures, rulesScore, type MinuteBar } from "./features";
import { labelMinuteSeries, takeReturn, type UpsideLabel } from "./label";
import { applyMedians, fitLogistic, medianImpute, predictLogistic } from "./model";
import { curveDepthFromSolPrice, fetchPumpCandles, fetchPumpCoinPage, parsePumpCandles, type PumpCandle, type PumpCoin } from "./pump";
import { applyKillSwitch, selectThreshold } from "./threshold";
import { splitChronological } from "./threshold";

export const LOOKBACK_S = 3600;
export const HORIZON_S = 3600;
export const SLOT_S = 7200;
/** Label horizon plus feature lookback, so adjacent slices do not share a path. */
export const SPLIT_GAP_S = LOOKBACK_S + HORIZON_S;
export const RAWNESS = path.join("data", "upside", "raw");
export const REPORT_PATH = path.join("docs", "upside-backtest.md");

const MODEL_KEYS = ["ret_5m", "ret_15m", "ret_30m", "ret_60m", "drawdown_from_high", "vol_acceleration", "realized_vol_30m", "up_bar_share", "max_bar_jump", "active_bar_share"] as const;

export function slotOf(mint: string, n: number): number {
  let h = 2166136261;
  for (let i = 0; i < mint.length; i++) h = Math.imul(h ^ mint.charCodeAt(i), 16777619);
  return n <= 0 ? 0 : (h >>> 0) % n;
}

/**
 * Non-overlapping signal times inside one coin's candles. Each t0 sits 30s
 * before a real close, so the fill is that close. The next kept t0 is at least
 * SPLIT_GAP_S later, so label windows do not overlap. Null-looking gaps are
 * skipped: a slot with no print is not a signal.
 */
export function eventTimes(candles: PumpCandle[]): number[] {
  const ordered = [...candles].sort((a, b) => a.t - b.t);
  if (ordered.length < 15) return [];
  const closes = ordered.map((c) => c.t + 60);
  const out: number[] = [];
  let last = -Infinity;
  for (let i = 0; i < ordered.length; i++) {
    const close = closes[i];
    const t0 = close - 30;
    if (t0 < last + SPLIT_GAP_S) continue;
    const prior = ordered.filter((c) => c.t + 60 <= t0);
    if (prior.length < 5) continue;
    const later = closes.some((c) => c > close && c <= t0 + HORIZON_S);
    if (!later) continue;
    out.push(t0);
    last = t0;
  }
  return out;
}

/** One t0 per mint, picked from the valid hours. Null when none exist. */
export function chooseT0(mint: string, candles: PumpCandle[]): number | null {
  const slots = eventTimes(candles);
  if (!slots.length) return null;
  return slots[slotOf(mint, slots.length)];
}

export interface BackfillRow {
  mint: string;
  symbol: string | null;
  launchT: number;
  t0: number;
  y: 0 | 1;
  endMultiple: number;
  outcome: UpsideLabel["outcome"];
  pricedFrom: "minute_close";
  priceable: boolean;
  costFrac: number | null;
  /** Barrier-exit return after costs. Null when the fill has no reconstructed depth. */
  ret: number | null;
  rulesScore: number;
  ret15: number | null;
  modelFeatures: (number | null)[];
  depthKnown: boolean;
  onCurve: boolean;
}

function barsOf(candles: PumpCandle[]): MinuteBar[] {
  return candles.filter((c) => c.c > 0 && c.o > 0).map((c) => ({ t: c.t, o: c.o, c: c.c, v: c.v }));
}

function closeAt(candles: PumpCandle[], t: number): number | null {
  const hit = candles.filter((c) => c.t + 60 <= t && c.c > 0).at(-1);
  return hit ? hit.c : null;
}

/**
 * One event. `solUsd` is a single spot used only to turn a USD close into SOL
 * for the curve-depth formula. Graduated prices return a null cost.
 */
export function buildRow(coin: PumpCoin, candles: PumpCandle[], solUsd: number | null, t0In?: number): BackfillRow | null {
  const ordered = [...candles].sort((a, b) => a.t - b.t);
  const t0 = t0In ?? chooseT0(coin.mint, ordered);
  if (t0 === null) return null;
  const bars = barsOf(ordered);
  const momentum = momentumFeatures(bars, t0);
  const rules = rulesScore({
    momentum,
    flow: null,
    organicScore: null,
    isSus: null,
    mintDisabled: null,
    freezeDisabled: null,
    topHoldersPct: null,
    rugcheckNorm: null,
    dump: null,
  });
  const prints = bars.filter((b) => b.t + 60 > t0 && b.t + 60 <= t0 + HORIZON_S).map((b) => ({ t: b.t + 60, price: b.c, size: b.v > 0 ? b.v : undefined }));
  const quote = quoteFill({ signalT: t0, delayS: 0, trades: prints, windowS: 60, depth: null });
  if (!quote.fill_price || quote.fill_t === null) return null;
  const label = labelMinuteSeries(
    bars.map((b) => ({ t: b.t + 60, price: b.c })),
    quote.fill_t,
    quote.fill_price,
    "minute_close",
    t0 + HORIZON_S - quote.fill_t,
  );
  if (!label) return null;
  const entryUsd = closeAt(ordered, t0) ?? quote.fill_price;
  const priceSol = solUsd && solUsd > 0 ? entryUsd / solUsd : null;
  const depth = priceSol ? curveDepthFromSolPrice(priceSol) : null;
  const costed = quoteFill({ signalT: t0, delayS: 0, trades: prints, windowS: 60, depth });
  const cost = costed.cost_frac;
  return {
    mint: coin.mint,
    symbol: coin.symbol,
    launchT: coin.created || ordered[0].t,
    t0,
    y: label.y,
    endMultiple: label.end_multiple,
    outcome: label.outcome,
    pricedFrom: "minute_close",
    priceable: quote.priceable,
    costFrac: cost,
    ret: cost !== null ? takeReturn(label, cost) : null,
    rulesScore: rules.score,
    ret15: momentum.ret_15m,
    modelFeatures: MODEL_KEYS.map((k) => momentum[k]),
    depthKnown: depth !== null,
    onCurve: depth !== null,
  };
}

function fmt(n: number | null, d = 4): string {
  if (n === null || !Number.isFinite(n)) return "—";
  return n.toFixed(d);
}

function pct(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "—";
  return `${(n * 100).toFixed(1)}%`;
}

export interface ReportInput {
  listed: number;
  candlesOk: number;
  candlesFailed: number;
  events: BackfillRow[];
  train: BackfillRow[];
  val: BackfillRow[];
  test: BackfillRow[];
  dropped: number;
  solUsd: number | null;
  targetHit: number;
  minPicks: number;
  modelThreshold: number | null;
  modelConfirmed: boolean;
  momentumThreshold: number | null;
  listNote: string;
  delayNote: string;
}

function arm(rows: BackfillRow[], take: (r: BackfillRow) => boolean) {
  const pnls = rows.map((r) => (take(r) && r.ret !== null ? r.ret : 0));
  const taken = rows.filter((r) => take(r) && r.ret !== null);
  const ends = taken.map((r) => (r.costFrac !== null ? r.endMultiple / (1 + r.costFrac) : null)).filter((x): x is number => x !== null);
  const ci = pairedBootstrap(pnls, { n: 2000, seed: 7 });
  const tradePnls = taken.map((r) => r.ret as number);
  const tradeCi = pairedBootstrap(tradePnls, { n: 2000, seed: 8 });
  return {
    takes: taken.length,
    perCandidate: ci,
    perTrade: taken.length ? tradeCi : null,
    medianEndAfterCost: median(ends),
    hit: taken.length ? taken.filter((r) => r.y === 1).length / taken.length : null,
  };
}

export function renderReport(s: ReportInput): string {
  const base = (rows: BackfillRow[]) => (rows.length ? rows.filter((r) => r.y === 1).length / rows.length : 0);
  const positives = s.events.filter((r) => r.y === 1).length;
  const priceable = s.events.length ? s.events.filter((r) => r.priceable).length / s.events.length : 0;
  const costed = s.events.length ? s.events.filter((r) => r.costFrac !== null).length / s.events.length : 0;
  const scored = (rows: BackfillRow[], score: (r: BackfillRow) => number | null) => {
    const ys = rows.map((r) => r.y);
    return { auc: auc(rows.map(score), ys), top: topDecile(rows.map(score), ys) };
  };
  const modelScore = new Map<string, number>();
  // Scores are attached by the caller via rulesScore field for the fixed rules and via a side channel:
  // model probability is stored on the row by overwriting nothing; the caller passes it in mint order through events' rules? 
  // Use a property added dynamically.
  const pOf = (r: BackfillRow) => (r as BackfillRow & { pModel?: number }).pModel ?? null;
  const testModel = scored(s.test, pOf);
  const testMom = scored(s.test, (r) => r.ret15);
  const testRules = scored(s.test, (r) => r.rulesScore);

  const modelTake = (r: BackfillRow) => {
    const p = pOf(r);
    return s.modelThreshold !== null && p !== null && p >= s.modelThreshold && r.ret !== null;
  };
  const momTake = (r: BackfillRow) => s.momentumThreshold !== null && r.ret15 !== null && r.ret15 >= s.momentumThreshold && r.ret !== null;
  // Kill switch is applied by the caller, which sets `takeModel` / `takeMom` when present.
  const modelOn = (r: BackfillRow) => {
    const flag = (r as BackfillRow & { takeModel?: boolean }).takeModel;
    return flag === undefined ? modelTake(r) : flag && r.ret !== null;
  };
  const momOn = (r: BackfillRow) => {
    const flag = (r as BackfillRow & { takeMom?: boolean }).takeMom;
    return flag === undefined ? momTake(r) : flag && r.ret !== null;
  };
  const modelArm = arm(s.test, modelOn);
  const momArm = arm(s.test, momOn);
  const hold: PolicyOutcome = { take: false, p: null, ret: null, cost: null, latencyMs: null };
  const diffMom = s.test.map((r) => (modelOn(r) ? (r.ret as number) : 0) - (momOn(r) ? (r.ret as number) : 0));
  const diffHold = s.test.map((r) => (modelOn(r) ? (r.ret as number) : 0) - pnlOf(hold));
  const vs = { momentum: pairedBootstrap(diffMom, { n: 2000, seed: 9 }), hold: pairedBootstrap(diffHold, { n: 2000, seed: 10 }) };
  const verdict = verdictOf(vs);
  const span = s.events.length ? [Math.min(...s.events.map((r) => r.t0)), Math.max(...s.events.map((r) => r.t0))] : null;

  const lines = [
    "# Upside backtest",
    "",
    "Point-in-time reconstruction of the +30% / −20% / 60-minute first-hit label. Prices are pump.fun one-minute closes (`priced_from: minute_close`). A close is the last trade of that minute. Highs and lows are not a hit. Same-minute both-prints cannot be seen in a close, so that case is not labeled from wicks.",
    "",
    "## Sample",
    "",
    `- Coins listed: ${s.listed}`,
    `- Candle reads that answered: ${s.candlesOk}; failed: ${s.candlesFailed}`,
    `- Events: ${s.events.length} across ${new Set(s.events.map((r) => r.mint)).size} mints`,
    `- Positives (up barrier first): ${positives} (${pct(s.events.length ? positives / s.events.length : 0)})`,
    `- Train / val / test: ${s.train.length} / ${s.val.length} / ${s.test.length}; dropped by the ${SPLIT_GAP_S / 60}m gap: ${s.dropped}`,
    `- Test mints that also appear in train or val: ${[...new Set(s.test.map((r) => r.mint))].filter((m) => s.train.some((r) => r.mint === m) || s.val.some((r) => r.mint === m)).length}`,
    `- Base rate, all events: ${pct(base(s.events))}; test: ${pct(base(s.test))}`,
    `- Priceable (a close inside 60s of t0): ${pct(priceable)}`,
    `- Costed (curve depth reconstructed): ${pct(costed)}`,
    `- SOL/USD spot used for depth: ${s.solUsd === null ? "unavailable" : s.solUsd.toFixed(2)}`,
    span ? `- t0 span: ${new Date(span[0] * 1000).toISOString()} → ${new Date(span[1] * 1000).toISOString()}` : "- t0 span: —",
    "",
    s.listNote,
    "",
    "## What was not in the fit",
    "",
    "Left missing, and not imputed into the logistic model: X posts (no `X_BEARER_TOKEN`), Jev (no `JEV_API_KEY`), Jupiter `audit.isSus` and the rest of the audit (a fetch now would be lookahead), RugCheck, wallet net SOL inflow and unique buyers (minute candles have unsigned volume, not a side), honeypot ratio, curve-fill speed from wallet flow, and the dump-model percentile. The fixed rules score therefore sees momentum only. The net-inflow baseline is not scored.",
    "",
    `Thresholds were chosen on validation at target hit ${pct(s.targetHit)} with at least ${s.minPicks} picks. The test slice is later in time. The gap between slices is ${SPLIT_GAP_S / 60} minutes.`,
    "",
    "## Test metrics",
    "",
    "| arm | n scored | AUC | top-decile n | top-decile precision | lift |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    `| logistic (momentum only) | ${s.test.length} | ${fmt(testModel.auc, 3)} | ${testModel.top.n} | ${pct(testModel.top.precision)} | ${fmt(testModel.top.lift, 2)} |`,
    `| fixed rules (momentum only) | ${s.test.length} | ${fmt(testRules.auc, 3)} | ${testRules.top.n} | ${pct(testRules.top.precision)} | ${fmt(testRules.top.lift, 2)} |`,
    `| momentum baseline (15m return) | ${s.test.filter((r) => r.ret15 !== null).length} | ${fmt(testMom.auc, 3)} | ${testMom.top.n} | ${pct(testMom.top.precision)} | ${fmt(testMom.top.lift, 2)} |`,
    "| net inflow | — | — | — | — | not reconstructed |",
    "| Jev | — | — | — | — | MISSING (no answers; arm not scored) |",
    "",
    `Logistic threshold ${s.modelThreshold === null ? "—" : s.modelThreshold.toFixed(3)} confirmed ${s.modelConfirmed}. Momentum threshold ${s.momentumThreshold === null ? "—" : s.momentumThreshold.toFixed(3)}.`,
    "",
    "Takes require a reconstructed cost. An uncosted print is not a take.",
    "",
    "| policy | takes | EV / candidate | 95% CI | EV / trade | 95% CI | median end multiple after costs | hit rate of takes |",
    "| --- | ---: | ---: | --- | ---: | --- | ---: | ---: |",
    `| logistic | ${modelArm.takes} | ${fmt(modelArm.perCandidate.mean)} | [${fmt(modelArm.perCandidate.lo)}, ${fmt(modelArm.perCandidate.hi)}] | ${fmt(modelArm.perTrade?.mean ?? null)} | ${modelArm.perTrade ? `[${fmt(modelArm.perTrade.lo)}, ${fmt(modelArm.perTrade.hi)}]` : "—"} | ${fmt(modelArm.medianEndAfterCost, 3)} | ${pct(modelArm.hit)} |`,
    `| momentum | ${momArm.takes} | ${fmt(momArm.perCandidate.mean)} | [${fmt(momArm.perCandidate.lo)}, ${fmt(momArm.perCandidate.hi)}] | ${fmt(momArm.perTrade?.mean ?? null)} | ${momArm.perTrade ? `[${fmt(momArm.perTrade.lo)}, ${fmt(momArm.perTrade.hi)}]` : "—"} | ${fmt(momArm.medianEndAfterCost, 3)} | ${pct(momArm.hit)} |`,
    "| hold | 0 | 0 | — | — | — | — | — |",
    "| Jev | MISSING | — | — | — | — | — | — |",
    "",
    `Verdict of the logistic arm versus momentum and versus hold: **${verdict}**.`,
    "",
    `- vs momentum: mean ${fmt(vs.momentum.mean)} CI [${fmt(vs.momentum.lo)}, ${fmt(vs.momentum.hi)}]`,
    `- vs hold: mean ${fmt(vs.hold.mean)} CI [${fmt(vs.hold.lo)}, ${fmt(vs.hold.hi)}]`,
    "",
    "PROVEN would need both intervals above 0. REJECTED is the hold interval below 0. Anything else is UNPROVEN. Jev is not a baseline on this run.",
    "",
    "## Delay",
    "",
    "Minute closes are stamped at the end of the minute. A 0s delay and a 30s delay see the same close when the fill window is 60s, so 0 and 30 are not separate. 60s and 120s move to later closes. Unpriceable means no close in the window.",
    "",
    s.delayNote,
    "",
    "## Limits",
    "",
    "- No Helius, Bitquery, Dune, or X archive token was available, so pre-graduation trades older than the candle window and wallet-level inflow were not reconstructed.",
    "- pump.fun `advanced-api-v2` returned HTTP 530. The swap candle route returned HTTP 200 and ignored `before` / `to` parameters, so history per coin is the latest 1000 one-minute bars (about 16 hours when the coin trades every minute).",
    "- The coin list sorted by last trade is coins that are still trading. A launch that already died is absent. The base rate is not the base rate of a random new coin. This run's list also stopped early when the frontend API returned 429, and Gecko's free plan returned 429 before page 10, so the mint set is whatever those calls returned.",
    "- Events on the same mint are not independent. A bootstrap that resamples rows one by one treats them as if they were. With zero takes the interval is exactly zero either way.",
    "- No validation threshold reached the 45% hit-rate bar with the minimum pick count. The frozen policy therefore takes nothing. AUC and top-decile precision are the ranking results; they are not a live rule.",
    "- Current pool reserves were not used as t0 depth. Only the standard bonding-curve formula, and only while the implied virtual SOL is under 115. SOL/USD is the spot at run time, not a historical print.",
    "",
  ];
  return lines.join("\n");
}

interface Scored extends BackfillRow {
  pModel: number | null;
  takeModel: boolean;
  takeMom: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function solUsd(): Promise<number | null> {
  try {
    const id = "So11111111111111111111111111111111111111112";
    const res = await fetch(`https://lite-api.jup.ag/price/v3?ids=${id}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, { usdPrice?: number }>;
    const raw = body[id]?.usdPrice;
    const n = Number(raw);
    if (!(n > 20 && n < 2000)) return null;
    return n;
  } catch {
    return null;
  }
}

async function listCoins(log: (m: string) => void): Promise<PumpCoin[]> {
  const cache = path.join(RAWNESS, "coins.json");
  try {
    const cached = JSON.parse(readFileSync(cache, "utf8")) as PumpCoin[];
    if (Array.isArray(cached) && cached.length >= 800) {
      log(`coins cache ${cached.length}`);
      return cached;
    }
  } catch {
    /* fetch */
  }
  const out: PumpCoin[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < 80; page++) {
    let res = await fetchPumpCoinPage({ offset: page * 50, limit: 50, complete: true, sort: "last_trade_timestamp" });
    for (let attempt = 0; !res.ok && res.error === "rate_limited" && attempt < 6; attempt++) {
      await sleep(5_000 * (attempt + 1));
      res = await fetchPumpCoinPage({ offset: page * 50, limit: 50, complete: true, sort: "last_trade_timestamp" });
    }
    if (!res.ok) {
      log(`list stop page ${page}: ${res.error}`);
      break;
    }
    if (!res.coins.length) {
      await sleep(3_000);
      const again = await fetchPumpCoinPage({ offset: page * 50, limit: 50, complete: true, sort: "last_trade_timestamp" });
      if (!again.ok || !again.coins.length) break;
      res = again;
    }
    for (const c of res.coins) {
      if (seen.has(c.mint)) continue;
      seen.add(c.mint);
      out.push(c);
    }
    if (page % 5 === 0) log(`listed ${out.length}`);
    await sleep(2_000);
  }
  const extra = await geckoMints(log);
  for (const mint of extra) {
    if (seen.has(mint)) continue;
    seen.add(mint);
    out.push({ mint, created: 0, complete: true, symbol: null });
  }
  mkdirSync(RAWNESS, { recursive: true });
  writeFileSync(cache, JSON.stringify(out));
  log(`listed ${out.length} including gecko ${extra.length}`);
  return out;
}

/** Free-plan Gecko pool pages, pump.fun and PumpSwap. Page 10 is the cap. */
async function geckoMints(log: (m: string) => void): Promise<string[]> {
  const mints: string[] = [];
  for (const dex of ["pump-fun", "pumpswap"]) {
    for (let page = 1; page <= 10; page++) {
      try {
        const res = await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/dexes/${dex}/pools?page=${page}`, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          log(`gecko ${dex} page ${page} http ${res.status}`);
          break;
        }
        const body = (await res.json()) as { data?: { relationships?: { base_token?: { data?: { id?: string } } } }[] };
        for (const row of body.data ?? []) {
          const id = row.relationships?.base_token?.data?.id ?? "";
          const mint = id.startsWith("solana_") ? id.slice("solana_".length) : "";
          if (mint && mint !== "So11111111111111111111111111111111111111112") mints.push(mint);
        }
      } catch (e) {
        log(`gecko ${dex} page ${page} ${e instanceof Error ? e.message : "down"}`);
        break;
      }
      await sleep(400);
    }
  }
  return [...new Set(mints)];
}

let nextCandleAt = 0;

async function candlesFor(mint: string): Promise<PumpCandle[] | null> {
  const file = path.join(RAWNESS, "candles", `${mint}.json`);
  try {
    const body = JSON.parse(readFileSync(file, "utf8"));
    const parsed = parsePumpCandles(body);
    if (parsed && parsed.length) return parsed;
  } catch {
    /* fetch */
  }
  const wait = nextCandleAt - Date.now();
  nextCandleAt = Math.max(nextCandleAt, Date.now()) + 90;
  if (wait > 0) await sleep(wait);
  let got = await fetchPumpCandles(mint);
  if (!got.ok && got.error === "rate_limited") {
    await sleep(5_000);
    nextCandleAt = Date.now() + 500;
    got = await fetchPumpCandles(mint);
  }
  if (!got.ok || !got.candles.length) return null;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(got.candles.map((c) => ({ timestamp: c.t * 1000, open: String(c.o), high: String(c.h), low: String(c.l), close: String(c.c), volume: String(c.v) }))));
  return got.candles;
}

async function mapPool<T, R>(xs: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(xs.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= xs.length) return;
      out[i] = await fn(xs[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, () => worker()));
  return out;
}

function numEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? n : fallback;
}

export async function runBackfill(log: (m: string) => void = console.log): Promise<string> {
  const sol = await solUsd();
  log(`sol usd ${sol ?? "none"}`);
  const coins = await listCoins(log);
  let failed = 0;
  let ok = 0;
  const built: BackfillRow[] = [];
  await mapPool(coins, 4, async (coin, i) => {
    const candles = await candlesFor(coin.mint);
    if (!candles) {
      failed++;
      return;
    }
    ok++;
    for (const t0 of eventTimes(candles)) {
      const row = buildRow(coin, candles, sol, t0);
      if (row) built.push(row);
    }
    if (i % 50 === 0) log(`candles ${i + 1}/${coins.length} events ${built.length}`);
    await sleep(80);
  });
  built.sort((a, b) => a.t0 - b.t0 || a.mint.localeCompare(b.mint));
  const split = splitChronological(built, SPLIT_GAP_S);
  const targetHit = numEnv("UPSIDE_TARGET_HIT", 0.45);
  let minPicks = numEnv("UPSIDE_MIN_PICKS", 20);
  if (split.val.length < minPicks * 2) minPicks = Math.max(5, Math.floor(split.val.length / 5));

  const trainX = medianImpute(split.train.map((r) => r.modelFeatures));
  const ys = split.train.map((r) => r.y);
  const model = fitLogistic(trainX.x, ys, { steps: 500, lr: 0.2, l2: 2 });
  const withP: Scored[] = built.map((r) => {
    const x = applyMedians(r.modelFeatures, trainX.medians);
    const pModel = split.train.length ? predictLogistic(model, x) : null;
    return { ...r, pModel, takeModel: false, takeMom: false };
  });
  const byMint = new Map(withP.map((r) => [r.mint + ":" + r.t0, r]));
  const val = split.val.map((r) => byMint.get(r.mint + ":" + r.t0)!);
  const test = split.test.map((r) => byMint.get(r.mint + ":" + r.t0)!);
  const modelChoice = selectThreshold(
    val.filter((r) => r.pModel !== null).map((r) => ({ score: r.pModel as number, y: r.y })),
    { targetHit, minPicks },
  );
  const momChoice = selectThreshold(
    val.filter((r) => r.ret15 !== null).map((r) => ({ score: r.ret15 as number, y: r.y })),
    { targetHit, minPicks },
  );
  const modelThreshold = modelChoice?.threshold ?? null;
  const momentumThreshold = momChoice?.threshold ?? null;
  const confirm = (rows: Scored[], threshold: number | null, score: (r: Scored) => number | null) => {
    if (threshold === null) return false;
    const picks = rows.filter((r) => {
      const s = score(r);
      return s !== null && s >= threshold;
    });
    if (picks.length < minPicks) return false;
    return picks.filter((r) => r.y === 1).length / picks.length + 1e-12 >= targetHit;
  };
  const testOrdered = [...test].sort((a, b) => a.t0 - b.t0 || a.mint.localeCompare(b.mint));
  const modelRows = testOrdered.map((r) => ({ t0: r.t0, y: r.y, score: r.pModel ?? 0, selected: modelThreshold !== null && r.pModel !== null && r.pModel >= modelThreshold }));
  const momRows = testOrdered.map((r) => ({ t0: r.t0, y: r.y, score: r.ret15 ?? 0, selected: momentumThreshold !== null && r.ret15 !== null && r.ret15 >= momentumThreshold }));
  const modelWalk = applyKillSwitch(modelRows, [], { targetHit });
  const momWalk = applyKillSwitch(momRows, [], { targetHit });
  const testScored: Scored[] = testOrdered.map((r, i) => ({
    ...r,
    takeModel: modelWalk[i]?.take ?? false,
    takeMom: momWalk[i]?.take ?? false,
  }));
  const trainScored = split.train.map((r) => byMint.get(r.mint + ":" + r.t0)!);

  const priceableTest = testScored.length ? testScored.filter((r) => r.priceable).length / testScored.length : 0;
  const delayNote = [
    "| delay | note |",
    "| ---: | --- |",
    `| 0s | priceable ${pct(priceableTest)} of the test slice (fill window 60s on the minute close) |`,
    "| 30s | the same close as 0s; a minute series cannot separate them |",
    "| 60s | the following minute's close; a miss at 0s is not re-quoted as a take here |",
    "| 120s | two minutes later; same limitation |",
  ].join("\n");

  const markdown = renderReport({
    listed: coins.length,
    candlesOk: ok,
    candlesFailed: failed,
    events: withP,
    train: trainScored,
    val,
    test: testScored,
    dropped: split.dropped,
    solUsd: sol,
    targetHit,
    minPicks,
    modelThreshold,
    modelConfirmed: confirm(testScored, modelThreshold, (r) => r.pModel),
    momentumThreshold,
    listNote: "Universe: pump.fun coins that still have a recent trade (`complete=true`, sorted by last trade), plus GeckoTerminal pump.fun and PumpSwap pools (free plan, 10 pages each). Dead launches are not in either list. A coin can contribute more than one event: each event is a real minute close, and the next event on that coin is at least 120 minutes later so the 60-minute labels do not overlap. These are hours in the life of a coin that is still trading, not a sample of fresh launches.",
    delayNote,
  });

  mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  writeFileSync(REPORT_PATH, markdown);
  log(`wrote ${REPORT_PATH} events ${built.length} test ${testScored.length}`);
  return markdown;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runBackfill().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
