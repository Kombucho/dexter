import { writeFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { tokenInfo, gmgnSnapshot, gmgnCohorts, trending } from "../feeds/gmgn";
import { bigMoneyFlow } from "../feeds/gecko";
import { jevAsk } from "../lp/dossier";
import { pools, ohlcv, type Pool } from "../lp/meteora";
import * as I from "../../karma/quant/indicators";

/**
 * DEXTER, PEDRO'S PERSONAL QUANT (Pedro, 2 Oct: "kill the fly.io and the paper bot, dexter will be my personal quant").
 * Nothing runs in the background: every read is on demand, and Jev judges the WHOLE dossier (Pedro: "big money isn't
 * the only signal ... jev needs to evaluate based on everything").
 *
 *   npm run quant -- sweep            GMGN trending (1h/6h/24h) + Meteora's top fee pools → spot and LP calls
 *   npm run quant -- board [n]        GMGN's 1h board as it is (any age, top n=20): spot + LP verdict each
 *   npm run quant -- callers [n]      Karma's top n=10 callers (by graded lower bound) + their pump.fun calls of the
 *                                     last 72h; every called coin gets the spot + LP read
 *   npm run quant -- coin <mint>      one coin, spot and LP
 *
 * SPOT: Pedro's universe only (7d+ old, $300k-20M mcap). The dossier: 4-day 1h chart and 15m momentum (GeckoTerminal),
 *   money from ALL trades (GMGN buy/sell USD per window) and from $500+ trades (Gecko), holder structure, GMGN
 *   smart-money and bundler cohorts. Jev: P(+50% before -35%), P(2x in 24h), buy_now / wait_pullback / avoid.
 * LP: any age (2 Oct: Pedro LP'd HOTBOT, 8h old, for +50% fees+PnL while the spot call said skip: an LP is paid by
 *   volume, not direction). Meteora DLMM pools by fee/TVL; the dossier adds fee/TVL by window, volume trend, base fee,
 *   bin step and the phase. Jev picks the setup from the phase playbook or skip.
 * Output: data/quant/<timestamp>.json plus a table on stdout. Jev costs ~$0.0001 a call (OpenRouter), no Claude API.
 */
const UNIVERSE = { minAgeD: 7, minMcap: 300_000, maxMcap: 20_000_000, minVol24: 100_000 };
const LP_FILTER = "tvl>=20000 && volume_24h>=500000";
const num = (v: unknown) => (v === undefined || v === null || v === "" ? 0 : Number(v) || 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const r3 = (x: number | null | undefined) => (typeof x === "number" ? +x.toFixed(3) : x ?? null);

let geckoNext = 0;
async function gecko<T>(p: string): Promise<T | null> {
  for (let a = 0; a < 4; a++) {
    const wait = geckoNext - Date.now();
    geckoNext = Math.max(geckoNext, Date.now()) + 4000;
    if (wait > 0) await sleep(wait);
    const r = await fetch("https://api.geckoterminal.com/api/v2/networks/solana" + p, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (r?.ok) return (await r.json()) as T;
    await sleep(15_000);
  }
  return null;
}
type C = { t: number; o: number; h: number; l: number; c: number; v: number };
const geckoCandles = async (pool: string, tf: "hour" | "minute", agg: number) =>
  ((((await gecko<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(`/pools/${pool}/ohlcv/${tf}?aggregate=${agg}&limit=100`))?.data?.attributes?.ohlcv_list) ?? [])
    .sort((a, b) => a[0] - b[0]).map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })) as C[]);

function chartRead(h1: C[], m15: C[]) {
  const cl = h1.map((c) => c.c), c15 = m15.map((c) => c.c);
  const ind = I as unknown as Record<string, (...a: unknown[]) => unknown>;
  return {
    candles_1h: h1.length,
    h1: {
      rsi14: r3(I.rsi14(cl)), ema20_vs_ema50: r3(I.emaSpread(cl)), macd_cross: I.macdCross(cl), bb_pos: r3(I.bbPos(cl)),
      drawdown_from_4d_high: r3(ind.drawdownFromHigh(h1) as number), range_pos_4d: r3(ind.rangePos(h1) as number), higher_lows: ind.higherLows(h1),
      volume_z_6h: r3(ind.volumeZ(h1) as number), obv_slope_24h: r3(ind.obvSlope(h1) as number), vwap_dist_24h: r3(ind.vwapDist(h1) as number), atr_pct: r3(ind.atrPct(h1) as number),
      recent_swing_lows: (ind.swingLows(h1) as { low: number }[]).slice(-4).map((x) => +x.low.toPrecision(4)),
    },
    m15: { rsi14: r3(I.rsi14(c15)), bb_pos: r3(I.bbPos(c15)), macd_cross: I.macdCross(c15) },
    hourly_volume_last_12h_usd: h1.slice(-12).map((c) => Math.round(c.v)),
  };
}

async function dexPair(mint: string) {
  const r = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${mint}`).catch(() => null);
  const d = (r?.ok ? await r.json() : []) as { pairAddress: string; dexId: string; priceUsd: string; marketCap?: number; liquidity?: { usd?: number }; volume?: Record<string, number>; priceChange?: Record<string, number> }[];
  return d.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0] ?? null;
}

async function tokenSide(mint: string) {
  const info = (await tokenInfo(mint, "sol", 60)) as unknown as Record<string, any>;
  const pr = info.price ?? {};
  return {
    age_days: +((Date.now() / 1000 - num(info.creation_timestamp || info.open_timestamp)) / 86400).toFixed(2),
    // the token's OWN peak: dev.ath_token_info is the CREATOR's best coin (a launchpad deployer shows its flagship)
    ath_mcap: num(info.ath_price) * num(info.circulating_supply) || null,
    holders: num(info.holder_count),
    money_all_trades: Object.fromEntries(["5m", "1h", "6h", "24h"].map((w) => [w, { buy_usd: Math.round(num(pr[`buy_volume_${w}`])), sell_usd: Math.round(num(pr[`sell_volume_${w}`])), buys: num(pr[`buys_${w}`]), sells: num(pr[`sells_${w}`]) }])),
    holders_structure: await gmgnSnapshot(mint),
  };
}

export async function spotRead(mint: string, symbol = "?") {
  const pair = await dexPair(mint);
  if (!pair) return null;
  const [h1, m15] = [await geckoCandles(pair.pairAddress, "hour", 1), await geckoCandles(pair.pairAddress, "minute", 15)];
  const tok = await tokenSide(mint);
  const dossier = {
    symbol, mint, mcap_usd: pair.marketCap, liquidity_usd: pair.liquidity?.usd, price_change: pair.priceChange, ...tok,
    chart: chartRead(h1, m15), big_money_500usd_6h: await bigMoneyFlow(mint), cohorts_smart_and_bundlers: await gmgnCohorts(mint),
  };
  const j = await jevAsk("Dexter quant spot", {
    question: `Pedro trades Solana memecoins on spot (his usual universe: 7+ days old, $300k-20M mcap; this one is ${tok.age_days} days old, so judge a fresh launch as a fresh launch). Should he open a spot position in ${symbol} NOW? Judge everything together: the 4-day 1h chart (trend, levels, momentum, volume), money from all trades AND from $500+ trades (big holders can split buys across small side wallets, so neither alone is the verdict), holder structure (concentration, bundlers, snipers, dev), and what GMGN's smart-money and bundler cohorts are doing (holding, bought vs sold, exiting).`,
    dossier,
  }, {
    up50: { type: "noul", instructions: "Will the price reach +50% from now before it falls -35% from now?" },
    double24h: { type: "noul", instructions: "Will the price reach 2x from now within the next 24 hours?" },
    verdict: { type: "choice", instructions: "Pedro's best action now.", criteria: { buy_now: "open a spot position now", wait_pullback: "good coin, but wait for a better entry", avoid: "skip it" } },
  }).catch(() => null);
  return { kind: "spot" as const, dossier, jev: j?.answers ?? null, cost: j?.usage?.cost ?? 0 };
}

export async function lpRead(p: Pool) {
  const to = Math.floor(Date.now() / 1000);
  const c5 = await ohlcv(p.address, "5m", to - 6 * 3600, to).catch(() => []);
  const c1h = await ohlcv(p.address, "1h", to - 4 * 86400, to).catch(() => []);
  const h1: C[] = c1h.map((c) => ({ t: c.timestamp, o: c.open, h: c.high, l: c.low, c: c.close, v: c.volume }));
  const m5: C[] = c5.map((c) => ({ t: c.timestamp, o: c.open, h: c.high, l: c.low, c: c.close, v: c.volume }));
  const tok = await tokenSide(p.token_x.address);
  const dossier = {
    pool: p.name, address: p.address, token: p.token_x.symbol, mint: p.token_x.address, mcap_usd: p.token_x.market_cap, tvl_usd: Math.round(p.tvl),
    base_fee_pct: p.pool_config.base_fee_pct, bin_step: p.pool_config.bin_step, dynamic_fee_pct: p.dynamic_fee_pct, pool_age_h: +((to - (p.created_at > 1e12 ? p.created_at / 1000 : p.created_at)) / 3600).toFixed(1),
    fee_tvl_pct: p.fee_tvl_ratio, volume_usd: p.volume, fees_usd: p.fees, ...tok,
    chart_1h_4d: chartRead(h1, []).h1, last_6h_5m: { range_x: m5.length ? +(Math.max(...m5.map((c) => c.h)) / Math.min(...m5.map((c) => c.l))).toFixed(2) : null, volume_first_vs_last_2h_usd: [Math.round(m5.slice(0, 24).reduce((a, c) => a + c.v, 0)), Math.round(m5.slice(-24).reduce((a, c) => a + c.v, 0))] },
  };
  const j = await jevAsk("Dexter quant LP", {
    question: `Should Pedro open a Meteora DLMM LP position in ${p.name} NOW? An LP is paid by volume, not direction: fees accrue while price moves through his bins; he loses when price leaves the range for good (a dump drains a SOL-side position into the token). Judge fee/TVL by window (is the volume holding up or fading?), the base fee, the phase (loading, first pump, pullback, chop after a run, breakout, dump), holder risk (dev, bundlers, concentration) and money flow. Phase playbook: loading → tight two-sided Curve; post-pump pullback with supportive wallets → SOL-only Bid-Ask below; chop after a run → wide two-sided Spot; breakout with volume → token-side above, half size; dump → skip.`,
    dossier,
  }, {
    fees_beat_loss_6h: { type: "noul", instructions: "Over the next 6 hours, will an LP here earn more in fees than it loses to price moves (fees + PnL > 0)?" },
    setup: { type: "choice", instructions: "The best LP setup now.", criteria: { curve_tight: "tight two-sided Curve (loading)", bid_ask_sol_below: "SOL-only Bid-Ask below price (pullback)", spot_wide: "wide two-sided Spot (chop)", token_side_above: "token-side above (breakout), half size", skip: "no LP here now" } },
  }).catch(() => null);
  return { kind: "lp" as const, dossier, jev: j?.answers ?? null, cost: j?.usage?.cost ?? 0 };
}

async function sweep() {
  const boards = new Map<string, Record<string, unknown>>();
  for (const iv of ["1h", "6h", "24h"] as const) for (const t of await trending(iv, 100).catch(() => [])) if (!boards.has(t.address)) boards.set(t.address, t);
  const ageD = (t: Record<string, unknown>) => (Date.now() / 1000 - num(t.open_timestamp || t.creation_timestamp)) / 86400;
  const spot = [...boards.values()].filter((t) => ageD(t) >= UNIVERSE.minAgeD && num(t.market_cap) >= UNIVERSE.minMcap && num(t.market_cap) <= UNIVERSE.maxMcap && !num(t.is_honeypot));
  console.log(`${boards.size} trending coins, ${spot.length} in the spot universe`);
  const lp = (await pools({ sortBy: "fee_tvl_ratio_1h:desc", filterBy: LP_FILTER, pageSize: 100 })).data
    .filter((p) => p.token_y.address === "So11111111111111111111111111111111111111112" && !p.is_blacklisted && p.fee_tvl_ratio["1h"] > 0).slice(0, 15);
  console.log(`${lp.length} Meteora pools with the best fee/TVL in the last hour`);
  const out: Awaited<ReturnType<typeof spotRead | typeof lpRead>>[] = [];
  for (const t of spot) {
    const r = await spotRead(String(t.address), String(t.symbol)).catch((e) => (console.log(`spot ${t.symbol}: ${(e as Error).message}`), null));
    if (r) out.push(r), console.log(`spot ${t.symbol} done`);
  }
  for (const p of lp) {
    const r = await lpRead(p).catch((e) => (console.log(`lp ${p.name}: ${(e as Error).message}`), null));
    if (r) out.push(r), console.log(`lp ${p.name} done`);
  }
  return out;
}

/** The coin's Meteora DLMM pool that pays best now (fee/TVL 24h, at least $10k TVL), if any. */
const bestPool = async (mint: string) =>
  (await pools({ filterBy: `token_x=${mint} && tvl>=10000`, sortBy: "fee_tvl_ratio_24h:desc", pageSize: 3 }).catch(() => ({ data: [] as Pool[] }))).data[0] ?? null;

/** The GMGN board as it is: the top trending coins of the last hour at ANY age, each with a spot and (if it has a
 *  Meteora pool) an LP verdict. Pedro, 2 Oct: "what about the current trending coins on gmgn?" */
async function board(n = 20) {
  const top = (await trending("1h", 100)).filter((t) => !num(t.is_honeypot)).slice(0, n);
  console.log(`top ${top.length} of GMGN's 1h board`);
  const out: Awaited<ReturnType<typeof spotRead | typeof lpRead>>[] = [];
  for (const t of top) {
    const s = await spotRead(String(t.address), String(t.symbol)).catch((e) => (console.log(`spot ${t.symbol}: ${(e as Error).message}`), null));
    if (s) out.push(s);
    const p = await bestPool(String(t.address));
    if (p) { const l = await lpRead(p).catch(() => null); if (l) out.push(l); }
    console.log(`${t.symbol} done${p ? " (+LP)" : ""}`);
  }
  return out;
}

// ---------- Karma callers ----------
const KARMA_DIR = process.env.KARMA_DIR ?? path.join(process.env.HOME ?? "", "Desktop", "03_Code", "Karma");
const PUMP_HEADERS = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36", Origin: "https://pump.fun", Referer: "https://pump.fun/" };
type Caller = { handle: string; wallet: string; karma: number; karma_low: number; grade: string; n: number; two_x_rate: number | null; dump_rate: number | null; rug_rate: number | null };
/** Karma's graded callers, best first by the LOWER bound of the karma interval (n >= 8): a high score on 3 calls is luck. */
export function topCallers(n = 10): Caller[] {
  const out: Caller[] = [];
  for (const f of readdirSync(path.join(KARMA_DIR, "validation"))) {
    if (!f.endsWith(".json")) continue;
    try {
      const j = JSON.parse(readFileSync(path.join(KARMA_DIR, "validation", f), "utf8"));
      const t = j.trust ?? {};
      if ((t.n ?? 0) >= 8) out.push({ handle: j.handle, wallet: j.wallet, karma: t.karma, karma_low: t.karma_low ?? 0, grade: t.grade, n: t.n, two_x_rate: t.opportunity?.two_x_rate ?? null, dump_rate: t.dump_rate_observed ?? null, rug_rate: t.rug_rate_observed ?? null });
    } catch {}
  }
  return out.sort((a, b) => b.karma_low - a.karma_low || b.karma - a.karma).slice(0, n);
}
type Callout = { coinMint: string; marketCap: number; createdAt: number; multiple: number; maxMultiplier: number; thesis?: string };
async function calloutsOf(wallet: string): Promise<Callout[]> {
  await sleep(2000); // pump.fun's Cloudflare bans past ~1,000 requests an hour
  const r = await fetch(`https://frontend-api-v3.pump.fun/callout/list/${wallet}?limit=20&offset=0&sortBy=TIMESTAMP&sortOrder=DESC`, { headers: PUMP_HEADERS, signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!r?.ok) return [];
  return (((await r.json().catch(() => ({}))) as { callouts?: Callout[] }).callouts ?? []);
}
async function callers(n = 10, hours = 72) {
  const top = topCallers(n);
  const calls: (Callout & { caller: string; grade: string; karma: number })[] = [];
  for (const c of top) {
    const cs = (await calloutsOf(c.wallet)).filter((x) => Date.now() - x.createdAt <= hours * 3600_000);
    console.log(`${c.handle} (${c.grade} ${c.karma}, low ${c.karma_low}, n ${c.n}): ${cs.length} calls in ${hours}h`);
    for (const x of cs) calls.push({ ...x, caller: c.handle, grade: c.grade, karma: c.karma });
  }
  const mints = [...new Set(calls.map((c) => c.coinMint))];
  const reads: Awaited<ReturnType<typeof spotRead | typeof lpRead>>[] = [];
  for (const m of mints) {
    const s = await spotRead(m, ((await tokenInfo(m).catch(() => ({}))) as { symbol?: string }).symbol ?? "?").catch(() => null);
    if (s) reads.push(s);
    const p = await bestPool(m);
    if (p) { const l = await lpRead(p).catch(() => null); if (l) reads.push(l); }
    console.log(`read ${m.slice(0, 6)} done`);
  }
  return [{ kind: "callers", top, calls: calls.map(({ thesis, ...c }) => ({ ...c, thesis: (thesis ?? "").slice(0, 200) })) }, ...reads];
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  let out: unknown[] = [];
  if (cmd === "coin" && arg) {
    out = [await spotRead(arg, (await tokenInfo(arg).catch(() => ({ symbol: "?" })) as { symbol?: string }).symbol ?? "?")];
    const lp = await bestPool(arg);
    if (lp) out.push(await lpRead(lp));
  } else if (cmd === "sweep") out = await sweep();
  else if (cmd === "board") out = await board(Number(arg) || 20);
  else if (cmd === "callers") out = await callers(Number(arg) || 10);
  else return console.log("usage: npm run quant -- sweep | board [n] | callers [n] | coin <mint>");
  const dir = path.join(process.cwd(), "data", "quant");
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${new Date().toISOString().slice(0, 16).replace(/:/g, "")}.json`);
  writeFileSync(f, JSON.stringify(out, null, 1));
  const cost = (out as { cost?: number }[]).reduce((a, r) => a + (r?.cost ?? 0), 0);
  console.log(`saved ${f} · Jev $${cost.toFixed(4)}`);
}
if (path.basename(process.argv[1] ?? "") === "read.ts") main();
