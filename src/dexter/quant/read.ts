import { writeFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { ACT, FLOOR, LEARN, MIN_TRADE_MCAP, avoided, belowFloor, floorWhy, inJudge, trustOf } from "./floor";
import path from "node:path";
import { tokenInfo, gmgnSnapshot, gmgnCohorts, trending, trenches, signals, security, holders, tape, kline, type Candle } from "../feeds/gmgn";
import { bigMoneyFlow, get as gecko } from "../feeds/gecko";
import { jevAsk } from "../lp/dossier";
import { pools, ohlcv, type Pool } from "../lp/meteora";
import { labelFunder, type Funder } from "../feeds/funders";
import { bundleTokens, knownBundlersInTop, launchForensics } from "../feeds/isitbundled";
import { devCashflow } from "../feeds/devflow";
import { pumpSocial } from "../feeds/pumpSocial";
import { karmaChart, karmaMarket, karmaNow } from "../feeds/karmaNow";
import * as I from "../../karma/quant/indicators";
import { MAJOR_MINTS } from "../../karma/constants";
import { writeDexreadOutcomes, writeGmgnTags } from "../feeds/karmaFacts";
import { STABLES } from "../../karma/sources/onchain-trades";

/**
 * DEXTER, PEDRO'S PERSONAL QUANT (Pedro, 2 Oct: "kill the fly.io and the paper bot, dexter will be my personal quant").
 * Nothing runs in the background: every read is on demand, and Jev judges the WHOLE dossier (Pedro: "big money isn't
 * the only signal ... jev needs to evaluate based on everything").
 *
 *   npm run quant -- sweep            GMGN trending (1m/5m/1h) coins in the universe + Meteora's top fee pools
 *   npm run quant -- board [n]        GMGN's 1h board as it is (any age, top n=20): spot + LP verdict each
 *   npm run quant -- callers [n]      Karma's top n=10 callers (by graded lower bound) + their pump.fun calls of the
 *                                     last 72h; every called coin gets the spot + LP read
 *   npm run quant -- coin <mint>      one coin, spot and LP
 *   npm run quant -- top [n]          the sweep's universe only: top n=50 by 1h volume, rug reads, no LP
 *   npm run quant -- score            score every rug read whose hour is over + the calibration so far (sweep runs it first)
 *   npm run quant -- rank [file]     the ranked list on a saved sweep: Karma re-run, market gate, Jev on holds/accumulation/data quality
 *   npm run quant -- held             900+ holders, within 60% of the ATH, held after a pullback (GMGN + Gecko charts);
 *                                     scores the earlier lists 24h on for upside first
 *
 * SPOT (Pedro, 3 Oct: "my universe has changed, it's like 1 hour coins with at least 200k mcap and also the question
 *   is: will this rug in 1 hour?"; then: "my universe is at least 1 hour old, not less than"). Universe: launched >= 1h
 *   ago, mcap >= $200k (17 Oct: $5M hard floor, floor.ts). The question since 5 Oct: P(the price drops DROP.drop below the price now within DROP.horizonMin);
 *   the rug (RUG.drop) is asked and scored beside it. Every screened coin is scored, and each sweep prints the track record:
 *   base rates, Jev's ranking skill, and each instrument's coin-weighted AUC against the drop (data/quant/track.json).
 *   The dossier is built for that horizon: 1m and 5m candles (GeckoTerminal), money from all trades per 1m/5m/1h
 *   window with the average trade size (bot churn reads as thousands of $3 swaps), $500+ trades (Gecko), holder
 *   structure, dev status (still holding, sold out, serial launcher), GMGN's own rug flags, smart-money and bundler
 *   cohorts. The 2 Oct 7d+ reads had Jev ~2x overconfident (said 26% for a 12% event): score these before trusting them.
 * LP: any age (2 Oct: Pedro LP'd HOTBOT, 8h old, for +50% fees+PnL while the spot call said skip: an LP is paid by
 *   volume, not direction). Meteora DLMM pools by fee/TVL; the dossier adds fee/TVL by window, volume trend, base fee,
 *   bin step and the phase. Jev picks the setup from the phase playbook or skip.
 * Output: data/quant/<timestamp>.json plus a table on stdout. Jev costs ~$0.0001 a call (OpenRouter), no Claude API.
 */
const UNIVERSE = { minAgeH: ACT.minAgeH, minMcap: MIN_TRADE_MCAP };
const KARMA_TOP = 20, KARMA_BUYS_H = 12; // Pedro, 23 Oct: the callers' own on-chain buys of the last 12 hours (was pump.fun calls of the last 2h)
/** Deep dives per sweep: the top DEEP of the screen by 1h volume, plus every Karma-called coin (GMGN, pump.fun and Jev
 *  are the slow, rate-limited sources: 3-min reads and bans when all 50 coins got them, 4 Oct). */
const DEEP = 15;
/** What counts as a rug: the price falls 70% below the price at read time at any point within the next 60 minutes.
 *  A 35% wick is ordinary on a 1h-old coin; -70% within the hour is the dev/insider exit Pedro is asking about. */
const RUG = { drop: 0.7, horizonMin: 60 };
/** THE QUESTION since 5 Oct (Pedro: "adjust this in a way that using all of my instruments actually becomes an edge"):
 *  a 30% DROP within the hour. Inside the universe the 70% rug happened 0 times in 53 reads (36 coins), so nothing could
 *  show skill against it; a 30% drop happened in 11 (21%), and it is the loss a position actually takes. The rug stays
 *  as a second flag, scored too. */
const DROP = { drop: 0.3, horizonMin: 60 };
/** Jev's number gets a fitted calibration only once this many DISTINCT coins have dropped (a coin read in 5 sweeps is
 *  one coin, and 6 of the first 11 drops came from one evening's sweep). */
const CALIB_MIN_POS_COINS = 30;
/** A mcap this many times its liquidity is a printed number, not a market (4-5 Oct: GOIF, UDR, WOTF, DOTF, SARP at
 *  $230-535M on $1.4-2.1M of liquidity, 160-250x; the largest real coin read, MASK, sits at 62x). They scored as easy
 *  "held" reads and flattered every instrument. */
const MAX_MCAP_TO_LIQ = 120;
/** A ratcheted or printed market: thousands of buys an hour against a handful of sells (4 Oct: GOIF, UDR, WOTF, DOTF,
 *  ~3,300 buys vs ~60 sells), or a mcap far past its liquidity. Out of the universe: not read, not scored. A quiet hour
 *  is NOT a fake market (5 Oct: a "mcap 2000x its hourly volume" gate dropped STONK, MASK, ANSEM, USELESS, ZCAT, calm
 *  coins, and tilted the universe toward volatile ones): that rule only keeps them out of the deep dives. */
function fakeMarket(x: { mcap?: number; liq?: number; vol1h?: number; buys1h?: number; sells1h?: number }) {
  const mcap = num(x.mcap), liq = num(x.liq);
  if (num(x.buys1h) >= 500 && num(x.sells1h) < num(x.buys1h) * 0.05) return "farmed buys";
  if (liq > 0 && mcap > MAX_MCAP_TO_LIQ * liq) return `mcap ${Math.round(mcap / liq)}x its liquidity`;
  return null;
}
const LP_FILTER = "tvl>=20000 && volume_24h>=500000";
const num = (v: unknown) => (v === undefined || v === null || v === "" ? 0 : Number(v) || 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const r3 = (x: number | null | undefined) => (typeof x === "number" ? +x.toFixed(3) : x ?? null);

type C = { t: number; o: number; h: number; l: number; c: number; v: number };
/** Gecko candles (kept for ad-hoc use; reads take GMGN's: Gecko's free tier is the bottleneck, 3 Oct). */
const geckoCandles = async (pool: string, tf: "hour" | "minute", agg: number, mint: string) =>
  ((((await gecko<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(`/pools/${pool}/ohlcv/${tf}?aggregate=${agg}&limit=100&token=${mint}`))?.data?.attributes?.ohlcv_list) ?? [])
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

type Pair = { pairAddress: string; dexId: string; priceUsd: string; marketCap?: number; liquidity?: { usd?: number }; volume?: Record<string, number>; priceChange?: Record<string, number>; source?: string };
let dexNext = 0;
/** The coin's deepest pair. DexScreener first (paced, one retry: 3 Oct, a throttled DexScreener read as "$0, no
 *  pair" and silently dropped 40 of 50 coins), then GMGN's own biggest pool, price and supply as the fallback. */
export async function dexPair(mint: string, chain = "solana"): Promise<Pair | null> {
  for (let a = 0; a < 4; a++) { // 2 Nov: 2 tries lost 14 of 17 deep-dive coins in one DexScreener blip, GMGN fallback missed too
    const wait = dexNext - Date.now();
    dexNext = Math.max(dexNext, Date.now()) + 400;
    if (wait > 0) await sleep(wait);
    const r = await fetch(`https://api.dexscreener.com/tokens/v1/${chain}/${mint}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (r?.ok) {
      const d = ((await r.json().catch(() => [])) ?? []) as Pair[];
      const best = d.sort((x, y) => (y.liquidity?.usd ?? 0) - (x.liquidity?.usd ?? 0))[0];
      if (best) return { ...best, source: "dexscreener" };
      break; // DexScreener answered and doesn't know the coin
    }
    dexNext = Math.max(dexNext, Date.now() + 2_000 * 2 ** a); // short retries (2/4/8 s), then GMGN: a long backoff per coin stalled discovery for 99 min (3 Oct)
  }
  if (chain !== "solana") return null; // GMGN's fallback below is Solana-only
  const i = (await tokenInfo(mint, "sol", 60).catch(() => null)) as Record<string, any> | null;
  const price = num(i?.price?.price), pool = i?.pool?.pool_address ?? i?.biggest_pool_address;
  if (!price || !pool) return null;
  return { pairAddress: pool, dexId: i?.pool?.exchange ?? "?", priceUsd: String(price), marketCap: price * num(i?.circulating_supply || i?.total_supply),
    liquidity: i?.pool?.liquidity !== undefined ? { usd: num(i.pool.liquidity) } : undefined, source: "gmgn" };
}

const ind = I as unknown as Record<string, (...a: unknown[]) => unknown>;
const candleRead = (cs: C[]) => ({
  candles: cs.length, rsi14: r3(I.rsi14(cs.map((c) => c.c))), macd_cross: I.macdCross(cs.map((c) => c.c)), bb_pos: r3(I.bbPos(cs.map((c) => c.c))),
  drawdown_from_window_high: r3(ind.drawdownFromHigh(cs) as number), range_pos: r3(ind.rangePos(cs) as number), higher_lows: ind.higherLows(cs),
  volume_z_last6: r3(ind.volumeZ(cs) as number), obv_slope_24: r3(ind.obvSlope(cs) as number), vwap_dist_24: r3(ind.vwapDist(cs) as number),
});
/** The chart at the question's horizon: Gecko 1m candles of the main pool (the last 100 minutes; for a migrated coin
 *  they start at migration), Gecko 5m (~8h), and GMGN's 1m over the last 100 minutes (a young coin's curve phase included).
 *  GMGN candles carry phantom pumps (27 Sep: half its "3x" pumps were absent on Gecko and on-chain): context only. */
function fastChart(m1: C[], m5: C[], life: C[]) {
  return {
    m1: candleRead(m1), m5: candleRead(m5),
    last_15m: m1.slice(-15).map((c) => ({ ret_pct: +((c.c / c.o - 1) * 100).toFixed(1), usd: Math.round(c.v) })),
    gmgn_1m_last_100m: life.length ? { ...candleRead(life), minutes: life.length, x_from_window_open: +(life[life.length - 1].c / life[0].o).toFixed(1), max_x_from_window_open: +(Math.max(...life.map((c) => c.h)) / life[0].o).toFixed(1) } : null,
  };
}

/**
 * The top 20 holders from the chain (getTokenLargestAccounts, owners resolved, summed per owner) in GMGN's holder row
 * shape: address, amount_cur, amount_percentage, addr_type 2 for a program-owned holder (pool, curve, locker). GMGN's
 * top-100 list with its tags is Karma's only since 26 Oct; this costs 4 RPC calls on Dexter's slower share. No tags, no
 * funders: bundler, sniper and one-hand groups come from Karma's own read instead.
 */
async function rpcHolders(mint: string): Promise<{ list: H[]; supply: number } | null> {
  const { serverRpc: r } = await import("../../karma/registry");
  const SYSTEM = "11111111111111111111111111111111";
  const [sup, big] = await Promise.all([
    r.call<{ value: { amount: string; decimals: number } }>("getTokenSupply", [mint]),
    r.call<{ value: { address: string; amount: string }[] }>("getTokenLargestAccounts", [mint]),
  ]);
  const dec = 10 ** sup.value.decimals, supply = Number(sup.value.amount) / dec;
  const accts = await r.call<{ value: ({ data: { parsed?: { info?: { owner?: string } } } } | null)[] }>("getMultipleAccounts", [big.value.map((v) => v.address), { encoding: "jsonParsed" }]);
  const byOwner = new Map<string, number>();
  big.value.forEach((v, i) => { const o = accts.value[i]?.data?.parsed?.info?.owner; if (o) byOwner.set(o, (byOwner.get(o) ?? 0) + Number(v.amount) / dec); });
  const owners = [...byOwner.keys()];
  const kinds = await r.call<{ value: ({ owner: string } | null)[] }>("getMultipleAccounts", [owners, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
  const list = owners.map((o, i) => ({ address: o, amount_cur: byOwner.get(o)!, amount_percentage: supply ? byOwner.get(o)! / supply : 0, addr_type: kinds.value[i] && kinds.value[i]!.owner !== SYSTEM ? 2 : 0, tags: [] as string[] }))
    .sort((a, b) => b.amount_cur - a.amount_cur);
  return { list, supply };
}

function dexMoney(pair?: Pair | null) {
  const p = pair as any;
  if (!p?.txns) return null;
  return Object.fromEntries((["m5", "h1", "h6", "h24"] as const).map((w) => {
    const buys = num(p.txns[w]?.buys), sells = num(p.txns[w]?.sells), v = num(p.volume?.[w]);
    return [{ m5: "5m", h1: "1h", h6: "6h", h24: "24h" }[w], { buy_usd: null, sell_usd: null, volume_usd: Math.round(v), buys, sells, avg_trade_usd: +(v / Math.max(1, buys + sells)).toFixed(1) }];
  }));
}

async function tokenSide(mint: string, pair?: Pair | null) {
  // GMGN token info (holder side, on by default; DEXTER_GMGN=off drops it); without it the age is the DexScreener pair's
  // creation (a migrated coin's pool: later than the launch, so the coin reads younger, never older) and GMGN's fields are null
  const info = ((await tokenInfo(mint, "sol", 60).catch(() => null)) ?? {}) as unknown as Record<string, any>;
  const gm = Object.keys(info).length > 0;
  const pr = info.price ?? {}, dev = info.dev ?? {}, pool = info.pool ?? {};
  const born = num(info.creation_timestamp || info.open_timestamp) || Math.floor(num((pair as any)?.pairCreatedAt) / 1000), now = Date.now() / 1000;
  return {
    age_hours: +((now - born) / 3600).toFixed(2),
    age_days: +((now - born) / 86400).toFixed(2),
    // the token's OWN peak: dev.ath_token_info is the CREATOR's best coin (a launchpad deployer shows its flagship)
    ath_mcap: num(info.ath_price) * num(info.circulating_supply) || null,
    holders: gm ? num(info.holder_count) : null,
    // without GMGN: DexScreener's trade counts and volume per window (no buy/sell dollar split there, so those stay null)
    money_all_trades: !gm ? dexMoney(pair) : Object.fromEntries(["1m", "5m", "1h", "6h", "24h"].map((w) => {
      const buys = num(pr[`buys_${w}`]), sells = num(pr[`sells_${w}`]), b = num(pr[`buy_volume_${w}`]), s = num(pr[`sell_volume_${w}`]);
      return [w, { buy_usd: Math.round(b), sell_usd: Math.round(s), buys, sells, avg_trade_usd: +((b + s) / Math.max(1, buys + sells)).toFixed(1) }];
    })),
    dev: {
      // creator_close = the dev has sold everything; creator_hold = still holding (a loaded gun or skin in the game)
      status: dev.creator_token_status ?? null, balance: num(dev.creator_token_balance), address: (dev.creator_address as string | undefined) ?? null,
      launches: num(dev.creator_open_count) || null,
      // tokens that link the SAME X account: a famous handle (SpaceX, GameStop) is name-squatted by thousands of launches
      tokens_sharing_its_x_account: num(dev.twitter_create_token_count) || null,
      x_renames: Array.isArray(dev.twitter_name_change_history) ? dev.twitter_name_change_history.length : null,
      funded_minutes_before_launch: dev.fund_from_ts ? Math.round((born - num(dev.fund_from_ts)) / 60) : null,
    },
    main_pool: {
      migrated: num(info.launchpad_status) === 1, migrated_minutes_ago: info.migrated_timestamp ? Math.round((now - num(info.migrated_timestamp)) / 60) : null,
      exchange: pool.exchange ?? null, address: pool.pool_address ?? null, liquidity_usd: Math.round(num(pool.liquidity || info.liquidity)), locked_ratio: num(info.locked_ratio),
      base_reserve: num(pool.base_reserve), quote_reserve_usd: Math.round(num(pool.quote_reserve_value)), supply: num(info.total_supply),
    },
    holders_structure: gm ? await gmgnSnapshot(mint).catch(() => null) : null,
  };
}

/** GMGN's own rug fields, from its trending / trenches row (only coins found on a board or in the trenches have one). */
const RUG_FLAGS = ["rug_ratio", "renounced_mint", "renounced_freeze_account", "burn_status", "is_wash_trading", "entrapment_ratio", "bundler_rate",
  "bundler_trader_amount_rate", "rat_trader_amount_rate", "sniper_count", "bot_degen_rate", "dev_team_hold_rate", "top70_sniper_hold_rate", "creator_close",
  "creator_balance_rate", "creator_created_count", "creator_created_open_ratio", "suspected_insider_hold_rate", "private_vault_hold_rate", "fresh_wallet_rate",
  "image_dup", "twitter_dup", "website_dup", "twitter_del_post_token_count", "x_user_follower", "twitter_is_tweet", "tg_call_count", "callout_count",
  "history_highest_market_cap", "hot_level", "dexscr_boost_fee", "is_honeypot", "sell_tax", "smart_degen_count", "renowned_count"];
const rugFlags = (row?: Record<string, unknown>) => (row ? Object.fromEntries(RUG_FLAGS.filter((k) => k in row).map((k) => [k, row[k]])) : null);

/**
 * WHO CAN EMPTY THE POOL (3 Oct: SpaceX's bundlers held 13.5% of supply against a pool holding 2.8%; 25 minutes after
 * the read it was -99.9%). For each holder group: the price left if it sold its whole bag into the main pool at once.
 * Constant product (PumpSwap, Raydium CPMM): a bag of k pool-reserves leaves 1/(1+k)^2 of the price and pulls out
 * S*k/(1+k) of the quote side S. Worst case (one go, no buyers in between) and the main pool only. Funding clusters:
 * top-100 wallets funded by the same address are one hand, whatever their tags say.
 */
type H = Record<string, any>;
const pool_kind = (own?: H) => (own?.exchange ? String(own.exchange) : null);
function exitImpact(list: H[], pool: { address: string | null; base_reserve: number; quote_reserve_usd: number; supply: number }, priceUsd: number, pairLiqUsd: number, funders: Map<string, Funder>) {
  const isPool = (h: H) => num(h.addr_type) === 2 || !!h.exchange;
  const own = list.find((h) => isPool(h) && h.address === pool.address) ?? list.filter(isPool).sort((a, b) => num(b.amount_cur) - num(a.amount_cur))[0];
  const base = num(own?.amount_cur ?? own?.balance) || pool.base_reserve, supply = pool.supply;
  // the bag is measured in DOLLARS against the pool's quote side: in a constant-product pool the token side is worth
  // the quote side, so this equals tokens/reserve there, and it stays sane for a Meteora DLMM pool, whose token reserve
  // is only the bins above the price (3 Oct: Agency's DLMM held 0.54% of supply against $132k of SOL, and the token
  // ratio said its top holder could take it to 0.3%). Quote = the larger of GMGN's main pool and half of DexScreener's
  // deepest pair, since they can be different pools.
  const quoteUsd = Math.max(pool.quote_reserve_usd, pairLiqUsd / 2);
  if (!supply || !priceUsd || !quoteUsd) return null;
  const wallets = list.filter((h) => !isPool(h)).sort((a, b) => num(b.amount_cur) - num(a.amount_cur));
  const tagged = (...t: string[]) => wallets.filter((h) => [...(h.tags ?? []), ...(h.maker_token_tags ?? [])].some((x: string) => t.includes(x)));
  const group = (name: string, hs: H[]) => {
    const tokens = hs.reduce((a, h) => a + num(h.amount_cur), 0), bagUsd = tokens * priceUsd, k = bagUsd / quoteUsd;
    return { group: name, wallets: hs.length, supply_pct: +((tokens / supply) * 100).toFixed(2), bag_usd: Math.round(bagUsd), bag_vs_pool_quote: +k.toFixed(2), price_left_pct: +(100 / (1 + k) ** 2).toFixed(1), usd_out: Math.round((quoteUsd * k) / (1 + k)) };
  };
  const byFunder = new Map<string, H[]>();
  for (const h of wallets) { const f = h.native_transfer?.from_address; if (f) byFunder.set(f, [...(byFunder.get(f) ?? []), h]); }
  // a funder is one hand only if it is a plain wallet: exchanges, services, bots and programs fund strangers
  // (3 Oct: the "cluster" 5tzFki… was Binance, in four unrelated coins)
  const shared = [...byFunder.entries()].filter(([, hs]) => hs.length >= 2)
    .map(([f, hs]) => ({ f, hs, kind: funders.get(f)?.kind ?? "wallet", label: funders.get(f)?.label ?? null }));
  const clusters = shared.filter((x) => x.kind === "wallet").map((x) => group(`one_hand_funded_by_${x.f.slice(0, 6)}`, x.hs)).sort((a, b) => b.supply_pct - a.supply_pct);
  const via_services = shared.filter((x) => x.kind !== "wallet")
    .map((x) => ({ funder: x.f, kind: x.kind, label: x.label, ...group(x.label ?? x.kind, x.hs) })).sort((a, b) => b.supply_pct - a.supply_pct).slice(0, 8);
  return {
    pool_supply_pct: +((base / supply) * 100).toFixed(2), pool_quote_usd: Math.round(quoteUsd), pool_kind: pool_kind(own),
    groups: [group("top1", wallets.slice(0, 1)), group("top10", wallets.slice(0, 10)), group("top100", wallets), group("dev", tagged("dev", "creator", "dev_team")),
      group("bundlers", tagged("bundler")), group("snipers", tagged("sniper")), group("rat_traders", tagged("rat_trader")), group("fresh_wallets", tagged("fresh_wallet")),
      ...clusters.slice(0, 3)],
    funding_clusters_2plus: clusters.length, funded_via_exchanges_and_services: via_services,
    top100_sold_out: wallets.filter((h) => !num(h.amount_cur) && num(h.sell_volume_cur) > 0).length,
    top100_selling_last_15m: wallets.filter((h) => num(h.sell_volume_cur) > 0 && Date.now() / 1000 - num(h.last_active_timestamp) < 900).length,
  };
}

/** Labels for every address that funded 2+ of the top-100 holders (GMGN's name first, then on-chain size and pace). */
async function fundersOf(list: H[]) {
  const named = new Map<string, string | null>(), count = new Map<string, number>();
  for (const h of list) { const t = h.native_transfer; if (!t?.from_address) continue; count.set(t.from_address, (count.get(t.from_address) ?? 0) + 1); if (t.name) named.set(t.from_address, t.name); }
  const out = new Map<string, Funder>();
  // four at a time (28 Oct): one after another, each funder's two RPC round trips added up to most of a read
  const todo = [...count].filter(([, n]) => n >= 2).map(([f]) => f);
  for (let i = 0; i < todo.length; i += 4)
    await Promise.all(todo.slice(i, i + 4).map(async (f) => out.set(f, await labelFunder(f, named.get(f) ?? null))));
  return out;
}

/** Bundler and smart-money cohorts from the top-100 holder rows already fetched (their tags), instead of two GMGN
 *  tag-filtered holder calls (weight 24 of a read's ~40: those calls drove the 4 Oct rate-limit bans and 3-min reads).
 *  Covers current top-100 holders only: a tagged wallet that sold out of the top 100 no longer shows. */
function cohortsFromHolders(list: H[]) {
  const now = Date.now() / 1000;
  const one = (...tags: string[]) => {
    const L = list.filter((h) => !(num(h.addr_type) === 2 || h.exchange) && [...(h.tags ?? []), ...(h.maker_token_tags ?? [])].some((t: string) => tags.includes(t)));
    return { wallets: L.length, holding_pct: +(L.reduce((a, h) => a + num(h.amount_percentage), 0) * 100).toFixed(3), exited: L.filter((h) => !num(h.amount_cur) && num(h.sell_volume_cur) > 0).length,
      bought_usd: Math.round(L.reduce((a, h) => a + num(h.buy_volume_cur), 0)), sold_usd: Math.round(L.reduce((a, h) => a + num(h.sell_volume_cur), 0)),
      sold_last_15m: L.filter((h) => num(h.sell_volume_cur) > 0 && now - num(h.last_active_timestamp) < 900).length, source: "top100_holders" };
  };
  return { smart: one("smart_degen", "smart"), bundlers: one("bundler"), kols: one("renowned", "kol") };
}

/** KOL / smart-money trades in this coin from GMGN's cross-market tapes (the tapes cover only their last 200 trades). */
async function tapeRead(mint: string) {
  const one = async (who: "kol" | "smartmoney") => {
    const all = await tape(who).catch(() => [] as H[]);
    const L = (all as H[]).filter((t) => t.base_address === mint), ts = (all as H[]).map((t) => num(t.timestamp));
    const side = (s: string) => L.filter((t) => t.side === s);
    return { tape_window_min: ts.length ? Math.round((Math.max(...ts) - Math.min(...ts)) / 60) : null, wallets: new Set(L.map((t) => t.maker)).size,
      buy_usd: Math.round(side("buy").reduce((a, t) => a + num(t.amount_usd), 0)), sell_usd: Math.round(side("sell").reduce((a, t) => a + num(t.amount_usd), 0)) };
  };
  return { kol: await one("kol"), smart_money: await one("smartmoney") };
}

/** GMGN signals of the last 3h for $100k+ coins; the key is stable for 10 minutes so a sweep makes one call. */
const recentSignals = () => signals(["--mc-min", String(UNIVERSE.minMcap), "--min-create-or-open-ts", String(Math.floor(Date.now() / 600_000) * 600 - 30 * 86400)]).catch((e) => (/gmgn off/.test(String((e as Error)?.message)) || console.log(`discovery: signals failed: ${(e as Error)?.message ?? e}`), [])) as Promise<H[]>;

const SECURITY_KEYS = ["renounced_mint", "renounced_freeze_account", "burn_status", "burn_ratio", "can_not_sell", "buy_tax", "sell_tax", "honeypot", "blacklist", "flags"];

/** Mean seconds per source over a batch of reads, slowest first, and its share of the read (28 Oct). */
export function timingSummary(reads: H[]) {
  const ts = reads.map((r) => r?.dossier?.timings_ms).filter(Boolean) as Record<string, number>[];
  if (!ts.length) return "timings: none";
  const keys = [...new Set(ts.flatMap((t) => Object.keys(t)))].filter((k) => k !== "total" && k !== "total before jev");
  const mean = (k: string) => ts.reduce((a, t) => a + (t[k] ?? 0), 0) / ts.length / 1000;
  const total = mean("total");
  return `timings over ${ts.length} reads: ${total.toFixed(0)}s a read · ` + keys.map((k) => [k, mean(k)] as const).sort((a, b) => b[1] - a[1])
    .filter(([, v]) => v >= 0.5).map(([k, v]) => `${k} ${v.toFixed(1)}s (${Math.round((v / total) * 100)}%)`).join(" · ");
}

export async function spotRead(mint: string, symbol = "?", row?: Record<string, unknown>) {
  const read_at = Math.floor(Date.now() / 1000);
  // 28 Oct: where a read's time goes, per source (Pedro asked why a coin takes ~2 min keyed or keyless). Sources awaited in
  // turn count their own time; the ones started early (Karma's day dissection, chart, tide) count only the wait they add
  const T: Record<string, number> = {}, t0 = Date.now();
  const tm = <X,>(k: string, p: Promise<X>): Promise<X> => { const s = Date.now(); return p.finally(() => { T[k] = (T[k] ?? 0) + Date.now() - s; }); };
  const pair = await tm("dexscreener pair", dexPair(mint));
  if (!pair) throw new Error("no pair on DexScreener or GMGN");
  // charts from GMGN's own candles (about 1s a call): Gecko's free tier throttled to 93s for ONE 1m candle call and
  // 153s a read (3 Oct), so Gecko is kept for what only it gives, the $500+ trades, and for scoring (ground truth:
  // GMGN candles carry phantom pumps, fine to read a chart, not to grade one)
  const gk = async (res: string, span: number) => ((await kline(mint, res, read_at - span, read_at).catch(() => [])) as { time: number; open: string; high: string; low: string; close: string; volume: string }[])
    .map((c) => ({ t: c.time / 1000, o: +c.open, h: +c.high, l: +c.low, c: +c.close, v: +c.volume })).sort((a, b) => a.t - b.t);
  let [m1, m5, h1] = [await tm("candles gmgn", gk("1m", 100 * 60)), await tm("candles gmgn", gk("5m", 100 * 300)), await tm("candles gmgn", gk("1h", 100 * 3600))];
  // GMGN off (Karma's only since 26 Oct): the same three windows from Gecko on the DexScreener pair, 100 candles each
  if (!m1.length && !h1.length && pair.pairAddress) [m1, m5, h1] = await tm("candles gecko", Promise.all([geckoCandles(pair.pairAddress, "minute", 1, mint), geckoCandles(pair.pairAddress, "minute", 5, mint), geckoCandles(pair.pairAddress, "hour", 1, mint)]));
  if (symbol === "?") symbol = String((pair as any).baseToken?.symbol ?? "?");
  const tok = await tm("token info", tokenSide(mint, pair));
  const life = m1;
  const sec = await tm("security", security(mint).catch(() => null));
  let top = await tm("holders gmgn", holders(mint).catch(() => [] as H[]));
  if (top.length) void writeGmgnTags(mint, top).catch(() => 0); // GMGN's tags into Karma's wallet_facts (gtag:)
  if (!top.length) {
    const rh = await tm("holders rpc", rpcHolders(mint).catch(() => null));
    if (rh) {
      top = rh.list;
      tok.main_pool.supply ||= rh.supply;
      tok.main_pool.address ??= pair.pairAddress;
    }
  }
  const sigs = (await tm("signals", recentSignals())).filter((x) => x.token_address === mint);
  const forensics = launchForensics((await tm("isitbundled", bundleTokens([mint]).catch(() => new Map()))).get(mint));
  const devAddr = forensics?.dev ?? (tok.dev as { address?: string | null } | undefined)?.address ?? null;
  const karma = karmaNow(mint, top as H[] as never, devAddr); // the day dissection (~50s) runs while the rest is read
  const chartK = karmaChart(mint, symbol ?? null), tide = karmaMarket().catch(() => null); // Karma's chart panel and market tide (17 Oct)
  const dossier = {
    symbol, mint, read_at, pair: pair.pairAddress, pair_source: pair.source, mcap_usd: pair.marketCap, liquidity_usd: pair.liquidity?.usd, price_usd: Number(pair.priceUsd), price_change: pair.priceChange, ...tok,
    gmgn_rug_flags: rugFlags(row), gmgn_security: sec ? Object.fromEntries(SECURITY_KEYS.map((k) => [k, sec[k] ?? null])) : null,
    // 28 Oct: the top 10 holders (pools and exchanges out) kept on the read, to measure how often the same wallets
    // recur across sweeps (the case for a wallet-style cache)
    top10_wallets: (top as H[]).filter((h) => !(num(h.addr_type) === 2 || h.exchange)).slice(0, 10).map((h) => String(h.address)),
    exit_impact: exitImpact(top as H[], tok.main_pool, Number(pair.priceUsd), num(pair.liquidity?.usd), await tm("funders", fundersOf(top as H[]))),
    gmgn_signals_3h: sigs.length ? { count: sigs.length, types: sigs.reduce((a: Record<string, number>, x) => ((a[x.signal_type] = (a[x.signal_type] ?? 0) + 1), a), {}), first_trigger_mcap: Math.round(Math.min(...sigs.map((x) => num(x.first_trigger_mc) || Infinity))) } : null,
    kol_and_smart_money_trades: await tm("kol/smart tape", tapeRead(mint)),
    pump_social: await tm("pump social", pumpSocial(mint).catch(() => null)),
    called_by_karma_top_callers: row?.karma_callers ?? null, // Karma's top-20 callers who called it (sweep only; since 23 Oct: who bought it on chain in 12h)
    chart: { ...fastChart(m1, m5, life), h1_4d: candleRead(h1), hourly_volume_last_12h_usd: h1.slice(-12).map((c) => Math.round(c.v)) }, big_money_500usd: await tm("gecko $500+ trades", bigMoneyFlow(mint)), cohorts_smart_and_bundlers: cohortsFromHolders(top as H[]),
    // isitbundled.com: launch bundles and tools, the dev's week, and which top-100 holders its wallet DB knows as bundlers
    launch_forensics: forensics, known_bundlers_in_top100: await tm("isitbundled top100", knownBundlersInTop(mint, top as H[]).catch(() => null)),
    // where the dev's SOL goes (creator fees in, transfers out, one hop on, exchange / service destinations named)
    dev_cashflow_7d: await tm("dev cashflow", devCashflow(devAddr).catch(() => null)),
    // Karma's coin-page lenses (16 Oct): life stage, top holders vs its wallet memory, crews across coins, the dev's
    // record as a dev, and the last day from the coin's own trades (big moves and who drove them, identical-amount buys)
    karma_now: await tm("karma now (wait)", karma().catch(() => null)),
    // Karma's chart read (patterns, levels with touch odds, the week's ±25% odds, tested 1h/4h ideas, Jev's record on
    // them) and the market tide (BTC/SOL/ETH trend, funding, OI: risk-on / risk-off / mixed), 17 Oct
    karma_chart: await tm("karma chart (wait)", chartK),
    market_tide: await tm("market tide (wait)", tide),
  };
  T["total before jev"] = Date.now() - t0;
  // drained while we read it (3 Oct: SUKI's holders came back with the pool holding 99% of supply, minutes after its price
  // was taken): the question is already answered, and asking it would score a dead coin
  if ((dossier.exit_impact?.pool_supply_pct ?? 0) > 90) return { kind: "spot" as const, dossier: { ...dossier, drained_at_read: true }, jev: null, p_drop_calibrated: null, cost: 0 };
  const track = trackRecord();
  const j = await tm("jev", jevAsk("Dexter quant rug", {
    question: `Pedro trades Solana memecoins (his universe: launched at least an hour ago, $${UNIVERSE.minMcap / 1e6}M+ mcap, a hard floor; ${symbol} is ${tok.age_hours}h old at $${Math.round(pair.marketCap ?? 0).toLocaleString("en-US")}). Will ${symbol}'s price DROP ${DROP.drop * 100}% or more below the price now (${pair.priceUsd}) at any point in the next ${DROP.horizonMin} minutes? And will it RUG (fall ${RUG.drop * 100}% or more) in that hour? Start from measured_so_far: how often each actually happened in this universe, and which inputs separated the drops so far (coin-weighted AUC: above 0.5 = higher values came before drops, below 0.5 = lower values did; in-sample and few coins, so weigh them as hints, not laws). Judge everything together: exit_impact first (for each holder group and one-hand funding cluster (wallets funded by the same plain wallet; wallets funded by an exchange or a service are listed apart and are NOT one hand), the price left if it dumped its bag into the pool at once: a group that can leave under ${100 - RUG.drop * 100}% of the price can rug it alone), the dev (still holding, sold out, serial launcher, an X account shared by many other tokens; dev_cashflow_7d: creator fees and other SOL in, and where it goes out, one hop on: a dev passing fees in round lumps through a middle wallet to an exchange is farming the coin, not building it), launch_forensics and known_bundlers_in_top100 (isitbundled.com: share bundled at launch, made with a bundling tool like Proxima or Sumo, wallets funded together or through throwaways, the dev's launches this week, what insiders and flagged wallets still hold, and serial bundlers among the top holders), supply concentration (top 10, bundlers, snipers, dev team, insiders, entrapment), GMGN's own rug fields and contract security, who is selling now (top-100 holders and the bundler and smart-money cohorts selling in the last 15 minutes, KOL and smart-money trades), Karma's top callers who called it (grade, karma, mcap at their call), the pump.fun social feed (callout pace, and the BIG callers: their size, whether they still hold, Karma grade if graded, raw record of their past calls otherwise), money from all trades and from $500+ trades (big holders split sells across side wallets; thousands of tiny trades are bot churn, not demand), liquidity against mcap, and the charts (distribution from the high, volume dying or climbing). karma_now.scan FIRST: Karma's own coin scan (its verdict danger/coordinated/caution/clean, readout and signals: wallets funded by one purse, top holders trading a closed loop, bump bots, volume vs liquidity, a manufactured book of near-identical bags). A coin Karma calls danger or coordinated, or reads as engineered exit liquidity, is not clean however spread its holders look. karma_chart: Karma's chart read (support under the price and its touch odds, patterns and whether the weekly trend agrees, the week's ±25% odds; physics odds are an upper bound, real patterns hit less often). market_tide: risk-off majors make every drop likelier. Then the rest of karma_now: the coin's life stage, top holders checked against Karma's wallet memory (bad = graded D/F callers, dumping devs, serial bundlers, side wallets), crews that travel together across coins and hold it now, the dev's graded record as a dev, and the last day rebuilt from its own trades (big dips and who sold into them, identical-amount buys by many wallets = one hand, and whether the top 20 holders are selling).`,
    measured_so_far: track ? { reads: track.reads, coins: track.coins, drop_30pct_rate: track.drop_rate, rug_70pct_rate: track.rug_rate, instruments: track.instruments.slice(0, 12) } : null,
    dossier,
  }, {
    drop_1h: { type: "noul", instructions: `Will the price fall ${DROP.drop * 100}% or more below the price now at any point in the next ${DROP.horizonMin} minutes?` },
    rug_1h: { type: "noul", instructions: `Will the price fall ${RUG.drop * 100}% or more below the price now at any point in the next ${RUG.horizonMin} minutes?` },
  }).catch(() => null));
  const pd = j?.answers?.drop_1h?.noul;
  (dossier as Record<string, unknown>).timings_ms = { ...T, total: Date.now() - t0 };
  return { kind: "spot" as const, dossier, jev: j?.answers ?? null, p_drop_calibrated: typeof pd === "number" ? calibrated(pd, track) : null, cost: j?.usage?.cost ?? 0 };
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

/**
 * THE SCREEN (stage 1, every coin in the universe, no extra calls): DexScreener's live pair (price, liquidity, trades
 * and volume by window, fetched by the gate) and the GMGN row from discovery (holders, top 10, bundlers, insiders,
 * rug ratio, smart money, dev status). Enough to
 * rank the coins and say who could empty the pool; the deep dive (stage 2) is spotRead.
 */
function screenRead(mint: string, symbol: string, live: Pair, row: Record<string, unknown>) {
  const read_at = Math.floor(Date.now() / 1000);
  // no calls: the live DexScreener pair from the gate and the GMGN row found in discovery (trending / trenches carry
  // holder structure). 4 Oct: Solana RPC was out (Helius at its usage cap, free endpoints rate-limit
  // getTokenLargestAccounts per method) and Gecko throttled to 429s, so a screen that calls anything stalls the sweep
  const n = (k: string) => (row[k] === undefined || row[k] === null || row[k] === "" ? null : Number(row[k]));
  const quote = num(live.liquidity?.usd) / 2, mcap = num(live.marketCap), top10 = n("top_10_holder_rate");
  const left = (share: number | null) => { if (!quote || !mcap || !share) return null; const k = (share * mcap) / quote; return +(100 / (1 + k) ** 2).toFixed(1); };
  const t = (live as any).txns ?? {};
  return {
    kind: "screen" as const, symbol, mint, read_at, pair: live.pairAddress, price_usd: Number(live.priceUsd), age_hours: +((read_at - num(row.creation_timestamp)) / 3600).toFixed(1),
    mcap_usd: live.marketCap, liquidity_usd: live.liquidity?.usd, price_change: live.priceChange, volume_usd: live.volume ?? {},
    txns_1h: t.h1 ?? null, txns_5m: t.m5 ?? null,
    gmgn: { holders: n("holder_count"), top10: top10, bundler: n("bundler_rate") ?? n("bundler_trader_amount_rate"), insider: n("suspected_insider_hold_rate"), entrapment: n("entrapment_ratio"),
      rug_ratio: n("rug_ratio"), smart: n("smart_degen_count"), kol: n("renowned_count"), dev_team: n("dev_team_hold_rate"), dev_sold_out: row.creator_close ?? (row.creator_token_status === "creator_close" ? true : null), wash: row.is_wash_trading ?? null },
    // GMGN's top 10 can include the pool's vault: the pessimistic case
    exit_impact_top10_price_left_pct: left(top10),
    // isitbundled.com launch forensics, filled in one batch call for the whole screen
    launch_forensics: null as ReturnType<typeof launchForensics>,
    discovered_via: [] as string[],
  };
}

/**
 * SCORE every read whose hour is over, the deep dives AND the screen rows (5 Oct: the 15 deep dives alone gave ~3 drops
 * a sweep, all from the top 15 by volume; the screen's 50 rows cost one Gecko call each): did the price fall DROP.drop,
 * and RUG.drop, below the read price within the hour? Ground truth is GeckoTerminal's 1m candles of the pool read (an
 * independent indexer: GMGN candles have phantom moves). The entry is the last Gecko close at or before the read (the
 * read's own price if none). Outcomes are kept in data/quant/scores.json, one per sweep file and coin.
 * Then the TRACK RECORD (data/quant/track.json, handed to Jev on the next reads): base rates, whether Jev's number ranks
 * the drops, and every instrument's AUC against the drop. Every average is COIN-WEIGHTED (a coin read in 5 sweeps counts
 * once), and the drops are counted by distinct coin and by sweep, so one bad evening can't pass for an edge.
 */
type Row = { f: string; mint: string; symbol: string; read_at: number; pair?: string; price_usd: number; age_h: number; mcap: number; liq: number;
  vol1h?: number; buys1h?: number; sells1h?: number; dead: boolean; deep: boolean; p_rug?: number; p_drop?: number; feats: Record<string, number> };
type Track = { at: string; reads: number; coins: number; drop_rate: number; rug_rate: number; dropped_coins: number; sweeps_with_drops: number; biggest_sweep_drops: number;
  jev: { reads: number; auc_drop: number | null; brier: number | null; brier_base: number | null; rug_number_auc_drop: number | null };
  instruments: { input: string; auc: number; reads: number; dropped_coins: number }[]; calib: { a: number; b: number; dropped_coins: number } | null };

/** Not instruments: when the read happened and the coin's unit price (a $0.0001 coin is not riskier than a $1 one). */
const NOT_INPUTS = new Set(["read_at", "price_usd", "screen.read_at", "screen.price_usd", "main_pool.supply", "main_pool.base_reserve"]);
function flatNums(o: unknown, prefix = "", out: Record<string, number> = {}) {
  for (const [k, v] of Object.entries((o ?? {}) as Record<string, unknown>)) {
    const key = prefix + k;
    if (Array.isArray(v) || NOT_INPUTS.has(key)) continue;
    if (v && typeof v === "object") flatNums(v, key + ".", out);
    else if (typeof v === "number" && Number.isFinite(v)) out[key] = v;
    else if (typeof v === "boolean") out[key] = +v;
  }
  return out;
}

/** Every saved read, one row per sweep file and coin: the deep dive's dossier and the screen row merged. */
export function savedReads(dir: string) {
  const rows = new Map<string, Row>();
  for (const f of readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\dT\d{4}\.json$/.test(f)).sort()) {
    const fileT = Date.parse(`${f.slice(0, 13)}:${f.slice(13, 15)}:00Z`) / 1000;
    for (const r of JSON.parse(readFileSync(path.join(dir, f), "utf8")) as H[]) {
      if (r?.kind !== "spot" && r?.kind !== "screen") continue;
      const d = r.kind === "spot" ? r.dossier : r, key = `${f}:${d.mint}`;
      const row: Row = rows.get(key) ?? { f, mint: d.mint, symbol: d.symbol, read_at: num(d.read_at) || fileT - 120, price_usd: 0, age_h: num(d.age_hours), mcap: 0, liq: 0, dead: false, deep: false, feats: {} };
      row.pair ??= d.pair;
      row.price_usd ||= num(d.price_usd);
      row.mcap ||= num(d.mcap_usd);
      row.liq ||= num(d.liquidity_usd);
      if (r.kind === "screen") {
        row.vol1h = num(d.volume_usd?.h1); row.buys1h = num(d.txns_1h?.buys); row.sells1h = num(d.txns_1h?.sells);
        Object.assign(row.feats, flatNums(d, "screen."));
      } else {
        row.deep = true;
        row.dead ||= !!d.drained_at_read || num(d.exit_impact?.pool_supply_pct) > 90; // already dead at read time: not a test of the question
        row.buys1h ??= num(d.money_all_trades?.["1h"]?.buys); row.sells1h ??= num(d.money_all_trades?.["1h"]?.sells);
        if (typeof r.jev?.rug_1h?.noul === "number") row.p_rug = r.jev.rug_1h.noul;
        if (typeof r.jev?.drop_1h?.noul === "number") row.p_drop = r.jev.drop_1h.noul;
        Object.assign(row.feats, flatNums(d));
      }
      rows.set(key, row);
    }
  }
  return rows;
}
const inUniverse = (x: Row) => !x.dead && x.age_h >= UNIVERSE.minAgeH && x.mcap >= UNIVERSE.minMcap && !fakeMarket({ mcap: x.mcap, liq: x.liq, vol1h: x.vol1h, buys1h: x.buys1h, sells1h: x.sells1h });
/** The LEARN population (floor.ts): what the models fit on, wider than what Dexter trades. */
const inLearn = (x: Row) => !x.dead && x.age_h >= LEARN.minAgeH && x.mcap >= LEARN.minMcap && !fakeMarket({ mcap: x.mcap, liq: x.liq, vol1h: x.vol1h, buys1h: x.buys1h, sells1h: x.sells1h });

/** Weighted AUC: the chance a dropped read scores above a held one, each pair weighted by its two coins' weights. */
export function wAuc(items: { s: number; y: boolean; w: number }[]) {
  const P = items.filter((i) => i.y), N = items.filter((i) => !i.y);
  let hit = 0, all = 0;
  for (const p of P) for (const n of N) { const w = p.w * n.w; all += w; hit += w * (p.s > n.s ? 1 : p.s === n.s ? 0.5 : 0); }
  return all ? hit / all : null;
}
const logit = (p: number) => { const q = Math.min(0.995, Math.max(0.005, p)); return Math.log(q / (1 - q)); };
/** Platt scaling: P(drop) = sigmoid(a * logit(Jev) + b), weighted logistic fit by Newton's method. */
function platt(xs: { p: number; y: boolean; w: number }[]) {
  let a = 1, b = 0;
  for (let it = 0; it < 50; it++) {
    let ga = 0, gb = 0, haa = 0, hab = 0, hbb = 0;
    for (const { p, y, w } of xs) {
      const x = logit(p), q = 1 / (1 + Math.exp(-(a * x + b))), e = q - (y ? 1 : 0), v = q * (1 - q) * w;
      ga += w * e * x; gb += w * e; haa += v * x * x; hab += v * x; hbb += v;
    }
    const det = haa * hbb - hab * hab;
    if (Math.abs(det) < 1e-12) break;
    const da = (hbb * ga - hab * gb) / det, db = (haa * gb - hab * ga) / det;
    a -= da; b -= db;
    if (Math.abs(da) + Math.abs(db) < 1e-8) break;
  }
  return { a: +a.toFixed(4), b: +b.toFixed(4) };
}
let trackCache: Track | null | undefined;
const trackRecord = (): Track | null => {
  if (trackCache === undefined) { try { trackCache = JSON.parse(readFileSync(path.join(process.cwd(), "data", "quant", "track.json"), "utf8")); } catch { trackCache = null; } }
  return trackCache ?? null;
};
const calibrated = (p: number, t: Track | null) => (t?.calib ? +(1 / (1 + Math.exp(-(t.calib.a * logit(p) + t.calib.b)))).toFixed(3) : null);

async function score() {
  const dir = path.join(process.cwd(), "data", "quant"), file = path.join(dir, "scores.json");
  const done: Record<string, H> = (() => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } })();
  const now = Date.now() / 1000, rows = savedReads(dir);
  let fetched = 0;
  for (const [key, x] of rows) {
    if (!inUniverse(x) || done[key]?.status === "ok" || num(done[key]?.tries) >= 3) continue;
    const t0 = x.read_at, t1 = t0 + DROP.horizonMin * 60;
    if (now < t1 + 120) continue; // the hour isn't over (plus Gecko's lag)
    const pairAddr = x.pair ?? (await dexPair(x.mint))?.pairAddress;
    const j = pairAddr ? await gecko<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(`/pools/${pairAddr}/ohlcv/minute?aggregate=1&limit=${DROP.horizonMin + 30}&before_timestamp=${Math.floor(t1 + 60)}&token=${x.mint}`) : null;
    fetched++;
    const cs = (j?.data?.attributes?.ohlcv_list ?? []).map(([t, o, h, l, c]) => ({ t, o, h, l, c })).sort((a, b) => a.t - b.t);
    const before = cs.filter((c) => c.t <= t0), after = cs.filter((c) => c.t > t0 && c.t <= t1);
    const p0 = before.length ? before[before.length - 1].c : x.price_usd;
    if (!j || !p0) { done[key] = { file: x.f, mint: x.mint, symbol: x.symbol, status: "no_data", tries: num(done[key]?.tries) + 1 }; continue; }
    // a pool where the coin is the QUOTE token: without &token= Gecko charts the other side (10 Oct: 25 reads, MASK, ZCAT,
    // OWL, NINJACAT..., scored as calm "held" on the other token's moves). The read's own price catches any that slip by.
    if (x.price_usd && (p0 / x.price_usd > 3 || p0 / x.price_usd < 1 / 3)) { done[key] = { file: x.f, mint: x.mint, symbol: x.symbol, status: "price_mismatch", tries: num(done[key]?.tries) + 1 }; continue; }
    const low = after.length ? Math.min(...after.map((c) => c.l)) : p0, high = after.length ? Math.max(...after.map((c) => c.h)) : p0;
    const at = (drop: number) => { const c = after.find((c) => c.l <= (1 - drop) * p0); return c ? Math.round((c.t - t0) / 60) : null; };
    done[key] = { file: x.f, mint: x.mint, symbol: x.symbol, status: "ok", read_at: t0, p0, rug: at(RUG.drop) !== null, minutes_to_rug: at(RUG.drop), minutes_to_drop: at(DROP.drop),
      min_ret: +(low / p0 - 1).toFixed(3), max_ret: +(high / p0 - 1).toFixed(3), ret_60m: after.length ? +(after[after.length - 1].c / p0 - 1).toFixed(3) : 0, traded_minutes: after.length };
  }
  writeFileSync(file, JSON.stringify(done, null, 1));

  // the track record: in-universe reads with an outcome
  const S = [...rows.entries()].filter(([k, x]) => inUniverse(x) && done[k]?.status === "ok").map(([k, x]) => ({ ...x, o: done[k], drop: done[k].min_ret <= -DROP.drop }));
  if (!S.length) return console.log(`score: no finished reads in the universe yet (${fetched} fetched)`);
  const perCoin = new Map<string, number>();
  for (const x of S) perCoin.set(x.mint, (perCoin.get(x.mint) ?? 0) + 1);
  const w = (x: { mint: string }) => 1 / perCoin.get(x.mint)!;
  const D = S.filter((x) => x.drop), droppedCoins = new Set(D.map((x) => x.mint)).size;
  const bySweep = new Map<string, number>();
  for (const x of D) bySweep.set(x.f, (bySweep.get(x.f) ?? 0) + 1);
  const W = S.reduce((a, x) => a + w(x), 0), base = S.reduce((a, x) => a + w(x) * +x.drop, 0) / W;
  const J = S.filter((x) => x.p_drop !== undefined), R = S.filter((x) => x.p_rug !== undefined);
  const jw = J.reduce((a, x) => a + w(x), 0);
  const jev = {
    reads: J.length,
    auc_drop: J.length ? wAuc(J.map((x) => ({ s: x.p_drop!, y: x.drop, w: w(x) }))) : null,
    brier: jw ? +(J.reduce((a, x) => a + w(x) * (x.p_drop! - +x.drop) ** 2, 0) / jw).toFixed(3) : null,
    brier_base: jw ? +(J.reduce((a, x) => a + w(x) * (base - +x.drop) ** 2, 0) / jw).toFixed(3) : null,
    rug_number_auc_drop: R.length ? wAuc(R.map((x) => ({ s: x.p_rug!, y: x.drop, w: w(x) }))) : null,
  };
  // every input any read carried, scored against the drop; at least 30 reads and 5 dropped coins behind each number
  const inputs = new Set(S.flatMap((x) => Object.keys(x.feats)));
  const instruments: Track["instruments"] = [];
  for (const k of inputs) {
    const L = S.filter((x) => Number.isFinite(x.feats[k]));
    const dc = new Set(L.filter((x) => x.drop).map((x) => x.mint)).size;
    if (L.length < 30 || dc < 5) continue;
    const auc = wAuc(L.map((x) => ({ s: x.feats[k], y: x.drop, w: w(x) })));
    if (auc !== null) instruments.push({ input: k, auc: +auc.toFixed(2), reads: L.length, dropped_coins: dc });
  }
  instruments.sort((a, b) => Math.abs(b.auc - 0.5) - Math.abs(a.auc - 0.5));
  const jDropped = new Set(J.filter((x) => x.drop).map((x) => x.mint)).size;
  const calib = jDropped >= CALIB_MIN_POS_COINS ? { ...platt(J.map((x) => ({ p: x.p_drop!, y: x.drop, w: w(x) }))), dropped_coins: jDropped } : null;
  const track: Track = { at: new Date().toISOString(), reads: S.length, coins: perCoin.size, drop_rate: +base.toFixed(3), rug_rate: +(S.reduce((a, x) => a + w(x) * +x.o.rug, 0) / W).toFixed(3),
    dropped_coins: droppedCoins, sweeps_with_drops: bySweep.size, biggest_sweep_drops: Math.max(0, ...bySweep.values()), jev: { ...jev, auc_drop: jev.auc_drop === null ? null : +jev.auc_drop.toFixed(2), rug_number_auc_drop: jev.rug_number_auc_drop === null ? null : +jev.rug_number_auc_drop.toFixed(2) },
    instruments: instruments.slice(0, 25), calib };
  writeFileSync(path.join(dir, "track.json"), JSON.stringify(track, null, 1));
  trackCache = track;

  const pct = (x: number) => `${Math.round(x * 100)}%`;
  console.log(`score: ${S.length} reads of ${perCoin.size} coins in the universe (${fetched} newly fetched) · ${DROP.drop * 100}% drop in ${DROP.horizonMin}m: ${pct(base)} coin-weighted, ${D.length} reads, ${droppedCoins} distinct coins, ${bySweep.size} sweeps (most in one: ${track.biggest_sweep_drops}) · ${RUG.drop * 100}% rug: ${pct(track.rug_rate)}`);
  console.log(`  Jev on the drop: ${J.length ? `${J.length} reads, AUC ${track.jev.auc_drop ?? "n/a"}, Brier ${jev.brier} vs base rate ${jev.brier_base}` : "no drop answers scored yet"} · Jev's rug number as a drop ranking: ${R.length ? `AUC ${track.jev.rug_number_auc_drop} (${R.length} reads)` : "n/a"}`);
  console.log(`  calibration: ${calib ? `fitted on ${calib.dropped_coins} dropped coins (a ${calib.a}, b ${calib.b})` : `none yet, Jev's number is a ranking only (${jDropped} of ${CALIB_MIN_POS_COINS} dropped coins with a drop answer)`}`);
  console.log(`  instruments vs the drop (coin-weighted AUC; ↑ higher came before drops, ↓ lower did; in-sample${droppedCoins < 30 ? ", few coins: hints, not laws" : ""}):`);
  for (const i of instruments.slice(0, 15)) console.log(`    ${i.auc.toFixed(2)} ${i.auc >= 0.5 ? "↑" : "↓"} ${i.input.padEnd(52)} ${i.reads} reads, ${i.dropped_coins} dropped coins`);
  const flat = instruments.filter((i) => Math.abs(i.auc - 0.5) < 0.05).length;
  if (flat) console.log(`    ${flat} more inputs sit within 0.05 of a coin flip`);
  for (const x of S.filter((x) => x.deep).sort((a, b) => b.read_at - a.read_at).slice(0, 10))
    console.log(`  ${String(x.symbol).padEnd(12)} P drop ${x.p_drop?.toFixed(2) ?? "-"} rug ${x.p_rug?.toFixed(2) ?? "-"} → ${x.o.rug ? `RUG in ${x.o.minutes_to_rug}m` : x.drop ? `DROP in ${x.o.minutes_to_drop}m` : "held"} (low ${pct(x.o.min_ret)}, high ${pct(x.o.max_ret)}, 60m ${pct(x.o.ret_60m)})`);
}

/** Gecko's boards carry the majors, stablecoins and staked SOL next to memecoins (26 Oct test sweep: USDG got a card, SOL,
 *  USDT, RAY, ZEC were screened). Karma's major mints, then by ticker, except pump/bonk launches (USDF, USDP are memecoins). */
const MAJOR_TICKER = /^(w|cb|jito|m|b|js|inf|h|jup)?(sol|eth|btc)$|^(usd|eur|pyusd|fdusd|usde)[a-z0-9]*$|^(ray|jup|zec|bonk|wif|jto|pyth|orca|render|w|hnt|jlp|mplx|trx|kmno|pump|drift|mnde|tnsr|cloud|zeus|sanctum|met|meteora)$/i;
/** Protocol and bridged tokens that reached cards on 28 Oct (Pedro: "do the major fixes"): Jupiter's LP token, Metaplex,
 *  Solana TRX, Kamino, pump.fun's own token. By mint, so a namesake memecoin isn't caught by the ticker alone. */
const NOT_MEMES = new Set([
  "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4", // JLP
  "METAewgxyPbgwsseH8T16a39CQ5VyVxZi9zXiDPY18m", // MPLX
  "GbbesPbaYh5uiAZSYNXTc7w9jty1rpg3P9L4JeN4LkKc", // TRX
  "KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS", // KMNO
  "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn", // PUMP
]);
export function notAMeme(mint: string, symbol: string) {
  if (MAJOR_MINTS.has(mint) || STABLES.has(mint) || NOT_MEMES.has(mint)) return true;
  return !/(pump|bonk)$/.test(mint) && MAJOR_TICKER.test(symbol.trim());
}

/** A discovery source that fails says so (3 Oct: GMGN errors were swallowed and a sweep showed "trenches 0, signals 0" with no reason). */
const logged = (what: string) => (e: unknown) => (console.log(`discovery: ${what} failed: ${(e as Error)?.message ?? e}`), [] as never[]);

// quick (Pedro, 3 Nov: "pick few coins with volume and do a deep read on them ... the top 5"): the same discovery, deep
// reads for only the top `deepN` by 1h volume (Karma-called coins aren't forced in), no pool board
async function sweep(n = 50, withLp = true, deepN = DEEP) {
  // 28 Oct: the rug track record (score, Gecko 1m candles, ~40 min keyless) moved to the end of market-sweep, after the
  // cards (Pedro: "you start from today and do the other read once you finished"); `quant -- sweep` alone skips it
  const t0 = Date.now();
  // discovery from every GMGN surface: trending boards, the trenches (fresh graduates before they trend) and signals
  const found = new Map<string, { row: Record<string, unknown>; via: string[] }>();
  const add = (mint: string, row: Record<string, unknown>, via: string) => {
    const f = found.get(mint);
    if (f) { f.row = { ...row, ...f.row }; if (!f.via.includes(via)) f.via.push(via); } else found.set(mint, { row, via: [via] });
  };
  for (const iv of ["1m", "5m", "1h"] as const) {
    for (const t of await trending(iv, 100).catch(logged(`trending ${iv}`))) add(t.address, t, `trending_${iv}`);
    // the same board by VOLUME and already over the floor: the default order is GMGN's hotness, which buries big-volume coins
    for (const t of await trending(iv, 100, ["--order-by", "volume", "--min-marketcap", String(UNIVERSE.minMcap)]).catch(logged(`trending ${iv} by volume`))) add(t.address, t, `trending_${iv}_by_volume`);
  }
  const tr = await trenches(["--type", "completed", "near_completion", "new_creation", "--min-created", `${UNIVERSE.minAgeH * 60}m`, "--min-marketcap", String(UNIVERSE.minMcap)]).catch((e) => (logged("trenches")(e), {} as Record<string, H[]>));
  for (const [kind, rows] of Object.entries(tr ?? {})) if (Array.isArray(rows)) for (const t of rows) add(String(t.address), { ...t, creation_timestamp: t.created_timestamp }, `trenches_${kind}`);
  for (const x of await recentSignals()) add(String(x.token_address), { ...(x.data ?? {}), market_cap: x.market_cap, creation_timestamp: x.data?.creation_timestamp ?? x.data?.open_timestamp }, "signals");
  // GeckoTerminal's Solana boards: trending pools (1h, 6h, 24h) and the top pools by 24h volume, two pages each, ~16
  // keyless calls at the shared 2.5 s pacer. GMGN's boards above are off since 26 Oct (Karma only); this is the market
  // view without them. A pool's creation is the coin's launch at the latest (a pump coin migrates later than it launches),
  // so the age gate can only be stricter.
  for (const [what, q] of [["1h", "/trending_pools?duration=1h"], ["6h", "/trending_pools?duration=6h"], ["24h", "/trending_pools?duration=24h"], ["volume", "/pools?sort=h24_volume_usd_desc"]] as const)
    for (const page of [1, 2]) {
      const j = await gecko<{ data?: { attributes: H; relationships?: { base_token?: { data?: { id?: string } } } }[] }>(`${q}&page=${page}`, 2);
      if (!j) { console.log(`discovery: gecko ${what} p${page} failed`); continue; }
      for (const d of j.data ?? []) {
        const mint = String(d.relationships?.base_token?.data?.id ?? "").replace(/^solana_/, ""), a = d.attributes;
        if (!mint || notAMeme(mint, String(a.name ?? "").split(" / ")[0])) continue;
        add(mint, { address: mint, symbol: String(a.name ?? "").split(" / ")[0], market_cap: num(a.market_cap_usd) || num(a.fdv_usd), volume: num(a.volume_usd?.h1),
          creation_timestamp: a.pool_created_at ? Math.floor(Date.parse(a.pool_created_at) / 1000) : 0 }, `gecko_${what}`);
      }
    }
  // Karma's top callers (by the lower bound of their karma, n >= 8): every coin their own wallets BOUGHT on chain in the
  // last KARMA_BUYS_H hours, bots (100+ swaps a day) left out. Was their pump.fun callouts of the last 2h (Pedro, 3 Oct:
  // "including karma's top callers called coins"); the callout list went behind a Cloudflare challenge on 23 Oct, and
  // Pedro: "those same wallets latest trades on chain (if they're not bots) and timespan to 12 hours".
  const karmaCalls = new Map<string, { handle: string; grade: string; karma: number; karma_low: number; bought_usd: number; buys: number; sells: number; minutes_ago: number }[]>();
  const { humanSwaps } = await import("./callertrades");
  const callerReads = await humanSwaps(topCallers(KARMA_TOP), KARMA_BUYS_H, false);
  for (const { caller: c, swaps, human } of callerReads) {
    if (!human) continue;
    const byMint = new Map<string, typeof swaps>();
    for (const t of swaps) if (t.mint) byMint.set(t.mint, [...(byMint.get(t.mint) ?? []), t]);
    for (const [mint, ts] of byMint) {
      const buys = ts.filter((t) => t.side === "buy");
      if (!buys.length) continue; // only sold in the window: an exit, not a pick
      const first = Math.min(...buys.map((t) => t.at));
      karmaCalls.set(mint, [...(karmaCalls.get(mint) ?? []), { handle: c.handle, grade: c.grade, karma: c.karma, karma_low: c.karma_low, bought_usd: Math.round(buys.reduce((a, t) => a + t.usd, 0)), buys: buys.length, sells: ts.length - buys.length, minutes_ago: Math.round((Date.now() / 1000 - first) / 60) }]);
      add(mint, { address: mint }, `karma_caller_${c.handle}`);
    }
  }
  const humans = callerReads.filter((r) => r.human).length;
  console.log(`discovery: ${karmaCalls.size} coins bought by ${humans} human callers of Karma's top ${KARMA_TOP} in ${KARMA_BUYS_H}h (bots ${callerReads.filter((r) => !r.human && !r.failed).length}, no answer ${callerReads.filter((r) => r.failed).length})`);
  // the gate is the LAUNCH age from GMGN token info (cached, reused by the read): a trenches row's created_timestamp is
  // the GRADUATION time (3 Oct: equal to complete_timestamp on every row, 0 on some; FILLED launched ~15h before it
  // graduated and slipped in), and a migrated coin's open_timestamp is its pool's
  const mcap = (t: Record<string, unknown>) => num(t.market_cap || t.usd_market_cap);
  // a Karma caller's coin has no board row (no mcap yet): the live check below decides
  for (const m of [...found.keys()]) if (avoided(m)) { console.log(`skip ${m}: ${avoided(m)}`); found.delete(m); }
  const pre = [...found.entries()].filter(([, f]) => (mcap(f.row) >= UNIVERSE.minMcap || f.via.some((v) => v.startsWith("karma_caller"))) && !num(f.row.is_honeypot));
  const spot: typeof pre = [];
  let infoFails = 0, noPair = 0;
  for (const e of pre) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(e[0])) continue; // a Karma caller's EVM call (0x…): not a Solana coin
    // trending and signal rows carry the launch time; only trench rows (graduation time) and Karma calls need a lookup
    const trusted = e[1].via.some((v) => v.startsWith("trending") || v.startsWith("gecko_") || v === "signals") && num(e[1].row.creation_timestamp) > 0;
    // GMGN token info for coins with no board row (Karma callers' buys); when it fails, the DexScreener pair's creation below
    const info = trusted ? { creation_timestamp: e[1].row.creation_timestamp, price: { volume_1h: e[1].row.volume } } as Record<string, unknown>
      : (await tokenInfo(e[0], "sol", 60).catch(() => (infoFails++, null))) as Record<string, unknown> | null;
    // the LIVE mcap: board and trenches rows lag, and a coin rugged since it was listed is not a question any more
    // (3 Oct: Gemini read at $2k against a $500k listing, DUST at $82k with no pool, 제로 at $0)
    const live = await dexPair(e[0]), sym = String(e[1].row.symbol ?? e[0].slice(0, 6));
    // 5 Oct: "live mcap $0" was printed both for a dead coin and for one nobody could price, which read the same
    if (!live) { noPair++; console.log(`skip ${sym}: no live pair (DexScreener doesn't list it, GMGN has no pool or price)`); continue; }
    const pairBorn = num((live as any).pairCreatedAt) ? Math.floor(num((live as any).pairCreatedAt) / 1000) : 0;
    const born = num(info?.creation_timestamp) || pairBorn;
    if (!born) continue;
    e[1].row = { ...e[1].row, creation_timestamp: born, volume_1h_usd: num((info?.price as Record<string, unknown> | undefined)?.volume_1h) };
    if ((Date.now() / 1000 - born) / 3600 < UNIVERSE.minAgeH) continue;
    // a bonding-curve pair reports no liquidity: mcap decides there
    if (num(live.marketCap) < UNIVERSE.minMcap || (live.liquidity?.usd !== undefined && live.liquidity.usd < 10_000)) { console.log(`skip ${sym}: live mcap $${Math.round(num(live.marketCap))}, liquidity $${Math.round(num(live.liquidity?.usd))}`); continue; }
    const tx = (live as any).txns?.h1, fake = fakeMarket({ mcap: live.marketCap, liq: live.liquidity?.usd, vol1h: live.source === "dexscreener" ? num(live.volume?.h1) : undefined, buys1h: tx?.buys, sells1h: tx?.sells });
    if (fake) { console.log(`skip ${sym}: ${fake}, not a market`); continue; }
    e[1].row = { ...e[1].row, market_cap: live!.marketCap, _live: live, volume_1h_usd: num(live!.volume?.h1) || e[1].row.volume_1h_usd }; // rank on live 1h volume (a 1m/5m board row's volume is that window's)
    spot.push(e);
  }
  // ranked by the last hour's traded USD (GMGN, all trades), top n
  spot.sort((a, b) => num(b[1].row.volume_1h_usd) - num(a[1].row.volume_1h_usd)).splice(n);
  console.log(`${found.size} coins found (trending ${[...found.values()].filter((f) => f.via.some((v) => v.startsWith("trending"))).length}, trenches ${[...found.values()].filter((f) => f.via.some((v) => v.startsWith("trenches"))).length}, signals ${[...found.values()].filter((f) => f.via.includes("signals")).length}, gecko ${[...found.values()].filter((f) => f.via.some((v) => v.startsWith("gecko_"))).length}), ${spot.length} in the universe (>= ${UNIVERSE.minAgeH}h old, $${UNIVERSE.minMcap / 1000}k+)${noPair ? ` · ${noPair} with no live pair` : ""} · discovery ${Math.round((Date.now() - t0) / 1000)}s`);
  const out: Awaited<ReturnType<typeof spotRead | typeof lpRead>>[] = [];
  // 3 reads at a time: each read mostly waits on the per-source pacers (GMGN, Gecko, DexScreener), which are shared
  // process-wide, so overlap costs no extra rate budget (3 Oct: 65s a read one by one, 50 coins = most of the hour)
  const partial = path.join(process.cwd(), "data", "quant", `${new Date().toISOString().slice(0, 16).replace(/:/g, "")}.partial.json`);
  mkdirSync(path.dirname(partial), { recursive: true });
  // stage 1: the screen, every coin (RPC + DexScreener + Gecko, no GMGN)
  const screens: ReturnType<typeof screenRead>[] = [];
  for (const [mint, f] of spot) {
    const sc = f.row._live ? screenRead(mint, String(f.row.symbol ?? "?"), f.row._live as Pair, f.row) : null;
    if (sc) { sc.discovered_via = f.via; screens.push(sc); }
  }
  const lf = await bundleTokens(screens.map((s) => s.mint)).catch(() => new Map());
  for (const sc of screens) sc.launch_forensics = launchForensics(lf.get(sc.mint));
  console.log(`screen: ${screens.length} coins in ${Math.round((Date.now() - t0) / 1000)}s · isitbundled scanned ${screens.filter((s) => s.launch_forensics).length}`);
  for (const sc of screens) console.log(`  ${String(sc.symbol).padEnd(12)} ${sc.age_hours}h $${Math.round((sc.mcap_usd ?? 0) / 1e3)}k · 1h vol $${Math.round(num(sc.volume_usd?.h1) / 1e3)}k ${sc.txns_1h ? `${sc.txns_1h.buys}b/${sc.txns_1h.sells}s` : ""} · holders ${sc.gmgn.holders ?? "-"} top10 ${sc.gmgn.top10 !== null ? Math.round(sc.gmgn.top10 * 100) + "%" : "-"} (dump leaves ${sc.exit_impact_top10_price_left_pct ?? "-"}%) bundler ${sc.gmgn.bundler !== null ? Math.round(sc.gmgn.bundler * 100) + "%" : "-"} rug ${sc.gmgn.rug_ratio?.toFixed(2) ?? "-"} smart ${sc.gmgn.smart ?? "-"} · ${sc.price_change?.h1 ?? "-"}% 1h${sc.launch_forensics ? ` · bundled ${sc.launch_forensics.bundled_pct ?? "-"}%${sc.launch_forensics.launch_tool ? ` via ${sc.launch_forensics.launch_tool}` : ""}, dev ${sc.launch_forensics.dev_launches_7d ?? "-"} launches/7d, insiders hold ${sc.launch_forensics.insiders_hold_pct ?? "-"}%, risk ${sc.launch_forensics.risk ?? "-"}` : ""}`);
  out.push(...(screens as never[]));
  // stage 2: deep dives for the top DEEP by 1h volume, plus every coin a Karma top caller called in the window
  // (fake markets never got this far: the gate drops them)
  const quiet = (f: { row: Record<string, unknown> }) => { const l = f.row._live as Pair | undefined; return num(l?.marketCap) > 2000 * Math.max(1, num(l?.volume?.h1)); };
  const deep = new Set(spot.filter(([, f]) => !quiet(f)).slice(0, deepN).map(([m]) => m));
  if (deepN === DEEP) for (const [m] of spot) if (karmaCalls.has(m)) deep.add(m);
  const queue = spot.filter(([m]) => deep.has(m));
  console.log(`deep dive: ${queue.length} coins (top ${deepN} by 1h volume + ${[...karmaCalls.keys()].filter((m) => deep.has(m)).length} Karma-called)`);
  const worker = async () => { for (let e = queue.shift(); e; e = queue.shift()) await readOne(e[0], e[1]); };
  const readOne = async (mint: string, f: { row: Record<string, unknown>; via: string[] }) => {
    const sym = String(f.row.symbol ?? "?");
    const r = await spotRead(mint, sym, { ...f.row, karma_callers: karmaCalls.get(mint) ?? [] }).catch((e) => (console.log(`spot ${sym}: ${(e as Error).message}`), null));
    if (r) {
      (r.dossier as Record<string, unknown>).discovered_via = f.via;
      out.push(r);
      writeFileSync(partial, JSON.stringify(out)); // a stopped sweep keeps what it read (3 Oct: killing one lost 10 reads)
      // the smallest group that can rug it alone (top100 dumping together always can: it says nothing)
      const alone = r.dossier.exit_impact?.groups.filter((g) => g.wallets && g.group !== "top100" && g.price_left_pct <= 100 - RUG.drop * 100).sort((a, b) => a.wallets - b.wallets)[0];
      const kc = karmaCalls.get(mint);
      if (kc?.length) console.log(`  bought by Karma callers: ${kc.map((c) => `@${c.handle} ${c.grade} ${c.karma} $${c.bought_usd} ${c.minutes_ago}m ago${c.sells ? `, ${c.sells} sells since` : ""}`).join(", ")}`);
      console.log(`spot ${sym} ${spotLine(r)} · ${alone ? `${alone.group} (${alone.wallets} wallets, ${alone.supply_pct}% of supply) can rug it alone` : "no single group can rug it alone"}`);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  rmSync(partial, { force: true });
  console.log(timingSummary(out as H[]));
  lookoutFromSweep(screens, out as H[]);
  if (!withLp) return out;
  const lp = ((await pools({ sortBy: "fee_tvl_ratio_1h:desc", filterBy: LP_FILTER, pageSize: 100 }).catch((e) => (console.log(`lp: Meteora failed: ${(e as Error).message}`), { data: [] as Pool[] }))).data)
    .filter((p) => p.token_y.address === "So11111111111111111111111111111111111111112" && !p.is_blacklisted && p.fee_tvl_ratio["1h"] > 0).slice(0, 15);
  console.log(`${lp.length} Meteora pools with the best fee/TVL in the last hour`);
  for (const p of lp) {
    const r = await lpRead(p).catch((e) => (console.log(`lp ${p.name}: ${(e as Error).message}`), null));
    if (r) out.push(r), console.log(`lp ${p.name} done`);
  }
  return out;
}

/** The coin's Meteora DLMM pool that pays best now (fee/TVL 24h, at least $10k TVL), if any. */
/** The pool an LP would actually use: the deepest SOL pair (11 Oct: by fee/TVL, bestPool picked SI's $64k pool over its
 *  $957k one, and the LP backtest found the top fee/TVL pools are where SOL-below loses most). */
const deepestPool = async (mint: string) =>
  (await pools({ filterBy: `token_x=${mint} && token_y=So11111111111111111111111111111111111111112 && tvl>=10000`, sortBy: "tvl:desc", pageSize: 3 }).catch(() => ({ data: [] as Pool[] }))).data[0] ?? null;
const bestPool = async (mint: string) =>
  (await pools({ filterBy: `token_x=${mint} && tvl>=10000`, sortBy: "fee_tvl_ratio_24h:desc", pageSize: 3 }).catch(() => ({ data: [] as Pool[] }))).data[0] ?? null;

/** The GMGN board as it is: the top trending coins of the last hour at ANY age, each with a spot and (if it has a
 *  Meteora pool) an LP verdict. Pedro, 2 Oct: "what about the current trending coins on gmgn?" */
async function board(n = 20) {
  const top = (await trending("1h", 100)).filter((t) => !num(t.is_honeypot)).slice(0, n);
  console.log(`top ${top.length} of GMGN's 1h board`);
  const out: Awaited<ReturnType<typeof spotRead | typeof lpRead>>[] = [];
  for (const t of top) {
    const s = await spotRead(String(t.address), String(t.symbol), t).catch((e) => (console.log(`spot ${t.symbol}: ${(e as Error).message}`), null));
    if (s) out.push(s);
    const p = await bestPool(String(t.address));
    if (p) { const l = await lpRead(p).catch(() => null); if (l) out.push(l); }
    console.log(`${t.symbol} done${p ? " (+LP)" : ""}`);
  }
  return out;
}

// ---------- outcomes and the calls ledger (11 Oct) ----------
/** Pedro, 11 Oct: "how can we improve the model if this doesn't happen?" The 1h drop score was the only feedback. Every
 *  saved read (sweep deep dives, screen rows, Pedro's coin reads) and every logged call now gets its path over 6h, 24h and
 *  72h from Gecko hourly candles of the pool read (pinned to the coin): high, low, end, and +50%-before-35% within 24h,
 *  the upside question. One call per pool covers ~100h of reads; reads are revisited until their 72h are in.
 *  data/quant/outcomes.json, keyed like scores.json (file:mint) and calls (call:<id>). */
const OUT_H = [6, 24, 72] as const;
type Path = { t: number; h: number; l: number; c: number }[];
const TOUCH = { up: [10, 15, 25, 50], down: [10, 15, 20, 35] };
/** Did a bracket hit its take-profit first? From the touch grid; null when the read has no grid yet. */
export const upFirst = (h24: H | undefined, up: number, down: number) => {
  const t = h24?.touch; if (!t) return null;
  const u = t[`u${up}`], d = t[`d${down}`];
  return u != null && (d == null || u < d);
};
function pathStats(cs: Path, t0: number, p0: number) {
  const o: H = {};
  for (const h of OUT_H) {
    const w = cs.filter((c) => c.t >= t0 - 3599 && c.t < t0 + h * 3600);
    if (!w.length || cs[cs.length - 1].t < t0 + (h - 1) * 3600) continue; // window not over yet
    const up = w.findIndex((c) => c.h >= (1 + UPSIDE.up) * p0), dn = w.findIndex((c) => c.l <= (1 - UPSIDE.down) * p0);
    o[`h${h}`] = { max: r3(Math.max(...w.map((c) => c.h)) / p0 - 1), min: r3(Math.min(...w.map((c) => c.l)) / p0 - 1), end: r3(w[w.length - 1].c / p0 - 1), up50_first: up >= 0 && (dn < 0 || up < dn), down35: dn >= 0 };
    // first-touch hour of a grid of levels (17 Oct), so any bracket can be graded later: "+25% before -20%" = u25 < d20.
    // On 1h candles both inside one candle is ambiguous: graded as the stop first (the conservative read).
    if (h === 24) o.h24.touch = Object.fromEntries([...TOUCH.up.map((x) => [`u${x}`, w.findIndex((c) => c.h >= (1 + x / 100) * p0)]), ...TOUCH.down.map((x) => [`d${x}`, w.findIndex((c) => c.l <= (1 - x / 100) * p0)])].map(([k, i]) => [k, (i as number) < 0 ? null : Math.max(0, Math.round((w[i as number].t - t0) / 3600))]));
  }
  return o;
}
const CALLS_FILE = () => path.join(process.cwd(), "data", "quant", "calls.json");
type Call = { id: string; at: number; mint: string; symbol: string; pair: string; price_usd: number; mcap_usd?: number; action: string; grade: string; by: string; note: string; pool?: string; tvl_usd?: number; base_fee_pct?: number };
const loadCalls = (): Call[] => { try { return JSON.parse(readFileSync(CALLS_FILE(), "utf8")); } catch { return []; } };
const CALL_ACTIONS = ["avoid", "buy", "sol_below", "token_above", "skip", "watch", "asked"];

export async function logCall(mint: string, action: string, grade: string, by: string, note: string) {
  if (!CALL_ACTIONS.includes(action)) throw new Error(`action must be one of ${CALL_ACTIONS.join(", ")}`);
  const live = await dexPair(mint);
  if (!live) throw new Error(`no live pair for ${mint}`);
  if (action !== "avoid" && action !== "skip" && action !== "asked" && avoided(mint)) throw new Error(`${action} refused: ${avoided(mint)}`);
  if (action !== "avoid" && action !== "skip" && action !== "asked" && belowFloor(Number((live as any).marketCap ?? (live as any).fdv ?? 0))) throw new Error(`${action} refused: ${floorWhy(Number((live as any).marketCap ?? (live as any).fdv ?? 0))}`);
  const sym = (live as any).baseToken?.symbol ?? (((await tokenInfo(mint).catch(() => ({}))) as { symbol?: string }).symbol ?? "?");
  const c: Call = { id: `${Date.now().toString(36)}-${mint.slice(0, 4)}`, at: Math.floor(Date.now() / 1000), mint, symbol: sym, pair: live.pairAddress, price_usd: Number(live.priceUsd), mcap_usd: Math.round(Number((live as any).marketCap ?? (live as any).fdv ?? 0)), action, grade, by, note };
  if (action === "sol_below" || action === "token_above") { const p = await deepestPool(mint).catch(() => null); if (p) Object.assign(c, { pool: p.address, tvl_usd: Math.round(p.tvl), base_fee_pct: p.pool_config.base_fee_pct }); }
  const all = loadCalls(); all.push(c);
  writeFileSync(CALLS_FILE(), JSON.stringify(all, null, 1));
  console.log(`logged ${c.id}: ${by} · ${action} ${sym} (${grade}) at $${c.price_usd}${c.pool ? ` · pool ${c.pool} TVL $${Math.round((c.tvl_usd ?? 0) / 1e3)}k` : ""}`);
  return c;
}

async function outcomes() {
  const dir = path.join(process.cwd(), "data", "quant"), file = path.join(dir, "outcomes.json");
  const done: Record<string, H> = (() => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } })();
  const now = Date.now() / 1000;
  const want: { key: string; pair: string; mint: string; t0: number; p0: number }[] = [];
  const reads = savedReads(dir), floor = floorOf(reads);
  for (const [key, x] of reads) if (!belowFloor(x.mcap) && x.pair && x.price_usd && (!done[key]?.h72 || (done[key]?.h24 && !done[key].h24.touch)) && num(done[key]?.tries) < 3 && now > x.read_at + 7 * 3600) want.push({ key, pair: x.pair, mint: x.mint, t0: x.read_at, p0: x.price_usd });
  for (const c of loadCalls()) { const key = `call:${c.id}`; if (floor.call(c) && (!done[key]?.h72 || (done[key]?.h24 && !done[key].h24.touch)) && num(done[key]?.tries) < 3 && now > c.at + 7 * 3600) want.push({ key, pair: c.pair, mint: c.mint, t0: c.at, p0: c.price_usd }); }
  const byPair = new Map<string, typeof want>();
  for (const w of want) byPair.set(w.pair, [...(byPair.get(w.pair) ?? []), w]);
  console.log(`outcomes: ${want.length} reads and calls to bring up to date, ${byPair.size} pools (only $${MIN_TRADE_MCAP / 1e6}M+ at read or call, floor.ts)`);
  let calls = 0;
  const settled: { key: string; mint: string; readAt: number; p0: number }[] = [];
  // 28 Oct: keyless Gecko ran ~12 s a call under the throttle (39 calls in 8 min, 70 min a run). Pedro: "we have gmgn and
  // other services we can use though". Two workers on one queue of pools: Gecko by pool, GMGN kline by mint (1h, its 6 s
  // gate); a pool GMGN comes back empty on goes back to the queue for Gecko.
  let pools = 0, gmgnCalls = 0;
  const queue = [...byPair].map(([pair, W]) => ({ pair, W, gmgnTried: false }));
  const fromGecko = async (pair: string, W: typeof want, before: number, need: number) => {
    const cs: Path = [];
    for (let i = 0; i < 4 && before > need; i++) {
      const j = await gecko<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(`/pools/${pair}/ohlcv/hour?aggregate=1&limit=100&before_timestamp=${Math.floor(before)}&token=${W[0].mint}`);
      calls++;
      const got = (j?.data?.attributes?.ohlcv_list ?? []).map(([t, , h, l, c]) => ({ t, h, l, c }));
      if (!got.length) break;
      cs.push(...got);
      before = Math.min(...got.map((c) => c.t));
    }
    return cs;
  };
  const fromGmgn = async (W: typeof want, before: number, need: number) => {
    const cs: Path = [];
    for (let i = 0; i < 4 && before > need; i++) {
      const page = await kline(W[0].mint, "1h", Math.floor(Math.max(need, before - 100 * 3600)), Math.floor(before)).catch(() => [] as Candle[]);
      gmgnCalls++;
      const got = page.map((c) => ({ t: Math.floor(c.time / 1000), h: +c.high, l: +c.low, c: +c.close }));
      if (!got.length) break;
      cs.push(...got);
      before = Math.min(...got.map((c) => c.t)) - 1;
    }
    return cs;
  };
  const settle = (W: typeof want, cs: Path) => {
    cs.sort((a, b) => a.t - b.t);
    for (const w of W) {
      const first = cs.find((c) => c.t >= w.t0 - 3600);
      if (!first) { done[w.key] = { ...(done[w.key] ?? {}), tries: num(done[w.key]?.tries) + 1 }; continue; }
      if (first.c / w.p0 > 3 || first.c / w.p0 < 1 / 3) { done[w.key] = { status: "price_mismatch", tries: 3 }; continue; }
      done[w.key] = { status: "ok", mint: w.mint, t0: w.t0, ...pathStats(cs, w.t0, w.p0) };
      if (!w.key.startsWith("call:") && done[w.key].h24?.touch) settled.push({ key: w.key, mint: w.mint, readAt: w.t0, p0: w.p0 });
    }
    if (++pools % 25 === 0) { console.log(`outcomes: ${pools}/${byPair.size} pools, ${calls} Gecko + ${gmgnCalls} GMGN calls`); writeFileSync(file, JSON.stringify(done, null, 1)); }
  };
  const worker = async (src: "gecko" | "gmgn") => {
    for (let q = src === "gmgn" ? queue.find((x) => !x.gmgnTried) : queue[0]; q; q = src === "gmgn" ? queue.find((x) => !x.gmgnTried) : queue[0]) {
      queue.splice(queue.indexOf(q), 1);
      const before = Math.min(now, Math.max(...q.W.map((w) => w.t0)) + 73 * 3600), need = Math.min(...q.W.map((w) => w.t0)) - 3600;
      if (src === "gmgn") {
        q.gmgnTried = true;
        const cs = await fromGmgn(q.W, before, need);
        if (cs.length) settle(q.W, cs); else queue.push(q);
      } else settle(q.W, await fromGecko(q.pair, q.W, before, need));
    }
  };
  await Promise.all([worker("gecko"), worker("gmgn")]);
  writeFileSync(file, JSON.stringify(done, null, 1));
  // the 24h outcome onto Karma's dexread rows (karmaFacts.ts): rug and the 60-minute 30% drop from scores.json first
  const sc: Record<string, H> = (() => { try { return JSON.parse(readFileSync(path.join(dir, "scores.json"), "utf8")); } catch { return {}; } })();
  const label = (k: string, h24: H) => sc[k]?.rug ? "rug" : sc[k]?.minutes_to_drop != null && sc[k].minutes_to_drop <= 60 ? "drop30_60m"
    : upFirst(h24, 25, 20) ? "up25_first" : h24.touch?.d20 != null && h24.touch.d20 >= 0 ? "down20_first" : "none";
  const wrote = await writeDexreadOutcomes(settled.map((x) => ({ mint: x.mint, readAt: x.readAt,
    outcome: { label: label(x.key, done[x.key].h24), checked_at: Math.floor(Date.now() / 1000), price_at_read: x.p0, max: done[x.key].h24.max, min: done[x.key].h24.min } }))).catch(() => 0);
  if (wrote) console.log(`outcomes: ${wrote} dexread rows in Karma got their 24h outcome`);
  console.log(`outcomes: ${calls} Gecko calls · ${Object.values(done).filter((x) => x.h24).length} with 24h, ${Object.values(done).filter((x) => x.h72).length} with 72h`);
  scoreboard(done, floor);
}

/** The calls, by who / action / grade, against everything read in the same days (the baseline a call has to beat). */
/** Pedro, 17 Oct: "we don't score any old calls sub 5 million mcap". A read is in at its own mcap; a call at its stored
 *  mcap, else its price times the coin's supply as the reads measured it (mcap / price); a call with neither is out. */
export const floorNow = () => floorOf(savedReads(path.join(process.cwd(), "data", "quant")));
function floorOf(reads: Map<string, Row>) {
  const supply = new Map<string, number>();
  for (const x of reads.values()) if (x.mcap > 0 && x.price_usd > 0) supply.set(x.mint, x.mcap / x.price_usd);
  const callMcap = (c: Call) => c.mcap_usd ?? (supply.has(c.mint) ? c.price_usd * supply.get(c.mint)! : 0);
  return { read: (key: string) => !belowFloor(reads.get(key)?.mcap ?? 0), call: (c: Call) => !belowFloor(callMcap(c)) };
}

function scoreboard(done: Record<string, H>, floor: ReturnType<typeof floorOf>) {
  const calls = loadCalls().filter(floor.call);
  const base = Object.entries(done).filter(([k, x]) => !k.startsWith("call:") && x.h24 && floor.read(k));
  const rate = (L: H[], f: (x: H) => boolean) => (L.length ? Math.round((L.filter(f).length / L.length) * 100) : 0);
  const mean = (L: H[], f: (x: H) => number) => (L.length ? Math.round((L.reduce((a, x) => a + f(x), 0) / L.length) * 100) : 0);
  console.log(`\nbaseline, every $${MIN_TRADE_MCAP / 1e6}M+ read with 24h in (${base.length}): +50% before -35% ${rate(base.map((e) => e[1]), (x) => x.h24.up50_first)}% · fell 35% ${rate(base.map((e) => e[1]), (x) => x.h24.down35)}% · mean end ${mean(base.map((e) => e[1]), (x) => x.h24.end)}%`);
  if (!calls.length) return console.log("calls ledger: empty (npm run quant -- call <mint> <action> <grade> [note])");
  const groups = new Map<string, H[]>();
  for (const c of calls) { const o = done[`call:${c.id}`]; const g = `${c.by} ${c.action} ${c.grade}`; groups.set(g, [...(groups.get(g) ?? []), { c, o }]); }
  console.log(`calls ledger: ${calls.length} calls`);
  for (const [g, L] of [...groups].sort()) {
    const S = L.filter((x) => x.o?.h24).map((x) => x.o);
    console.log(`  ${g.padEnd(28)} ${L.length} calls, ${S.length} with 24h in${S.length ? ` · +50% before -35% ${rate(S, (x) => x.h24.up50_first)}% · fell 35% ${rate(S, (x) => x.h24.down35)}% · mean end ${mean(S, (x) => x.h24.end)}%` : ""}`);
  }
}

// ---------- the drop model (11 Oct) ----------
/** A fitted P(30% drop in 60m) from the three inputs that every read has and that held up out of sample since 5 Oct:
 *  coin age (younger = riskier), buys in the last hour, the 6h price change. 31 drops support about 3 inputs (rule of
 *  thumb: ~10 events per input), so no more. Fit on the earlier 60% of reads, tested on the later 40% against Jev on the
 *  same reads; then refit on everything and saved (data/quant/drop-model.json) for the sweep to print next to Jev. */
const MODEL_FILE = () => path.join(process.cwd(), "data", "quant", "drop-model.json");
function modelX(x: Row) {
  const f = x.feats;
  const age = f["screen.age_hours"] ?? x.age_h, buys = f["screen.txns_1h.buys"] ?? x.buys1h ?? f["money_all_trades.1h.buys"], h6 = f["screen.price_change.h6"] ?? f["price_change.h6"];
  if (!(age > 0) || buys === undefined || h6 === undefined) return null;
  return [Math.log1p(age), Math.log1p(Math.max(0, buys)), Math.max(-1, Math.min(5, h6 / 100))];
}
export function fitLogit(X: number[][], y: number[], w: number[], l2 = 0.5) {
  const k = X[0].length, mu = Array.from({ length: k }, (_, j) => X.reduce((a, x) => a + x[j], 0) / X.length);
  const sd = Array.from({ length: k }, (_, j) => Math.sqrt(X.reduce((a, x) => a + (x[j] - mu[j]) ** 2, 0) / X.length) || 1);
  const Z = X.map((x) => x.map((v, j) => (v - mu[j]) / sd[j]));
  let b = Array(k + 1).fill(0);
  for (let it = 0; it < 3000; it++) {
    const g = Array(k + 1).fill(0);
    Z.forEach((z, i) => { const p = 1 / (1 + Math.exp(-(b[0] + z.reduce((a, v, j) => a + v * b[j + 1], 0)))); const e = (p - y[i]) * w[i]; g[0] += e; z.forEach((v, j) => (g[j + 1] += e * v)); });
    const W = w.reduce((a, x) => a + x, 0);
    b = b.map((bj, j) => bj - 0.5 * (g[j] / W + (j ? (l2 * bj) / W : 0)));
  }
  return { b, mu, sd };
}
export const modelP = (m: { b: number[]; mu: number[]; sd: number[] }, x: number[]) => 1 / (1 + Math.exp(-(m.b[0] + x.reduce((a, v, j) => a + ((v - m.mu[j]) / m.sd[j]) * m.b[j + 1], 0))));
export function loadDropModel() { try { return JSON.parse(readFileSync(MODEL_FILE(), "utf8")) as { b: number[]; mu: number[]; sd: number[]; test: Record<string, unknown> }; } catch { return null; } }

/** The same out-of-sample test, cut to the JUDGE slice ($5M+ at read): is the model any good where Pedro trades? */
function judgeSlice(test: { x: Row; y: number }[], P: number[], tw: number[]) {
  const I = test.map((_, i) => i).filter((i) => inJudge(test[i].x.mcap));
  const ev = I.filter((i) => test[i].y);
  const auc = ev.length && ev.length < I.length ? wAuc(I.map((i) => ({ s: P[i], y: !!test[i].y, w: tw[i] }))) : null;
  console.log(`  where Pedro trades (JUDGE, ${FLOOR}+ at read): ${I.length} test reads, ${ev.length} events${auc != null ? `, AUC ${auc.toFixed(2)}` : ""}${ev.length < 5 ? " · too few events to grade it there: the wider test stands in" : ""}`);
  return { n: I.length, events: ev.length, auc };
}

/** Every fit is kept (data/quant/models/<name>-<time>.json); it goes live only if its test earns trust (floor.ts TRUST).
 *  An untrusted fit never replaces a trusted live model; with no trusted model, the live file is marked untrusted and
 *  its number is not used (dropP returns null). */
function promote(name: string, live: string, m: H) {
  const verdict = trustOf(m.test);
  m.trusted = verdict.trusted; m.trust_why = verdict.why;
  const vdir = path.join(process.cwd(), "data", "quant", "models");
  mkdirSync(vdir, { recursive: true });
  writeFileSync(path.join(vdir, `${name}-${m.fitted_at.slice(0, 16).replace(/[-:]/g, "")}.json`), JSON.stringify(m, null, 1));
  const cur = (() => { try { return JSON.parse(readFileSync(live, "utf8")) as H; } catch { return null; } })();
  if (verdict.trusted || !cur?.trusted) {
    writeFileSync(live, JSON.stringify(m, null, 1));
    console.log(`  ${name} model: ${verdict.trusted ? "TRUSTED, live" : `NOT TRUSTED (${verdict.why.join("; ")}): live but its number is not used`}`);
  } else console.log(`  ${name} model: new fit NOT TRUSTED (${verdict.why.join("; ")}): kept as a candidate, the trusted ${cur.fitted_at?.slice(0, 16)} fit stays live`);
}

function dropModel() {
  const dir = path.join(process.cwd(), "data", "quant");
  const done: Record<string, H> = JSON.parse(readFileSync(path.join(dir, "scores.json"), "utf8"));
  const L = [...savedReads(dir).entries()].filter(([k, x]) => inLearn(x) && done[k]?.status === "ok")
    .map(([k, x]) => ({ x, X: modelX(x), y: done[k].min_ret <= -DROP.drop ? 1 : 0 })).filter((r) => r.X).sort((a, b) => a.x.read_at - b.x.read_at) as { x: Row; X: number[]; y: number }[];
  const wts = (R: typeof L) => { const per = new Map<string, number>(); for (const r of R) per.set(r.x.mint, (per.get(r.x.mint) ?? 0) + 1); return R.map((r) => 1 / per.get(r.x.mint)!); };
  const cut = Math.floor(L.length * 0.6), train = L.slice(0, cut), test = L.slice(cut);
  const m = fitLogit(train.map((r) => r.X), train.map((r) => r.y), wts(train));
  const tw = wts(test), P = test.map((r) => modelP(m, r.X));
  const base = train.reduce((a, r, i) => a + r.y * wts(train)[i], 0) / wts(train).reduce((a, x) => a + x, 0);
  const brier = (ps: number[]) => ps.reduce((a, p, i) => a + tw[i] * (p - test[i].y) ** 2, 0) / tw.reduce((a, x) => a + x, 0);
  const aucM = wAuc(test.map((r, i) => ({ s: P[i], y: !!r.y, w: tw[i] })));
  const J = test.map((r, i) => ({ r, i })).filter(({ r }) => typeof r.x.p_drop === "number");
  const aucJ = J.length ? wAuc(J.map(({ r, i }) => ({ s: r.x.p_drop!, y: !!r.y, w: tw[i] }))) : null, aucMJ = J.length ? wAuc(J.map(({ r, i }) => ({ s: P[i], y: !!r.y, w: tw[i] }))) : null;
  const drops = test.filter((r) => r.y).length;
  console.log(`drop model: train ${train.length} reads (to ${new Date(train[train.length - 1].x.read_at * 1000).toISOString().slice(0, 16)}), test ${test.length} reads after, ${drops} drops`);
  console.log(`  test AUC ${aucM?.toFixed(2)} · Brier ${brier(P).toFixed(3)} vs base rate ${brier(test.map(() => base)).toFixed(3)} (base ${(base * 100).toFixed(0)}%)`);
  if (J.length) console.log(`  on the ${J.length} test reads Jev answered (${J.filter(({ r }) => r.y).length} drops): model AUC ${aucMJ?.toFixed(2)} vs Jev ${aucJ?.toFixed(2)}`);
  const buckets = [[0, 0.1], [0.1, 0.25], [0.25, 0.5], [0.5, 1.01]];
  console.log(`  calibration on test: ${buckets.map(([a, b]) => { const I = P.map((p, i) => i).filter((i) => P[i] >= a && P[i] < b); return I.length ? `said ${Math.round(a * 100)}-${Math.round(Math.min(b, 1) * 100)}%: ${I.length} reads, ${Math.round((I.filter((i) => test[i].y).length / I.length) * 100)}% dropped` : null; }).filter(Boolean).join(" · ")}`);
  const judge = judgeSlice(test, P, tw);
  const full = fitLogit(L.map((r) => r.X), L.map((r) => r.y), wts(L));
  console.log(`  weights (standardized; + = more drops): age ${full.b[1].toFixed(2)}, buys 1h ${full.b[2].toFixed(2)}, 6h change ${full.b[3].toFixed(2)}`);
  const t = { auc: aucM, auc_jev_same_reads: aucJ, auc_model_same_reads: aucMJ, n: test.length, drops, events: drops, event_coins: new Set(test.filter((r) => r.y).map((r) => r.x.mint)).size, judge };
  promote("drop", MODEL_FILE(), { ...full, inputs: ["log1p(age_h)", "log1p(buys_1h)", "h6_change"], fitted_at: new Date().toISOString(), learn: LEARN, reads: L.length, test: t });
  upsideModel(L.map((r) => r.x));
  upside25Model(L.map((r) => r.x));
}

/**
 * The trade's own upside (Pedro, 18 Oct: "how can we strengthen that?"): +25% before -20% within 24h, from the
 * first-touch grid (outcomes.json h24.touch). The +50/-35 model reused the drop model's inputs and a target $2M+ coins
 * hit 13% of the time; on this target the screen (each input alone, later 40% of reads) gave 6h change 0.73, 1h change
 * 0.72, 6h volume 0.70, age 0.69 (younger), 1h buys 0.66. Staircase-family coins (Karma 3b6f4d7: one hand stepping the
 * price, momentum by construction) are left out of fit and test. Saved to data/quant/upside25-model.json through the
 * TRUST gate. Inputs: h6 change, log 6h volume, log age, log 1h buys.
 */
/** P(+25% before -20% in 24h) from the live upside25 model, or null when it is not trusted. */
export function upside25P(f: Record<string, number>, age_h: number, buys1h?: number) {
  const m = (() => { try { return JSON.parse(readFileSync(path.join(process.cwd(), "data", "quant", "upside25-model.json"), "utf8")); } catch { return null; } })();
  const X = upside25X(f, age_h, buys1h);
  if (!m?.trusted || !X) return null;
  const sc = (m.sign as number[]).reduce((a, g, j) => a + (g * (X[j] - m.score_mu[j])) / m.score_sd[j], 0);
  return +modelP(m, [sc]).toFixed(3);
}
export const STAIRCASE_FAMILY = new Set(["ATFS", "WOTF", "NODF", "AORP", "IQD", "GDF", "XBC", "ADP"]);
export function upside25X(f: Record<string, number>, age_h: number, buys1h?: number) {
  const h6 = f["screen.price_change.h6"] ?? f["price_change.h6"], v6 = f["screen.volume_usd.h6"], age = f["screen.age_hours"] ?? age_h, b = f["screen.txns_1h.buys"] ?? buys1h;
  if (h6 === undefined || v6 === undefined || !(age > 0) || b === undefined) return null;
  return [Math.max(-1, Math.min(5, h6 / 100)), Math.log1p(Math.max(0, v6)), Math.log1p(age), Math.log1p(Math.max(0, b))];
}
function upside25Model(rows: Row[]) {
  const O: Record<string, H> = (() => { try { return JSON.parse(readFileSync(path.join(process.cwd(), "data", "quant", "outcomes.json"), "utf8")); } catch { return {}; } })();
  const L = rows.filter((x) => !STAIRCASE_FAMILY.has(String(x.symbol ?? "").toUpperCase()))
    .map((x) => ({ x, X: upside25X(x.feats, x.age_h, x.buys1h), h: O[`${x.f}:${x.mint}`]?.h24 }))
    .filter((r) => r.X && r.h?.touch).map((r) => ({ ...r, X: r.X!, y: upFirst(r.h, 25, 20) ? 1 : 0 })).sort((a, b) => a.x.read_at - b.x.read_at);
  if (L.length < 60) return console.log(`upside25 model: ${L.length} reads with a touch grid, need 60`);
  const wts = (R: typeof L) => { const per = new Map<string, number>(); for (const r of R) per.set(r.x.mint, (per.get(r.x.mint) ?? 0) + 1); return R.map((r) => 1 / per.get(r.x.mint)!); };
  const cut = Math.floor(L.length * 0.6), train = L.slice(0, cut), test = L.slice(cut), tw = wts(test);
  // equal weights, scaled on the training reads only: the fitted 4-weight logit scored 0.58 on test because volume and
  // buys were noise in 4-11 Oct (AUC 0.52 / 0.55) and real only in 11-17 Oct; 6h change and youth held in both. One
  // score (z h6 + z volume - z age), then a single fitted slope turns it into a probability. Buys are reported, not used.
  const SIGN = [1, 1, -1, 0];
  const mu = SIGN.map((_, j) => train.reduce((a, r) => a + r.X[j], 0) / train.length), sd = SIGN.map((_, j) => Math.sqrt(train.reduce((a, r) => a + (r.X[j] - mu[j]) ** 2, 0) / train.length) || 1);
  const score = (X: number[]) => SIGN.reduce((a, g, j) => a + (g * (X[j] - mu[j])) / sd[j], 0);
  const m1 = fitLogit(train.map((r) => [score(r.X)]), train.map((r) => r.y), wts(train));
  const P = test.map((r) => modelP(m1, [score(r.X)]));
  const auc = wAuc(test.map((r, i) => ({ s: P[i], y: !!r.y, w: tw[i] })));
  const alone = ["h6 change", "6h volume", "age", "1h buys"].map((n, j) => `${n} ${wAuc(test.map((r, i) => ({ s: r.X[j], y: !!r.y, w: tw[i] })))?.toFixed(2)}`).join(", ");
  const hits = test.filter((r) => r.y).length;
  const buckets = [[0, 0.2], [0.2, 0.35], [0.35, 0.5], [0.5, 1.01]];
  console.log(`upside25 model (+25% before -20% in 24h, staircase family left out): train ${train.length}, test ${test.length} reads (${hits} hits, ${new Set(test.filter((r) => r.y).map((r) => r.x.mint)).size} coins) · test AUC ${auc?.toFixed(2)} · each input alone: ${alone}`);
  console.log(`  calibration on test: ${buckets.map(([a, b]) => { const I = P.map((_, i) => i).filter((i) => P[i] >= a && P[i] < b); return I.length ? `said ${Math.round(a * 100)}-${Math.round(Math.min(b, 1) * 100)}%: ${I.length} reads, ${Math.round((I.filter((i) => test[i].y).length / I.length) * 100)}% hit` : null; }).filter(Boolean).join(" · ")}`);
  const judge = judgeSlice(test, P, tw);
  // live: the same score scaled on all reads, one slope fitted on all reads
  const muA = SIGN.map((_, j) => L.reduce((a, r) => a + r.X[j], 0) / L.length), sdA = SIGN.map((_, j) => Math.sqrt(L.reduce((a, r) => a + (r.X[j] - muA[j]) ** 2, 0) / L.length) || 1);
  const scoreA = (X: number[]) => SIGN.reduce((a, g, j) => a + (g * (X[j] - muA[j])) / sdA[j], 0);
  const full = fitLogit(L.map((r) => [scoreA(r.X)]), L.map((r) => r.y), wts(L));
  console.log(`  equal-weight score (z 6h change + z 6h volume - z age), slope ${full.b[1].toFixed(2)}, intercept ${full.b[0].toFixed(2)}`);
  promote("upside25", path.join(process.cwd(), "data", "quant", "upside25-model.json"), { ...full, kind: "equal-weight score", sign: SIGN, score_mu: muA, score_sd: sdA, inputs: ["h6_change", "log1p(volume_6h_usd)", "log1p(age_h)", "log1p(buys_1h) (unused)"], target: "+25% before -20% in 24h", fitted_at: new Date().toISOString(), learn: LEARN, reads: L.length, test: { auc, n: test.length, hits, events: hits, event_coins: new Set(test.filter((r) => r.y).map((r) => r.x.mint)).size, judge } });
}

/** The upside question (+50% before -35% within 24h) on the same three inputs, from outcomes.json; plus each input alone
 *  out of sample, so we see which way each one points before trusting the fit. Saved to data/quant/upside-model.json. */
function upsideModel(rows: Row[]) {
  const O: Record<string, H> = (() => { try { return JSON.parse(readFileSync(path.join(process.cwd(), "data", "quant", "outcomes.json"), "utf8")); } catch { return {}; } })();
  const L = rows.map((x) => ({ x, X: modelX(x), o: O[`${x.f}:${x.mint}`] })).filter((r) => r.X && r.o?.h24).map((r) => ({ ...r, X: r.X!, y: r.o.h24.up50_first ? 1 : 0 })).sort((a, b) => a.x.read_at - b.x.read_at);
  if (L.length < 60) return console.log(`upside model: ${L.length} reads with 24h outcomes, need 60 (run npm run quant -- outcomes)`);
  const wts = (R: typeof L) => { const per = new Map<string, number>(); for (const r of R) per.set(r.x.mint, (per.get(r.x.mint) ?? 0) + 1); return R.map((r) => 1 / per.get(r.x.mint)!); };
  const cut = Math.floor(L.length * 0.6), train = L.slice(0, cut), test = L.slice(cut), tw = wts(test);
  const m = fitLogit(train.map((r) => r.X), train.map((r) => r.y), wts(train));
  const P = test.map((r) => modelP(m, r.X));
  const auc = wAuc(test.map((r, i) => ({ s: P[i], y: !!r.y, w: tw[i] })));
  const alone = ["age", "buys 1h", "6h change"].map((n, j) => `${n} ${wAuc(test.map((r, i) => ({ s: r.X[j], y: !!r.y, w: tw[i] })))?.toFixed(2)}`).join(", ");
  const ups = test.filter((r) => r.y).length;
  console.log(`upside model (+50% before -35% in 24h): train ${train.length}, test ${test.length} reads (${ups} hits, ${new Set(test.filter((r) => r.y).map((r) => r.x.mint)).size} coins) · test AUC ${auc?.toFixed(2)} · each input alone (AUC, higher value → more hits): ${alone}`);
  const full = fitLogit(L.map((r) => r.X), L.map((r) => r.y), wts(L));
  console.log(`  weights (standardized; + = more hits): age ${full.b[1].toFixed(2)}, buys 1h ${full.b[2].toFixed(2)}, 6h change ${full.b[3].toFixed(2)}`);
  const judge = judgeSlice(test, P, tw);
  promote("upside", path.join(process.cwd(), "data", "quant", "upside-model.json"), { ...full, fitted_at: new Date().toISOString(), learn: LEARN, reads: L.length, test: { auc, n: test.length, hits: ups, events: ups, event_coins: new Set(test.filter((r) => r.y).map((r) => r.x.mint)).size, judge } });
}

// ---------- the lookout (Pedro, 11 Oct) ----------
/** "When I tell you to run a full sweep, you have some coins you say are not the right moment to ape in because they are
 *  too unpredictable at the moment. This might be a coin I need to reanalyze in the future ... Once the rug does happen
 *  some coins tend to stabilize and then pick up again. That's where I want to be: in the stables." And the answer is only
 *  ever two things per coin: are we doing an LP, yes/no; is this coin worth it, yes/no. Pedro does the final check.
 *
 *  Every sweep adds the coins it calls too hot (drop model >= LOOK.addModelP, Jev >= LOOK.addJev, or an avoid call) to
 *  data/quant/lookout.json for LOOK.keepDays. `lookout` re-reads each one: the chart since it was added (GMGN 1h), what
 *  the insiders, flagged and serial-bundler wallets hold now against then (isitbundled), the dev's cash flow, the drop
 *  model now, and the deepest SOL Meteora pool. Thresholds are my defaults, Pedro hasn't set them. */
const LOOK = { addModelP: 0.25, addJev: 0.35, keepDays: 7, minBaseH: 12, maxBand12h: 0.35, minFall: 0.5, minVol12hUsd: 20_000, minLiqUsd: 20_000, bundlesOutPct: 2, maxModelP: 0.1, lpMinTvlUsd: 30_000, lpMaxSwing6h: 0.4 };
const LOOK_FILE = () => path.join(process.cwd(), "data", "quant", "lookout.json");
type Look = { mint: string; symbol: string; added_at: number; added_price: number; reason: string; at_add: { insiders_hold_pct: number | null; flagged_hold_pct: number | null; serial_bundlers_hold_pct: number | null } };
const loadLook = (): Look[] => { try { return JSON.parse(readFileSync(LOOK_FILE(), "utf8")); } catch { return []; } };
const saveLook = (L: Look[]) => writeFileSync(LOOK_FILE(), JSON.stringify(L, null, 1));
function addLook(L: Look[], x: Omit<Look, "added_at">) {
  const i = L.findIndex((l) => l.mint === x.mint);
  if (i >= 0) { L[i].reason = `${L[i].reason}; ${x.reason}`.slice(0, 300); return false; }
  L.push({ ...x, added_at: Math.floor(Date.now() / 1000) });
  return true;
}
/** P(30% drop in 60m) from the saved drop model, on fields every screen row and live pair has. */
export function dropP(age_h: number, buys1h: number, h6pct: number) {
  const m = loadDropModel() as (ReturnType<typeof loadDropModel> & { trusted?: boolean }) | null;
  return m?.trusted ? modelP(m, [Math.log1p(age_h), Math.log1p(Math.max(0, buys1h)), Math.max(-1, Math.min(5, h6pct / 100))]) : null;
}

function lookoutFromSweep(screens: H[], reads: H[]) {
  const L = loadLook().filter((l) => Date.now() / 1000 - l.added_at < LOOK.keepDays * 86400);
  const avoided = new Set(loadCalls().filter((c) => c.action === "avoid" && Date.now() / 1000 - c.at < 86400).map((c) => c.mint));
  let added = 0;
  for (const sc of screens) {
    const p = dropP(num(sc.age_hours), num(sc.txns_1h?.buys), num(sc.price_change?.h6));
    const deep = reads.find((r) => r.kind === "spot" && r.dossier?.mint === sc.mint);
    const jev = num(deep?.jev?.drop_1h?.noul);
    const why = [p !== null && p >= LOOK.addModelP ? `drop model ${Math.round(p * 100)}%` : null, jev >= LOOK.addJev ? `Jev ${jev}` : null, avoided.has(sc.mint) ? "avoid call" : null].filter(Boolean);
    if (!why.length) continue;
    const lf = sc.launch_forensics, kb = deep?.dossier?.known_bundlers_in_top100;
    if (addLook(L, { mint: sc.mint, symbol: sc.symbol, added_price: num(sc.price_usd), reason: `${new Date().toISOString().slice(5, 16)} sweep: ${why.join(", ")}`, at_add: { insiders_hold_pct: lf?.insiders_hold_pct ?? null, flagged_hold_pct: lf?.flagged_hold_pct ?? null, serial_bundlers_hold_pct: kb?.serial_bundlers_hold_pct ?? null } })) added++;
  }
  saveLook(L);
  console.log(`lookout: ${added} added, ${L.length} on the list (npm run quant -- lookout to re-check them)`);
}

/** The chart since the coin went on the list (or the last 4 days, whichever is longer): did it fall, find a floor, hold it? */
function lookShape(cs: C[]) {
  if (cs.length < 24) return { state: "too new", why: "fewer than 24 hourly candles" } as H;
  const pk = cs.reduce((b, c, i, a) => (c.h > a[b].h ? i : b), 0), after = cs.slice(pk);
  const lo = after.reduce((b, c, i, a) => (c.l < a[b].l ? i : b), 0), low = after[lo].l, price = cs[cs.length - 1].c;
  const last12 = cs.slice(-12), prev12 = cs.slice(-24, -12), vol = (a: C[]) => a.reduce((x, c) => x + c.v, 0);
  const x = {
    fall_from_peak: r3(1 - low / cs[pk].h), low_hours_ago: after.length - 1 - lo, above_low: r3(price / low - 1),
    band_12h: r3(Math.max(...last12.map((c) => c.h)) / Math.min(...last12.map((c) => c.l)) - 1),
    lows_6h_vs_prior_6h: r3(Math.min(...cs.slice(-6).map((c) => c.l)) / Math.min(...cs.slice(-12, -6).map((c) => c.l)) - 1),
    ret_6h: r3(price / cs[cs.length - 7].c - 1), volume_12h_usd: Math.round(vol(last12)), volume_12h_vs_prior: r3(vol(last12) / Math.max(1, vol(prev12))),
  };
  const state = x.volume_12h_usd < LOOK.minVol12hUsd ? "dead" : x.fall_from_peak! < LOOK.minFall ? "no real fall yet" : x.low_hours_ago < LOOK.minBaseH ? "still falling"
    : x.ret_6h! >= 0.15 && x.volume_12h_vs_prior! >= 1.2 && x.lows_6h_vs_prior_6h! >= 0 ? "picking up" : x.band_12h! <= LOOK.maxBand12h && x.lows_6h_vs_prior_6h! >= -0.05 ? "stabilizing" : "choppy";
  return { state, ...x } as H;
}

async function lookout() {
  const args = process.argv.slice(3);
  const L = loadLook().filter((l) => Date.now() / 1000 - l.added_at < LOOK.keepDays * 86400);
  if (args[0] === "add" && args[1]) {
    const live = await dexPair(args[1]);
    const t = launchForensics((await bundleTokens([args[1]]).catch(() => new Map())).get(args[1]));
    addLook(L, { mint: args[1], symbol: String((live as any)?.baseToken?.symbol ?? "?"), added_price: Number(live?.priceUsd ?? 0), reason: `added by Pedro${args[2] ? `: ${args.slice(2).join(" ")}` : ""}`, at_add: { insiders_hold_pct: t?.insiders_hold_pct ?? null, flagged_hold_pct: t?.flagged_hold_pct ?? null, serial_bundlers_hold_pct: null } });
    saveLook(L);
    return console.log(`lookout: ${L.length} coins on the list`);
  }
  if (args[0] === "seed") { // fill from a saved sweep (the latest by default)
    const dir = path.join(process.cwd(), "data", "quant"), f = args[1] ?? readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\dT\d{4}\.json$/.test(f)).sort().pop()!;
    const a = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as H[];
    return lookoutFromSweep(a.filter((r) => r.kind === "screen"), a);
  }
  if (!L.length) return console.log("lookout: empty (a full sweep fills it, or npm run quant -- lookout add <mint> [why])");
  const bt = await bundleTokens(L.map((l) => l.mint)).catch(() => new Map());
  console.log(`lookout: ${L.length} coins · LP = SOL-only below the price; coin = worth buying now. Your final check decides.\n`);
  const yes: string[] = [];
  for (const l of L) {
    const now = Math.floor(Date.now() / 1000), live = await dexPair(l.mint);
    const tag = `${l.symbol} ${l.mint.slice(0, 4)}…${l.mint.slice(-4)}`; // two coins can share a ticker (11 Oct: two DOPEs)
    if (!live) { console.log(`${tag.padEnd(22)} LP no · coin no · no live pair (dead or delisted)`); continue; }
    const from = Math.min(l.added_at - 24 * 3600, now - 96 * 3600);
    const cs = ((await kline(l.mint, "1h", from, now).catch(() => [])) as Candle[]).map((c) => ({ t: c.time / 1000, o: +c.open, h: +c.high, l: +c.low, c: +c.close, v: +c.volume })).sort((a, b) => a.t - b.t);
    const sh = lookShape(cs);
    const lf = launchForensics(bt.get(l.mint));
    const top = await holders(l.mint).catch(() => [] as H[]);
    const kb = await knownBundlersInTop(l.mint, top as H[]).catch(() => null);
    const dev = await devCashflow(lf?.dev ?? null).catch(() => null);
    const tx = (live as any).txns?.h1 ?? {}, age = num((live as any).pairCreatedAt) ? (now * 1000 - num((live as any).pairCreatedAt)) / 3.6e6 : 999;
    const p = dropP(age, num(tx.buys), num(live.priceChange?.h6));
    const liq = num(live.liquidity?.usd), cashout = num(dev?.to_exchange_or_service_sol);
    const insiders = lf?.insiders_hold_pct ?? null, flagged = lf?.flagged_hold_pct ?? null, serial = kb?.serial_bundlers_hold_pct ?? null;
    const bundlesOut = [insiders, flagged, serial].every((v) => v === null || v <= LOOK.bundlesOutPct) && lf !== null;
    const stable = sh.state === "stabilizing" || sh.state === "picking up";
    const floor = belowFloor(num(live.marketCap)) ? floorWhy(num(live.marketCap)) : null;
    const coinNo = [floor, !stable ? sh.state : null, !bundlesOut ? (lf ? `bundles not out (insiders ${insiders ?? "-"}%, flagged ${flagged ?? "-"}%, serial bundlers ${serial ?? "-"}%)` : "launch not scanned by isitbundled") : null,
      cashout > 50 ? `dev sent ${Math.round(cashout)} SOL to exchanges in 7d` : null, p !== null && p > LOOK.maxModelP ? `drop risk ${Math.round(p * 100)}%` : null, liq < LOOK.minLiqUsd ? `liquidity $${Math.round(liq / 1e3)}k` : null].filter(Boolean) as string[];
    const pool = await deepestPool(l.mint).catch(() => null);
    const swing6 = cs.length >= 6 ? Math.max(...cs.slice(-6).map((c) => c.h)) / Math.min(...cs.slice(-6).map((c) => c.l)) - 1 : 9;
    const lpNo = [floor, !stable ? sh.state : null, !bundlesOut ? "bundles not out" : null, cashout > 50 ? "dev cashing out" : null, !pool ? "no SOL Meteora pool" : pool.tvl < LOOK.lpMinTvlUsd ? `pool TVL $${Math.round(pool.tvl / 1e3)}k` : null, swing6 > LOOK.lpMaxSwing6h ? `6h swing ${Math.round(swing6 * 100)}%` : null].filter(Boolean) as string[];
    const since = l.added_price ? Number(live.priceUsd) / l.added_price - 1 : null;
    console.log(`${tag.padEnd(22)} LP ${lpNo.length ? "no " : "YES"} · coin ${coinNo.length ? "no " : "YES"} · ${sh.state}${sh.fall_from_peak !== undefined ? ` (fell ${Math.round(num(sh.fall_from_peak) * 100)}%, low ${sh.low_hours_ago}h ago, 12h band ${Math.round(num(sh.band_12h) * 100)}%, vol 12h $${Math.round(num(sh.volume_12h_usd) / 1e3)}k x${sh.volume_12h_vs_prior})` : ""} · ${since === null ? "" : `${since >= 0 ? "+" : ""}${Math.round(since * 100)}% since added · `}insiders ${insiders ?? "-"}%${l.at_add.insiders_hold_pct !== null ? ` (was ${l.at_add.insiders_hold_pct}%)` : ""}, serial bundlers ${serial ?? "-"}% · drop risk ${p === null ? "-" : Math.round(p * 100) + "%"}`);
    const reasons = [...new Set([...coinNo, ...lpNo.filter((r) => !coinNo.some((c) => c.startsWith(r.split(" (")[0].slice(0, 12))))])];
    if (pool && !lpNo.length) console.log(`${"".padEnd(22)} pool ${pool.address} (${pool.name}, TVL $${Math.round(pool.tvl / 1e3)}k, fee ${pool.pool_config.base_fee_pct}%)`);
    if (reasons.length) console.log(`${"".padEnd(22)} why not: ${reasons.join("; ")}`);
    console.log(`${"".padEnd(22)} ${l.mint} · on the list since ${new Date(l.added_at * 1000).toISOString().slice(5, 16)}: ${l.reason}`);
    if (!coinNo.length) { yes.push(`${tag} coin`); await logCall(l.mint, "buy", "weak", "claude", "lookout: stable after the dump, bundles out").catch(() => null); }
    if (!lpNo.length) { yes.push(`${tag} LP`); await logCall(l.mint, "sol_below", "weak", "claude", "lookout: stable after the dump, bundles out").catch(() => null); }
  }
  console.log(`\n${yes.length ? `yes: ${yes.join(", ")} (logged to the calls ledger, scored at 6h / 24h / 72h)` : "no yes today: nothing on the list has dumped, found a floor and lost its bundles yet"}`);
}

// ---------- walk-forward backtest (11 Oct) ----------
/** "Let's run a backtest to actually improve the model." For each sweep day D: learn ONLY from the days before D (choose
 *  the K inputs whose coin-weighted AUC sits furthest from 0.5 on that past, among inputs present on 70%+ of those reads;
 *  missing values take the past's median), fit, predict day D. Pool every day's predictions: that is the out-of-sample
 *  record, set against the fixed 3-input model run the same way, against Jev, and against the base rate. Done for the 1h
 *  drop (scores.json) and the 24h upside (+50% before -35%, outcomes.json). */
function walkForward() {
  const dir = path.join(process.cwd(), "data", "quant");
  const S: Record<string, H> = JSON.parse(readFileSync(path.join(dir, "scores.json"), "utf8"));
  const O: Record<string, H> = (() => { try { return JSON.parse(readFileSync(path.join(dir, "outcomes.json"), "utf8")); } catch { return {}; } })();
  const all = [...savedReads(dir).entries()].filter(([, x]) => inUniverse(x));
  const day = (x: Row) => new Date(x.read_at * 1000).toISOString().slice(0, 10);
  const run = (name: string, label: (k: string) => number | null, K: number) => {
    const L = all.map(([k, x]) => ({ x, y: label(k) })).filter((r) => r.y !== null) as { x: Row; y: number }[];
    const days = [...new Set(L.map((r) => day(r.x)))].sort();
    const preds: { y: number; w: number; pSel: number; pFix: number | null; jev: number | null; base: number; d: string; mint: string }[] = [];
    const picked = new Map<string, number>();
    for (const d of days.slice(3)) {
      const train = L.filter((r) => day(r.x) < d), test = L.filter((r) => day(r.x) === d);
      if (train.filter((r) => r.y).length < 8 || !test.length) continue;
      const per = new Map<string, number>(); for (const r of train) per.set(r.x.mint, (per.get(r.x.mint) ?? 0) + 1);
      const w = train.map((r) => 1 / per.get(r.x.mint)!), W = w.reduce((a, b) => a + b, 0);
      const base = train.reduce((a, r, i) => a + r.y * w[i], 0) / W;
      // candidate inputs: numeric, on 70%+ of the training reads, not an outcome or an id
      const keys = new Map<string, number>();
      for (const r of train) for (const [k, v] of Object.entries(r.x.feats)) if (Number.isFinite(v)) keys.set(k, (keys.get(k) ?? 0) + 1);
      const cand = [...keys].filter(([k, n]) => n >= 0.7 * train.length && !/read_at|price_usd|_at$|timestamp|^pair|mint/.test(k)).map(([k]) => k);
      const scored = cand.map((k) => ({ k, a: wAuc(train.filter((r) => Number.isFinite(r.x.feats[k])).map((r) => ({ s: r.x.feats[k], y: !!r.y, w: 1 / per.get(r.x.mint)! }))) ?? 0.5 }))
        .sort((p, q) => Math.abs(q.a - 0.5) - Math.abs(p.a - 0.5));
      // skip near-duplicates (|corr| > 0.9 with an input already chosen)
      const sel: string[] = [];
      const col = (k: string, R: typeof train) => { const v = R.map((r) => r.x.feats[k]).filter(Number.isFinite); const m = v.sort((a, b) => a - b)[v.length >> 1] ?? 0; return R.map((r) => (Number.isFinite(r.x.feats[k]) ? r.x.feats[k] : m)); };
      const corr = (a: number[], b: number[]) => { const ma = a.reduce((s, x) => s + x, 0) / a.length, mb = b.reduce((s, x) => s + x, 0) / b.length; let c = 0, va = 0, vb = 0; a.forEach((x, i) => { c += (x - ma) * (b[i] - mb); va += (x - ma) ** 2; vb += (b[i] - mb) ** 2; }); return c / Math.sqrt(va * vb || 1); };
      for (const { k } of scored) { if (sel.length >= K) break; const c = col(k, train); if (sel.every((j) => Math.abs(corr(c, col(j, train))) < 0.9)) sel.push(k); }
      for (const k of sel) picked.set(k, (picked.get(k) ?? 0) + 1);
      const tx = (R: typeof train, ref: typeof train) => { const meds = sel.map((k) => { const v = ref.map((r) => r.x.feats[k]).filter(Number.isFinite).sort((a, b) => a - b); return v[v.length >> 1] ?? 0; }); return R.map((r) => sel.map((k, j) => { const v = Number.isFinite(r.x.feats[k]) ? r.x.feats[k] : meds[j]; return Math.sign(v) * Math.log1p(Math.abs(v)); })); };
      const mSel = fitLogit(tx(train, train), train.map((r) => r.y), w);
      const fixTrain = train.filter((r) => modelX(r.x)), mFix = fixTrain.length > 30 ? fitLogit(fixTrain.map((r) => modelX(r.x)!), fixTrain.map((r) => r.y), fixTrain.map((r) => 1 / per.get(r.x.mint)!)) : null;
      const tX = tx(test, train);
      test.forEach((r, i) => { const fx = modelX(r.x); preds.push({ y: r.y, w: 1, pSel: modelP(mSel, tX[i]), pFix: mFix && fx ? modelP(mFix, fx) : null, jev: name.startsWith("drop") && typeof r.x.p_drop === "number" ? r.x.p_drop : null, base, d, mint: r.x.mint }); });
    }
    if (!preds.length) return console.log(`${name}: not enough days yet`);
    const per = new Map<string, number>(); for (const p of preds) per.set(p.mint, (per.get(p.mint) ?? 0) + 1);
    preds.forEach((p) => (p.w = 1 / per.get(p.mint)!));
    const W = preds.reduce((a, p) => a + p.w, 0), brier = (f: (p: (typeof preds)[0]) => number) => preds.reduce((a, p) => a + p.w * (f(p) - p.y) ** 2, 0) / W;
    const auc = (f: (p: (typeof preds)[0]) => number | null) => { const P = preds.filter((p) => f(p) !== null); return { auc: wAuc(P.map((p) => ({ s: f(p)!, y: !!p.y, w: p.w }))), n: P.length }; };
    const sel = auc((p) => p.pSel), fix = auc((p) => p.pFix), jev = auc((p) => p.jev);
    console.log(`\n${name}: ${preds.length} reads predicted out of sample over ${new Set(preds.map((p) => p.d)).size} days (${preds.filter((p) => p.y).length} positives, ${new Set(preds.filter((p) => p.y).map((p) => p.mint)).size} coins)`);
    console.log(`  AUC · auto-selected ${K} inputs ${sel.auc?.toFixed(2)} · fixed 3-input model ${fix.auc?.toFixed(2)} (${fix.n} reads)${jev.n ? ` · Jev ${jev.auc?.toFixed(2)} (${jev.n} reads)` : ""}`);
    console.log(`  Brier (lower is better) · auto ${brier((p) => p.pSel).toFixed(3)} · fixed ${brier((p) => p.pFix ?? p.base).toFixed(3)} · base rate ${brier((p) => p.base).toFixed(3)}`);
    const buckets = [[0, 0.05], [0.05, 0.15], [0.15, 0.3], [0.3, 1.01]];
    console.log(`  auto, said → happened: ${buckets.map(([a, b]) => { const P = preds.filter((p) => p.pSel >= a && p.pSel < b); return P.length ? `${Math.round(a * 100)}-${Math.round(Math.min(1, b) * 100)}%: ${P.length} reads → ${Math.round((P.filter((p) => p.y).length / P.length) * 100)}%` : null; }).filter(Boolean).join(" · ")}`);
    console.log(`  inputs picked (days out of ${new Set(preds.map((p) => p.d)).size}): ${[...picked].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, n]) => `${k} ${n}`).join(", ")}`);
  };
  run("drop: 30% within 1h", (k) => (S[k]?.status === "ok" ? (S[k].min_ret <= -DROP.drop ? 1 : 0) : null), 3);
  run("upside: +50% before -35% within 24h", (k) => (O[k]?.h24 ? (O[k].h24.up50_first ? 1 : 0) : null), 3);
}

// ---------- held after a pullback (Pedro, 9 Oct) ----------
/** "Coins that have at least 900 holders, have lost max 60% of their ath value and still have maintained a value after a
 *  pullback." A pullback = the 1h chart fell at least minPullback from its peak (last 4 days, the last 6h left out);
 *  held = the last 6h never went below that dip's low and the price now is at least minBounce above it. Checked on GMGN
 *  candles, then again on GeckoTerminal's (GMGN candles carry phantom pumps, 27 Sep): only a coin that holds on both is
 *  "confirmed". minAgeH: fewer than ~12 hourly candles can't show a pullback and a hold after it. */
const HOLD = { minHolders: 900, maxOffAth: 0.6, minPullback: 0.25, minBounce: 0.15, holdH: 6, minAgeH: 12 };

function pullbackHold(cs: C[]) {
  const n = cs.length;
  if (n < 12) return null;
  const pk = cs.slice(0, n - HOLD.holdH).reduce((b, c, i, a) => (c.h > a[b].h ? i : b), 0);
  const seg = cs.slice(pk, n - HOLD.holdH), troughLow = Math.min(...seg.map((c) => c.l));
  const last = cs.slice(-HOLD.holdH), lastLow = Math.min(...last.map((c) => c.l)), price = cs[n - 1].c;
  const pullback = 1 - troughLow / cs[pk].h, bounce = price / troughLow - 1;
  const vol = (a: C[]) => a.reduce((s, c) => s + c.v, 0);
  return {
    pullback: r3(pullback), bounce: r3(bounce), last6h_low_vs_dip: r3(lastLow / troughLow - 1), peak_hours_ago: n - 1 - pk,
    // volume of the last 12h against the 12h before: a hold on dying volume is a coin nobody is trading
    volume_12h_vs_prior_12h: n >= 24 ? r3(vol(cs.slice(-12)) / Math.max(1, vol(cs.slice(-24, -12)))) : null,
    verdict: pullback < HOLD.minPullback ? "no pullback" : lastLow > troughLow && bounce >= HOLD.minBounce ? "held" : "not held",
  };
}

async function heldCoins() {
  await holdersScore().catch((e) => console.log(`holders score: ${(e as Error).message}`));
  const found = new Map<string, Record<string, unknown>>();
  const gate = ["--min-holder-count", String(HOLD.minHolders), "--min-marketcap", String(UNIVERSE.minMcap), "--min-created", `${HOLD.minAgeH}h`];
  for (const iv of ["1h", "6h", "24h"] as const)
    for (const order of [[], ["--order-by", "holder_count"], ["--order-by", "volume"]])
      for (const t of await trending(iv, 100, [...gate, ...order]).catch(logged(`trending ${iv} ${order.join(" ")}`))) if (!found.has(t.address)) found.set(t.address, t);
  const rows = [...found.values()].filter((t) => !num(t.is_honeypot));
  const nearAth = rows.filter((t) => num(t.history_highest_market_cap) > 0 && num(t.market_cap) >= (1 - HOLD.maxOffAth) * num(t.history_highest_market_cap));
  console.log(`discovery: ${found.size} coins with ${HOLD.minHolders}+ holders, $${UNIVERSE.minMcap / 1000}k+, ${HOLD.minAgeH}h+ old · ${nearAth.length} within ${HOLD.maxOffAth * 100}% of their ATH`);
  const out: H[] = [];
  for (const t of nearAth) {
    const mint = String(t.address), sym = String(t.symbol), read_at = Math.floor(Date.now() / 1000);
    const live = await dexPair(mint);
    if (!live) { console.log(`skip ${sym}: no live pair`); continue; }
    const fake = fakeMarket({ mcap: live.marketCap, liq: live.liquidity?.usd, buys1h: (live as any).txns?.h1?.buys, sells1h: (live as any).txns?.h1?.sells });
    if (fake) { console.log(`skip ${sym}: ${fake}, not a market`); continue; }
    const g = ((await kline(mint, "1h", read_at - 100 * 3600, read_at).catch(() => [])) as Candle[])
      .map((c) => ({ t: c.time / 1000, o: +c.open, h: +c.high, l: +c.low, c: +c.close, v: +c.volume })).sort((a, b) => a.t - b.t);
    const gm = pullbackHold(g);
    // Gecko only for the coins that pass on GMGN: it is the slow source (one call each, ~2.5s apart)
    const gk = gm?.verdict === "held" ? pullbackHold(await geckoCandles(live.pairAddress, "hour", 1, mint).catch(() => [])) : null;
    const mcap = num(live.marketCap) || num(t.market_cap), ath = num(t.history_highest_market_cap);
    const r = {
      kind: "held", symbol: sym, mint, read_at, pair: live.pairAddress, price_usd: Number(live.priceUsd), mcap_usd: Math.round(mcap), ath_mcap_usd: Math.round(ath),
      off_ath: r3(1 - mcap / ath), age_hours: +((read_at - num(t.creation_timestamp)) / 3600).toFixed(1), holders: num(t.holder_count), liquidity_usd: Math.round(num(live.liquidity?.usd)),
      price_change: live.priceChange, volume_usd: live.volume ?? {}, top10: r3(num(t.top_10_holder_rate)), smart: num(t.smart_degen_count), kol: num(t.renowned_count),
      gmgn_1h: gm, gecko_1h: gk, confirmed: gm?.verdict === "held" && gk?.verdict === "held",
    };
    out.push(r);
    const v = (x: ReturnType<typeof pullbackHold>) => (x ? `${x.verdict} (pullback ${Math.round(num(x.pullback) * 100)}%, bounce ${Math.round(num(x.bounce) * 100)}%, vol 12h x${x.volume_12h_vs_prior_12h ?? "-"})` : "too few candles");
    console.log(`${sym.padEnd(12)} $${Math.round(mcap / 1e3)}k, ${Math.round(num(r.off_ath) * 100)}% off ATH, ${r.holders} holders · GMGN ${v(gm)}${gm?.verdict === "held" ? ` · Gecko ${gk ? v(gk) : "no candles"}` : ""}`);
  }
  const ok = out.filter((r) => r.confirmed);
  console.log(`\n${ok.length} confirmed on both chart sources: ${ok.map((r) => r.symbol).join(", ") || "none"}`);
  const dir = path.join(process.cwd(), "data", "quant");
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `held-${new Date().toISOString().slice(0, 16).replace(/:/g, "")}.json`);
  writeFileSync(f, JSON.stringify(out, null, 1));
  console.log(`saved ${f}`);
}

/** Did "held" mean anything? Every held-* read, 24h on: the high and low from the read price (Gecko 1h candles, ground
 *  truth) and whether it hit +50% before it hit -35% (the bar the 2 Oct spot reads were scored on: 12% hit). Confirmed
 *  holds against the rest of the same lists, coin-weighted. Kept in data/quant/held-scores.json. */
const UPSIDE = { up: 0.5, down: 0.35, horizonH: 24 };
async function holdersScore() {
  const dir = path.join(process.cwd(), "data", "quant"), file = path.join(dir, "held-scores.json");
  const done: Record<string, H> = (() => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } })();
  const now = Date.now() / 1000;
  for (const f of readdirSync(dir).filter((f) => /^(held|base)-\d{4}-\d\d-\d\dT\d{4}\.json$/.test(f)))
    for (const r of JSON.parse(readFileSync(path.join(dir, f), "utf8")) as H[]) {
      const key = `${f}:${r.mint}`, t1 = r.read_at + UPSIDE.horizonH * 3600;
      if (done[key]?.status === "ok" || num(done[key]?.tries) >= 3 || now < t1 + 600) continue;
      const j = await gecko<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(`/pools/${r.pair}/ohlcv/hour?aggregate=1&limit=${UPSIDE.horizonH + 2}&before_timestamp=${Math.floor(t1 + 3600)}&token=${r.mint}`);
      const cs = (j?.data?.attributes?.ohlcv_list ?? []).map(([t, , h, l, c]) => ({ t, h, l, c })).filter((c) => c.t >= r.read_at - 3600 && c.t <= t1).sort((a, b) => a.t - b.t);
      if (!cs.length) { done[key] = { status: "no_data", tries: num(done[key]?.tries) + 1 }; continue; }
      const p0 = r.price_usd, c0 = cs[0].c / p0;
      if (c0 > 3 || c0 < 1 / 3) { done[key] = { status: "price_mismatch", tries: num(done[key]?.tries) + 1 }; continue; } // the other token's chart
      const up = cs.findIndex((c) => c.h >= (1 + UPSIDE.up) * p0), dn = cs.findIndex((c) => c.l <= (1 - UPSIDE.down) * p0);
      done[key] = { status: "ok", list: f.split("-")[0], mint: r.mint, symbol: r.symbol, confirmed: !!r.confirmed, p_pump: r.jev?.pump_24h?.noul ?? null, max_ret: r3(Math.max(...cs.map((c) => c.h)) / p0 - 1), min_ret: r3(Math.min(...cs.map((c) => c.l)) / p0 - 1),
        ret_24h: r3(cs[cs.length - 1].c / p0 - 1), up_first: up >= 0 && (dn < 0 || up < dn) };
    }
  writeFileSync(file, JSON.stringify(done, null, 1));
  for (const list of ["held", "base"]) {
  const S = Object.values(done).filter((x) => x.status === "ok" && (x.list ?? "held") === list);
  if (!S.length) { console.log(`${list} track record: nothing ${UPSIDE.horizonH}h old yet`); continue; }
  const side = (conf: boolean) => {
    const L = S.filter((x) => x.confirmed === conf), per = new Map<string, number>();
    for (const x of L) per.set(x.mint, (per.get(x.mint) ?? 0) + 1);
    const W = L.reduce((a, x) => a + 1 / per.get(x.mint)!, 0), avg = (k: string) => L.reduce((a, x) => a + num(x[k]) / per.get(x.mint)!, 0) / (W || 1);
    return `${per.size} coins: +${UPSIDE.up * 100}% before -${UPSIDE.down * 100}% ${Math.round(avg("up_first") * 100)}%, mean 24h ${Math.round(avg("ret_24h") * 100)}%`;
  };
  console.log(`${list} track record (${UPSIDE.horizonH}h on, Gecko): confirmed ${side(true)} · the rest ${side(false)}`);
  }
}

// ---------- stable, bottomed, ready to pump (Pedro, 10 Oct) ----------
/** "What coins are stable, bottomed and have the best chance to pump in the next 24h?" On 1h candles (~4 days):
 *  bottomed = fell at least minDrawdown from the window's peak, and that low is at least minBaseH old (nothing lower
 *  since); stable = the last 12h trade inside a maxRange12h band; not yet gone = the price is at most maxFromLow above
 *  the low; alive = at least minVol12hUsd traded in the last 12h (a flat dead coin is "stable" too). GMGN candles, then
 *  Gecko's: "confirmed" = a base on both. Jev ranks the survivors on the held bar (+50% before -35% in 24h), and the
 *  lists self-score 24h on in held-scores.json. Thresholds are my defaults, Pedro hasn't set them. */
const BASE = { minHolders: 900, minAgeH: 24, minDrawdown: 0.5, minBaseH: 12, maxFromLow: 0.6, maxRange12h: 0.35, minVol12hUsd: 30_000 };

function baseShape(cs: C[]) {
  const n = cs.length;
  if (n < 24) return null;
  const pk = cs.reduce((b, c, i, a) => (c.h > a[b].h ? i : b), 0);
  const after = cs.slice(pk), lo = after.reduce((b, c, i, a) => (c.l < a[b].l ? i : b), 0), low = after[lo].l;
  const price = cs[n - 1].c, last12 = cs.slice(-12), prev12 = cs.slice(-24, -12);
  const vol = (a: C[]) => a.reduce((s, c) => s + c.v, 0);
  const x = {
    drawdown: r3(1 - low / cs[pk].h), low_hours_ago: after.length - 1 - lo, peak_hours_ago: n - 1 - pk, above_low: r3(price / low - 1),
    range_12h: r3(Math.max(...last12.map((c) => c.h)) / Math.min(...last12.map((c) => c.l)) - 1),
    // higher lows: the last 6h low against the 6h before
    last6h_low_vs_prior6h: r3(Math.min(...cs.slice(-6).map((c) => c.l)) / Math.min(...cs.slice(-12, -6).map((c) => c.l)) - 1),
    volume_12h_usd: Math.round(vol(last12)), volume_12h_vs_prior_12h: r3(vol(last12) / Math.max(1, vol(prev12))),
  };
  const why = x.drawdown! < BASE.minDrawdown ? "no real fall" : x.low_hours_ago < BASE.minBaseH ? "still falling" : x.above_low! > BASE.maxFromLow ? "already off the low"
    : x.range_12h! > BASE.maxRange12h ? "not stable" : x.volume_12h_usd < BASE.minVol12hUsd ? "dead volume" : null;
  return { ...x, verdict: why ?? "base", why };
}

async function baseCoins() {
  await holdersScore().catch((e) => console.log(`holders score: ${(e as Error).message}`));
  const found = new Map<string, Record<string, unknown>>();
  const gate = ["--min-holder-count", String(BASE.minHolders), "--min-marketcap", String(UNIVERSE.minMcap), "--min-created", `${BASE.minAgeH}h`];
  for (const iv of ["1h", "6h", "24h"] as const)
    for (const order of [[], ["--order-by", "holder_count"], ["--order-by", "volume"]])
      for (const t of await trending(iv, 100, [...gate, ...order]).catch(logged(`trending ${iv} ${order.join(" ")}`))) if (!found.has(t.address)) found.set(t.address, t);
  const rows = [...found.values()].filter((t) => !num(t.is_honeypot));
  console.log(`discovery: ${rows.length} coins with ${BASE.minHolders}+ holders, $${UNIVERSE.minMcap / 1000}k+, ${BASE.minAgeH}h+ old`);
  const out: H[] = [], why = new Map<string, number>();
  for (const t of rows) {
    const mint = String(t.address), sym = String(t.symbol), read_at = Math.floor(Date.now() / 1000);
    const g = ((await kline(mint, "1h", read_at - 100 * 3600, read_at).catch(() => [])) as Candle[])
      .map((c) => ({ t: c.time / 1000, o: +c.open, h: +c.high, l: +c.low, c: +c.close, v: +c.volume })).sort((a, b) => a.t - b.t);
    const gm = baseShape(g);
    if (gm?.verdict !== "base") { why.set(gm?.why ?? "too few candles", (why.get(gm?.why ?? "too few candles") ?? 0) + 1); continue; }
    const live = await dexPair(mint);
    if (!live) { console.log(`skip ${sym}: no live pair`); continue; }
    const fake = fakeMarket({ mcap: live.marketCap, liq: live.liquidity?.usd, buys1h: (live as any).txns?.h1?.buys, sells1h: (live as any).txns?.h1?.sells });
    if (fake) { console.log(`skip ${sym}: ${fake}, not a market`); continue; }
    const gk = baseShape(await geckoCandles(live.pairAddress, "hour", 1, mint).catch(() => []));
    const mcap = num(live.marketCap) || num(t.market_cap), ath = num(t.history_highest_market_cap);
    const r: H = {
      kind: "base", symbol: sym, mint, read_at, pair: live.pairAddress, price_usd: Number(live.priceUsd), mcap_usd: Math.round(mcap), ath_mcap_usd: Math.round(ath),
      off_ath: ath ? r3(1 - mcap / ath) : null, age_hours: +((read_at - num(t.creation_timestamp)) / 3600).toFixed(1), holders: num(t.holder_count), liquidity_usd: Math.round(num(live.liquidity?.usd)),
      price_change: live.priceChange, volume_usd: live.volume ?? {}, txns: (live as any).txns ?? {}, top10: r3(num(t.top_10_holder_rate)), smart: num(t.smart_degen_count), kol: num(t.renowned_count),
      gmgn_1h: gm, gecko_1h: gk, confirmed: gk?.verdict === "base", hourly_closes_last_24h: g.slice(-24).map((c) => +c.c.toPrecision(4)),
    };
    const j = await jevAsk("Dexter quant base", {
      question: `Pedro wants coins that are stable, bottomed and have the best chance to pump in the next 24 hours. ${sym} ($${Math.round(mcap).toLocaleString("en-US")}, ${r.age_hours}h old) fell ${Math.round(num(gm.drawdown) * 100)}% from its 4-day peak, made its low ${gm.low_hours_ago}h ago and has held above it since, trading inside a ${Math.round(num(gm.range_12h) * 100)}% band for 12h. Will the price reach +${UPSIDE.up * 100}% above the price now (${live.priceUsd}) BEFORE it falls ${UPSIDE.down * 100}% below it, within ${UPSIDE.horizonH} hours? Base rate: on 2 Oct, 12% of established coins hit this bar in 24h; most bottoms keep bleeding. Judge whether this is a real base (volume holding or building, higher lows, holders not leaving, smart money present) or a slow bleed with a flat chart.`,
      coin: r,
    }, { pump_24h: { type: "noul", instructions: `Will the price reach +${UPSIDE.up * 100}% before -${UPSIDE.down * 100}% within ${UPSIDE.horizonH} hours?` } }).catch(() => null);
    r.jev = j?.answers ?? null; r.cost = j?.usage?.cost ?? 0;
    out.push(r);
  }
  out.sort((a, b) => num(b.jev?.pump_24h?.noul) - num(a.jev?.pump_24h?.noul));
  console.log(`not a base: ${[...why].map(([k, v]) => `${v} ${k}`).join(", ")}`);
  for (const r of out) {
    const g = r.gmgn_1h;
    console.log(`${r.symbol.padEnd(12)} P(pump) ${r.jev?.pump_24h?.noul ?? "?"} · $${Math.round(r.mcap_usd / 1e3)}k, ${r.holders} holders, smart ${r.smart} · fell ${Math.round(g.drawdown * 100)}%, low ${g.low_hours_ago}h ago, +${Math.round(g.above_low * 100)}% off it, 12h band ${Math.round(g.range_12h * 100)}%, lows ${g.last6h_low_vs_prior6h >= 0 ? "higher" : "lower"}, vol 12h $${Math.round(g.volume_12h_usd / 1e3)}k x${g.volume_12h_vs_prior_12h} · Gecko ${r.gecko_1h?.verdict ?? "no candles"}${r.gecko_1h?.why ? "" : ""}`);
  }
  const ok = out.filter((r) => r.confirmed);
  console.log(`\n${ok.length} bases on both chart sources: ${ok.map((r) => r.symbol).join(", ") || "none"}`);
  const dir = path.join(process.cwd(), "data", "quant");
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `base-${new Date().toISOString().slice(0, 16).replace(/:/g, "")}.json`);
  writeFileSync(f, JSON.stringify(out, null, 1));
  console.log(`saved ${f} · Jev $${out.reduce((a, r) => a + num(r.cost), 0).toFixed(4)}`);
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
export type Callout = { coinMint: string; marketCap: number; createdAt: number; multiple: number; maxMultiplier: number; thesis?: string };
export async function calloutsOf(wallet: string): Promise<Callout[]> {
  // 20 Oct: a refusal read as "0 calls" once (Karma's daily hunt shares the IP): retry, and say so when it never answers
  let r: Response | null = null;
  for (let i = 0; i < 4 && !r?.ok; i++) {
    await sleep(i ? 30_000 * i : 2000); // pump.fun's Cloudflare bans past ~1,000 requests an hour
    r = await fetch(`https://frontend-api-v3.pump.fun/callout/list/${wallet}?limit=20&offset=0&sortBy=TIMESTAMP&sortOrder=DESC`, { headers: PUMP_HEADERS, signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (r?.headers.get("cf-mitigated") === "challenge") break; // 23 Oct: Cloudflare's challenge, not a rate limit: waiting won't pass it
  }
  if (!r?.ok) { console.warn(`pump.fun callouts for ${wallet}: ${r?.status ?? "no answer"} after 4 tries`); return []; }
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

/** Jev's two numbers for a spot read, the drop calibrated once there is enough history. */
function spotLine(r: Awaited<ReturnType<typeof spotRead>>) {
  if ((r.dossier as Record<string, unknown>).drained_at_read) return "drained at read";
  const d = r.jev?.drop_1h?.noul, g = r.jev?.rug_1h?.noul;
  if (d === undefined && g === undefined) return "? (no Jev answer)";
  return `P(drop ${DROP.drop * 100}% in ${DROP.horizonMin}m) ${d ?? "?"}${r.p_drop_calibrated !== null ? ` (calibrated ${r.p_drop_calibrated})` : ""} · P(rug) ${g ?? "?"}`;
}

/** What a read says, on one screen (Pedro, 3 Oct: "give me some visibility here"). */
function printRead(r: Awaited<ReturnType<typeof spotRead>>) {
  if (!r) return;
  const d = r.dossier as Record<string, any>, k = (x: number) => (x >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : `${Math.round(x / 1e3)}k`);
  const m = d.money_all_trades, c = d.cohorts_smart_and_bundlers, e = d.exit_impact, s = d.pump_social;
  console.log(`\n${d.symbol} · ${d.age_hours}h old · mcap $${k(d.mcap_usd ?? 0)} (ATH $${k(d.ath_mcap ?? 0)}) · liq $${k(d.liquidity_usd ?? 0)} · holders ${d.holders}`);
  console.log(`${spotLine(r)} · ${!m?.["1h"] ? "1h money -" : m["1h"].buy_usd == null ? `1h volume $${k(m["1h"].volume_usd)} ${m["1h"].buys}b/${m["1h"].sells}s` : `1h bought/sold $${k(m["1h"].buy_usd)}/$${k(m["1h"].sell_usd)}`} (avg trade $${m?.["1h"]?.avg_trade_usd ?? "-"}) · $500+ ratio ${d.big_money_500usd?.ratio ?? "-"}`);
  console.log(`bundlers hold ${c?.bundlers?.holding_pct ?? "-"}%, ${c?.bundlers?.sold_last_15m ?? "-"} sold in 15m · smart money holds ${c?.smart?.holding_pct ?? "-"}% · top100 selling in 15m ${e?.top100_selling_last_15m ?? "-"} · one-hand clusters ${e?.funding_clusters_2plus ?? "-"}`);
  for (const g of (e?.groups ?? []).filter((g: any) => g.wallets && g.group !== "top100")) console.log(`  if ${g.group} (${g.wallets}w, ${g.supply_pct}%) dumps: ${g.price_left_pct}% of the price left`);
  const kn = d.karma_now;
  if (kn) {
    const top20 = kn.day?.top20_trades ?? [], sold = top20.reduce((a: number, t: any) => a + (t.sell_sol ?? 0), 0), bought = top20.reduce((a: number, t: any) => a + (t.buy_sol ?? 0), 0);
    if (kn.scan) console.log(`karma scan: ${kn.scan.verdict ?? (kn.scan.eligible ? "-" : "not eligible: " + (kn.scan.refusal ?? []).join(", "))}${kn.scan.partial ? " (partial)" : ""} · ${(kn.scan.readout ?? []).join(" ")}`);
    console.log(`karma: ${kn.life?.stage ?? "-"} · dev ${kn.dev_record?.grade ?? "-"} (${kn.dev_record?.launches ?? "?"} launches, ${kn.dev_record?.dumps ?? "?"} dumps, ${kn.dev_record?.bundles ?? "?"} bundled) · top30 bad ${kn.holders_vs_memory?.top30_bad_pct ?? "-"}% good ${kn.holders_vs_memory?.top30_good_pct ?? "-"}% · crews ${kn.crews_holding.length} · last ${kn.day?.hours_covered ?? "-"}h: ${kn.day?.moves.length ?? "-"} big moves, ${kn.day?.identical_buys.length ?? "-"} identical-buy groups, top20 sold ${sold.toFixed(1)} / bought ${bought.toFixed(1)} SOL`);
    for (const f of kn.holders_vs_memory?.flagged ?? []) console.log(`  ${f.wallet} ${f.pct}% ${f.verdict}: ${f.tags.join(", ")}`);
  }
  if (!s) return console.log("pump.fun social: unavailable");
  console.log(`pump.fun: ${s.callouts} callouts (${s.callouts_last_1h} in 1h, ${s.callouts_last_15m} in 15m) · median call at $${k(s.median_call_mcap ?? 0)}, median position $${s.median_bought_usd} · ${s.still_holding_pct}% still hold · big callers holding ${s.big_callers_holding}, exited ${s.big_callers_exited}`);
  for (const b of s.big_callers) {
    const kar = b.karma ? `Karma ${b.karma.grade} ${b.karma.karma} (low ${b.karma.karma_low}, n ${b.karma.n})` : "Karma: not graded";
    const rec = b.live_record?.calls_scored ? `record ${b.live_record.calls_scored} calls: 2x ${Math.round(b.live_record.two_x_rate * 100)}%, median peak ${b.live_record.median_max_multiple}x, collapsed ${Math.round(b.live_record.collapse_rate * 100)}%` : "record: no past calls";
    console.log(`  ${String(b.name).padEnd(16)} ${b.x ? "@" + b.x : ""}${b.verified ? " ✓" : ""} · $${b.bought_usd} at $${k(b.called_at_mcap)} ${b.minutes_ago}m ago · ${b.still_holding ? "holding" : "EXITED"} ${b.pnl_pct}% · ${kar} · ${rec}`);
  }
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  let out: unknown[] = [];
  // one heavy run at a time (lock.ts): a second sweep / rank / thesis waits instead of doubling GeckoTerminal's load
  if (["sweep", "quick", "rank", "thesis", "callsweep", "callertrades", "ichi-backtest", "combo"].includes(cmd ?? "")) await (await import("./lock")).heavyLock(`${cmd} ${arg ?? ""}`.trim());
  if (cmd === "coin" && arg) {
    out = [await spotRead(arg, (await tokenInfo(arg).catch(() => ({ symbol: "?" })) as { symbol?: string }).symbol ?? "?")];
    printRead(out[0] as Awaited<ReturnType<typeof spotRead>>);
    console.log(timingSummary(out as H[]));
    const lp = await bestPool(arg);
    if (lp) out.push(await lpRead(lp));
    await logCall(arg, "asked", "-", "pedro", "coin read").catch(() => null); // every coin Pedro asks about, followed for 72h
  } else if (cmd === "sweep") out = await sweep();
  else if (cmd === "quick") {
    out = await sweep(50, false, Number(arg) || 5);
    // the LP side for the same coins only: each one's deepest SOL pool (the one an LP would use), not the pool board
    for (const r of out.filter((x) => (x as H).kind === "spot") as H[]) {
      const p = await deepestPool(r.dossier.mint);
      if (p) out.push(await lpRead(p).catch(() => null) as never);
    }
    out = out.filter(Boolean);
  }
  else if (cmd === "score") return score();
  else if (cmd === "held") return heldCoins();
  else if (cmd === "base") return baseCoins();
  else if (cmd === "model") return dropModel();
  else if (cmd === "outcomes") return outcomes();
  else if (cmd === "backtest") return walkForward();
  else if (cmd === "lookout") return lookout();
  else if (cmd === "training") { const { buildTraining } = await import("./training"); return buildTraining(); }
  else if (cmd === "call" && arg) { const [, , , , action, grade = "weak", ...note] = process.argv; await logCall(arg, action, grade, "claude", note.join(" ")); return; }
  else if (cmd === "thesis") { const T = await import("./thesisfile"); await (arg === "gaps" ? T.thesisGaps(process.argv[4]) : T.thesisFile(arg, process.argv[4])); process.exit(0); } // Karma's cache timers keep the loop alive: a finished run must not block the next (18 Oct)
  else if (cmd === "ichi-backtest") { const B = await import("./ichiback"); await B.ichiBacktest(arg === "1h" || arg === "15m" ? arg : "4h"); process.exit(0); }
  else if (cmd === "combo") { const C = await import("./combo"); await C.combo(Number(arg) || undefined); process.exit(0); }
  else if (cmd === "calib") { const C = await import("./calib"); await C.calib(); process.exit(0); }
  else if (cmd === "precall") { const P = await import("./precall"); if (arg === "wide") { const Wd = await import("./precall-wide"); if (process.argv[4] === "report") Wd.precallWideReport(); else await Wd.precallWide(Number(process.argv[4]) || Infinity); process.exit(0); } if (arg === "report") P.precallReport(process.argv[4]); else await P.precall(Number(arg) || 50); process.exit(0); }
  else if (cmd === "callertrades") { const C = await import("./callertrades"); await C.callerTrades(Number(arg) || 40, Number(process.argv[4]) || 72); process.exit(0); }
  else if (cmd === "callsweep") { const C = await import("./callsweep"); await C.callSweep(Number(arg) || 20, Number(process.argv[4]) || 72); process.exit(0); }
  else if (cmd === "winners") { const W = await import("./winners"); await W.winners(); process.exit(0); }
  else if (cmd === "monitor") { const W = await import("./winners"); await W.monitor(); process.exit(0); }
  else if (cmd === "grok-in") { const R = await import("./rank"); return await R.grokIn(arg, process.argv[4]); }
  else if (cmd === "rank") { const R = await import("./rank"); return arg === "more" ? R.rankMore(Number(process.argv[4]) || Infinity, Number(process.argv[5]) || 6) : R.rank(arg); }
  else if (cmd === "damm") { const { dammScan } = await import("./damm"); await dammScan(Number(arg) || 40); return; }
  else if (cmd === "lpsim") { const { lpBacktest, lpReport } = await import("./lpsim"); return lpReport((await lpBacktest()) as never); }
  else if (cmd === "top") out = await sweep(Number(arg) || 50, false);
  else if (cmd === "board") out = await board(Number(arg) || 20);
  else if (cmd === "callers") out = await callers(Number(arg) || 10);
  else return console.log("usage: npm run quant -- sweep | top [n] | score | held | base | model | outcomes | backtest | lookout [add <mint> [why]] | training | call <mint> <action> <grade> [note] | lpsim | board [n] | callers [n] | coin <mint> | quick [n]");
  const dir = path.join(process.cwd(), "data", "quant");
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${new Date().toISOString().slice(0, 16).replace(/:/g, "")}.json`);
  writeFileSync(f, JSON.stringify(out, null, 1));
  const cost = (out as { cost?: number }[]).reduce((a, r) => a + (r?.cost ?? 0), 0);
  console.log(`saved ${f} · Jev $${cost.toFixed(4)}`);
  if (cmd === "quick") { const R = await import("./rank"); await R.rank(f); process.exit(0); } // the cards on the 5, right away
}
if (path.basename(process.argv[1] ?? "") === "read.ts") main();
