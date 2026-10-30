import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { kline, security, tokenInfo, trending, type Trending } from "../feeds/gmgn";
import { ichimoku, plan, type Bar } from "../quant/ichimoku";
import { spotRead } from "../quant/read";
import { avoided } from "../quant/floor";
import { send as tgSend } from "../lp/notify";
import { brain } from "./brain";
import { bestPool, closeLp, LP, lpMarks, openLp, poolCandidates, type LpPos } from "./lp";

/**
 * DEXTER · YOUNG (Pedro, 29 Oct: "monitor GMGN trends with your API key, see what's clean and if there's a set-up with all
 * of your tools (adapted ichimoku on clean, newest coins, less than a day old)" ... "I'd go with live trading, YOLO").
 *
 *   scan     every SCAN_S: GMGN trending 5m + 1h, coins 5h-7d old ($80k floor past 24h) (5m Ichimoku needs 60 bars for its kijun), hard
 *            safety (renounced, no honeypot / wash) and GMGN's holder fields (top 10, bundlers, rug ratio, bots)
 *   chart    5m candles from the launch, Ichimoku 20/60/120/30 and plan() (the card's own levels); only the styles and
 *            scores in RULES pass (set from the 29 Oct young-coin 5m backtest)
 *   clean    the full read (spotRead: every lens, Karma's scan first, then Jev's drop / rug odds): Karma must say clean,
 *            Jev's 1h rug odds under RULES.max_rug
 *   brain    Sonnet 5.5 with thinking (brain.ts) reads all of it plus Karma's raw scan and says yes / no (Pedro, 29 Oct)
 *   order    the plan's entry as a pending order for FILL_H: a pullback / floor fills when price comes down to it, a
 *            reclaim / breakout when price goes up through it; dropped if price breaks the stop first
 *   position Pedro's strategy (29 Oct: "ape in $20, reserve other $20 if conviction remains to lower the avg entry when
 *            the coin goes down (SL at -55%, fixed) and then use the TP to take out initials and let the profit run
 *            until it exhausts, coins you ape in are coins you monitor"):
 *              ape   APE_USD at the fill; the stop is fixed at -SL_PCT from that first fill and never moves
 *              add   once, ADD_USD when price is ADD_AT under the first fill, only if conviction remains: a fresh read
 *                    (Karma's gate again + Jev's rug odds) and the brain says yes to adding; the ADD_USD is held in
 *                    reserve for every open coin that hasn't added yet
 *              TP    quick profit (Pedro, 30 Oct: "tp at 20-40% instead of waiting for a 2x, that never happens and the
 *                    bot is born to do quick profit trades not hold and hope" ... "TP1 hits and we take everything
 *                    out"): the whole bag sells at +TP_PCT from the average entry
 *            no time stop: an aped coin is monitored until it exits
 *   risk     $300 bankroll, MAX_OPEN coins, new buys stop for good when equity falls under half the bankroll (PAUSE
 *            file, only Pedro deletes it). Exits keep running when paused.
 *   telegram only when Dexter apes or adds (Pedro: "just tell on telegram if Dexter aped"), plus the two emergencies:
 *            a sell that keeps failing and the kill switch
 *   mode     PAPER unless YOUNG_LIVE=1 (live sends also need LIVE=1 and data/lp/LIVE_ARMED, lp/live/send.ts)
 * State: data/young/{state.json, log.jsonl, PAUSE}.   npm run young [-- once | status | lp-funnel | lp-sim <mint>]
 */
const DIR = process.env.YOUNG_DIR ?? path.join(process.cwd(), "data", "young");
mkdirSync(DIR, { recursive: true });
const STATE = path.join(DIR, "state.json"), LOG = path.join(DIR, "log.jsonl"), PAUSE = path.join(DIR, "PAUSE");
// LOG EVERYTHING (Pedro, 29 Oct: "log everything, we might use for future trading"): every scan's GMGN rows
// (trending.jsonl), every full read with Karma's raw scan and the brain's answer (reads/<day>/<mint>-<t>.json.gz), and the
// price 1h / 4h / 12h / 24h after every coin that reached the chart check, bought or not, with the low and high between
// (outcome events in log.jsonl): the ground truth a future backtest needs
const TREND = path.join(DIR, "trending.jsonl"), READS = path.join(DIR, "reads");
const FOLLOW_H = [1, 4, 12, 24];
const day = () => new Date().toISOString().slice(0, 10);
function saveRead(mint: string, x: Record<string, unknown>) {
  try {
    const d = path.join(READS, day());
    mkdirSync(d, { recursive: true });
    writeFileSync(path.join(d, `${mint}-${now()}.json.gz`), gzipSync(JSON.stringify(x)));
  } catch (e) { log({ ev: "error", where: "save_read", msg: (e as Error).message.slice(0, 160) }); }
}
const LIVE = process.env.YOUNG_LIVE === "1";
const MODE = LIVE ? "LIVE" : "paper";
const BANKROLL_USD = 300, MAX_OPEN = 6, KILL_AT = 0.5;
// $30 ape + $20 rescue a coin (Pedro, 30 Oct: "we ape 30$ in and reserve 20$ to rescue a drawback"); 6 x $50 is the
// whole $300, so with fees and rent the 6th rarely fits: ~5 open in practice; ADD_AT is Dexter's pick for
// "when the coin goes down", inside Pedro's fixed -55% stop
const APE_USD = 30, ADD_USD = 20, ADD_AT = 0.25, SL_PCT = 0.55;
const TP_PCT = 0.2;
const SCAN_S = 180, MARK_S = 15, FILL_H = 4, COOLDOWN_H = 2;
// Pedro, 30 Oct: "older coins in a good spot are good to consider as well": up to a week old. Past 24h the coin also
// needs Pedro's $80k floor (floor.ts ACT). The 5m chart only reads the last ~25h, so an older coin is judged on its
// recent setup, the same as a young one.
const MIN_AGE_H = 5, MAX_AGE_H = 7 * 24, OLD_H = 24, OLD_MIN_MCAP = 80_000;
// Preset A of Pedro's GMGN filter note (29 Oct, gmgn-trending-filters-2026-10-29.md): GMGN's documented thresholds and
// the X consensus, tighter of the two. Sent to GMGN as server-side rank filters (so the 100 coins back are already in
// the age window and past the floor: 127 of 135 were dropped here on age alone) and re-checked here, since GMGN
// silently ignores a filter it doesn't know. Rate filters also drop coins GMGN has no data for: fine, safety first.
// Loosened 30 Oct (Pedro: "we might loosen the filters a bit"): the night of 29-30 Oct GMGN sent 10 coins in 9.5h and
// rug_ratio > 0.2 dropped 8 (median 0.33); HYPER INU never arrived on entrapment 0.19. Karma, Jev and the brain still
// gate every coin after this, so a wider front door costs reads, not safety.
// Entrapment 0.2 -> 0.35 (Pedro, 30 Oct: "can we have a looser entrapment rule though?"): it blocked 11 of 23 GMGN
// rejections on day one; the 30 Oct replay of the 7 blocked pools found no blow-up (worst about -1%). At 0.35 HI 0.21,
// BORDR 0.24, pill 0.32, CODEC 0.32 get through; EXFIL 0.44, KNOTS 0.45, INVERSE 0.41, GTA6 0.40 stay out.
// STRATEGY lp (Pedro, 30 Oct, see lp.ts): every coin that passes the funnel and Karma's gate gets a SOL-only Meteora
// position instead of a buy; the chart check and the brain are skipped (an LP harvests the swings, it doesn't need a
// direction). YOUNG_STRATEGY=ape brings the buy path back.
const STRATEGY = process.env.YOUNG_STRATEGY ?? "lp";
const SAFE = { min_liq: 15_000, min_mcap: 50_000, max_mcap: 20_000_000, min_holders: 150, max_top10: 0.3, max_bundler: 0.3, max_insider: 0.1, max_dev: 0.05, max_sniper70: 0.1, max_entrapment: 0.35, max_rat: 0.3, max_rug_ratio: 0.4, max_bot_rate: 0.8 };
const RANK_FILTERS = [
  "--filter", "renounced", "frozen", "not_wash_trading",
  "--min-created", `${MIN_AGE_H}h`, "--max-created", `${MAX_AGE_H}h`,
  "--min-liquidity", String(SAFE.min_liq), "--min-marketcap", String(SAFE.min_mcap), "--max-marketcap", String(SAFE.max_mcap),
  "--min-holder-count", String(SAFE.min_holders), "--max-top10-holder-rate", String(SAFE.max_top10),
  "--max-bundler-rate", String(SAFE.max_bundler), "--max-insider-rate", String(SAFE.max_insider), "--max-dev-team-hold-rate", String(SAFE.max_dev),
  "--max-top70-sniper-hold-rate", String(SAFE.max_sniper70), "--max-entrapment-ratio", String(SAFE.max_entrapment),
];
// Which Ichimoku setups may trade. Overridable (YOUNG_STYLES, YOUNG_MIN_SCORE) so the backtest's answer goes in without a deploy.
const RULES = {
  styles: (process.env.YOUNG_STYLES ?? "pullback,cloud floor,kijun reclaim").split(","),
  min_score: Number(process.env.YOUNG_MIN_SCORE ?? 3),
  min_rr: 1,
  // Pedro, 30 Oct: "bundler will always hold coins, put it at 30% and rug risk at 25% (the market is cancer, we are
  // trying to profit from the volatility of a coin not trying to find the next PEPE)"
  max_rug: 0.25,
  verdicts: ["clean"],
  // Pedro, 29 Oct: "it can be coordinated if the top traders are S or A". A coordinated verdict passes when at least
  // SA_MIN of the top-20 holders are Karma S/A callers or traders and none is graded bad (D/F, dumping dev, bundler).
  // danger never passes. The brain still reads the whole scan and can veto.
  sa_min: 2,
  // Pedro, 30 Oct: "let caution coins with small clusters through". A caution verdict passes when every one-purse cluster
  // Karma found (scan.connected_wallets) holds <= small_cluster_pct of supply and all of them together <= small_total_pct.
  // The first caution coins read 0-5% in all (WALT: 3.1% + 1.9%). Jev's rug odds and the brain still apply after it.
  small_cluster_pct: 3.5,
  small_total_pct: 6,
};
// purses that fund many wallets for reasons that aren't one hand (memory: pump.fun's DistributeFeeToHolders crank)
const NOT_ONE_HAND = new Set(["HckQ93Xqjjo8mwt5pNPWvyCTZXQZ858rvzmm7ZRrZg9t"]);
const WSOL = "So11111111111111111111111111111111111111112";
const JUP = "https://lite-api.jup.ag/swap/v1";
const COST = 0.02; // paper: round-trip swap fees + slippage beyond the quote

type Order = { mint: string; symbol: string; at: number; expires: number; kind: "limit" | "stop" | "now"; entry: number; sl: number; tp1: number; tp2: number; style: string; why: Record<string, unknown> };
type Pos = { mint: string; symbol: string; opened: number; entry: number; firstFill?: number; added?: boolean; addTried?: boolean; peak?: number; addState?: "checking" | "yes" | "no"; addCheckAt?: number; sl: number; tp1: number; tp2: number; usd: number; raw: string; rawLeft: string; solIn: number; solOut: number; tp1Done: boolean; style: string; why: Record<string, unknown>; closed?: number; reason?: string; pnl_usd?: number; last?: number; alertAt?: number };
type Follow = { symbol: string; at: number; px0: number; stage: string; lo: number; hi: number; done: number[] };
type State = { started: number; cash_usd: number; orders: Order[]; open: Pos[]; closed: Pos[]; seen: Record<string, number>; lastStatus?: number; follow?: Record<string, Follow>; lastFollow?: number; tgUpdate?: number; lp?: LpPos[]; lpClosed?: LpPos[]; lpEquityAt?: number; lpFails?: Record<string, { n: number; day: string }> };

const now = () => Math.floor(Date.now() / 1000);
const num = (x: unknown) => (x === null || x === undefined || x === "" ? 0 : Number(x));
const log = (e: Record<string, unknown>) => appendFileSync(LOG, JSON.stringify({ t: now(), ...e }) + "\n");
const say = (text: string) => (log({ ev: "msg", text }), tgSend(`[young ${MODE}] ${text}`).catch(() => {}));
/** Everything that isn't an ape, an add or an emergency: the log only (Pedro, 29 Oct: Telegram only when Dexter aped). */
const note = (text: string) => log({ ev: "msg", text, telegram: false });
const load = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { started: now(), cash_usd: BANKROLL_USD, orders: [], open: [], closed: [], seen: {} });
const save = (s: State) => writeFileSync(STATE, JSON.stringify(s, null, 1));
const usd = (x: number) => `$${x >= 1e6 ? (x / 1e6).toFixed(2) + "M" : Math.round(x / 1e3) + "k"}`;
const k = (x: number) => +x.toPrecision(4);

// ---------- prices and fills ----------
async function prices(mints: string[]): Promise<Map<string, number>> {
  const m = new Map<string, number>();
  const ids = [...new Set([WSOL, ...mints])];
  const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${ids.join(",")}`, { signal: AbortSignal.timeout(8_000) }).catch(() => null);
  const j = r?.ok ? ((await r.json().catch(() => null)) as Record<string, { usdPrice?: number }> | null) : null;
  for (const id of ids) if ((j?.[id]?.usdPrice ?? 0) > 0) m.set(id, j![id].usdPrice!);
  return m;
}
async function quote(inMint: string, outMint: string, amount: bigint, bps = 300) {
  const r = await fetch(`${JUP}/quote?inputMint=${inMint}&outputMint=${outMint}&amount=${amount}&slippageBps=${bps}`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const q = r?.ok ? ((await r.json().catch(() => null)) as { outAmount?: string; priceImpactPct?: string } | null) : null;
  return q?.outAmount ? { out: BigInt(q.outAmount), impact: Number(q.priceImpactPct ?? 0) } : null;
}
const live = () => import("../degen/live");

async function buy(st: State, o: Order, sol: number, amountUsd = APE_USD): Promise<Pos | null> {
  const lamports = BigInt(Math.floor((amountUsd / sol) * 1e9));
  const q = await quote(WSOL, o.mint, lamports, 100); // buys at 1% like liveBuy (MEV, 619c4ce)
  if (!q || q.out <= 0n) return log({ ev: "skip", mint: o.mint, symbol: o.symbol, reason: "no_buy_route" }), null;
  if (q.impact > 0.03) return log({ ev: "skip", mint: o.mint, symbol: o.symbol, reason: "price_impact", impact: q.impact }), null;
  let raw = q.out, solIn = Number(lamports) / 1e9;
  if (LIVE) {
    const r = await (await live()).liveBuy(o.mint, lamports).catch((e: Error) => (log({ ev: "error", where: "buy", mint: o.mint, msg: e.message.slice(0, 300) }), null));
    if (!r) return null;
    raw = r.tokenRaw; solIn = r.solSpent;
    log({ ev: "fill", side: "buy", mint: o.mint, sig: r.sig, sol: solIn });
  }
  const p: Pos = { mint: o.mint, symbol: o.symbol, opened: now(), entry: o.entry, sl: o.sl, tp1: o.tp1, tp2: o.tp2, usd: solIn * sol, raw: raw.toString(), rawLeft: raw.toString(), solIn, solOut: 0, tp1Done: false, style: o.style, why: o.why };
  st.cash_usd -= p.usd;
  return p;
}
async function sell(p: Pos, frac: number, sol: number) {
  const left = BigInt(p.rawLeft), amt = frac >= 1 ? left : (left * BigInt(Math.round(frac * 1000))) / 1000n;
  if (amt <= 0n) return 0;
  let got = 0;
  if (LIVE) {
    const r = await (await live()).liveSell(p.mint, amt).catch((e: Error) => (log({ ev: "error", where: "sell", mint: p.mint, msg: e.message.slice(0, 300) }), null));
    if (!r) {
      // retried every mark (15 s); Pedro hears about it at most every 10 min
      if (now() - (p.alertAt ?? 0) > 600) { p.alertAt = now(); await say(`⚠️ SELL FAILED ${p.symbol}: retrying every 15 s, check the wallet\n${p.mint}`); }
      return null;
    }
    got = r.solGot;
    log({ ev: "fill", side: "sell", mint: p.mint, sig: r.sig, sol: got });
  } else {
    const q = await quote(p.mint, WSOL, amt);
    if (!q) return null;
    got = (Number(q.out) / 1e9) * (1 - COST);
  }
  p.rawLeft = (left - amt).toString();
  p.solOut += got;
  return got * sol;
}

// ---------- scan ----------
function safeReason(t: Trending, anyAge = false): string | null {
  const age = (now() - num(t.open_timestamp || t.creation_timestamp)) / 3600;
  if (!anyAge && !(age >= MIN_AGE_H && age <= MAX_AGE_H)) return "age";
  if (num(t.renounced_mint) !== 1 || num(t.renounced_freeze_account) !== 1) return "not_renounced";
  if (num(t.is_honeypot) === 1 || t.is_wash_trading === true) return "honeypot_or_wash";
  if (num(t.liquidity) < SAFE.min_liq) return "liquidity";
  if (num(t.market_cap) < SAFE.min_mcap || num(t.market_cap) > SAFE.max_mcap) return "mcap";
  if (age > OLD_H && num(t.market_cap) < OLD_MIN_MCAP) return "mcap_old";
  if (num(t.holder_count) < SAFE.min_holders) return "holders";
  if (num(t.top_10_holder_rate) > SAFE.max_top10) return "top10";
  if (num(t.bundler_rate) > SAFE.max_bundler) return "bundled";
  // Rate fields GMGN may omit: judged only when present (the server-side filter already required them).
  const over = (k: string, max: number) => t[k] != null && t[k] !== "" && num(t[k]) > max;
  if (over("insider_rate", SAFE.max_insider)) return "insiders";
  if (over("dev_team_hold_rate", SAFE.max_dev)) return "dev_holds";
  if (over("top70_sniper_hold_rate", SAFE.max_sniper70)) return "snipers";
  if (over("entrapment_ratio", SAFE.max_entrapment)) return "entrapment";
  if (over("rat_trader_amount_rate", SAFE.max_rat)) return "rat_traders";
  if (num(t.rug_ratio) > SAFE.max_rug_ratio) return "rug_ratio";
  if (num(t.bot_degen_rate) > SAFE.max_bot_rate) return "bots";
  if (avoided(t.address)) return "avoid_list";
  return null;
}
async function bars5m(mint: string, since: number): Promise<Bar[]> {
  const to = now(), by = new Map<number, Bar>();
  for (let hi = to; hi > Math.max(since - 300, to - 300 * 300); hi -= 300 * 100) {
    const page = (await kline(mint, "5m", hi - 300 * 100, hi).catch(() => [])) as { time: number; open: string; high: string; low: string; close: string; volume: string }[];
    for (const c of page) by.set(Math.floor(c.time / 1000), { t: Math.floor(c.time / 1000), o: +c.open, h: +c.high, l: +c.low, c: +c.close, v: +c.volume });
    if (!page.length) break;
  }
  const out: Bar[] = [];
  for (const b of [...by.values()].sort((a, b) => a.t - b.t)) {
    for (let p = out.at(-1); p && b.t - p.t > 300; p = out.at(-1)) out.push({ t: p.t + 300, o: p.c, h: p.c, l: p.c, c: p.c, v: 0 });
    out.push(b);
  }
  return out.slice(0, -1); // the last bar is still forming
}
function pivots(b: Bar[]) {
  const lo: number[] = [], hi: number[] = [], end = b.length - 1;
  for (let i = Math.max(2, end - 60); i <= end - 2; i++) {
    if (b[i].l <= Math.min(b[i - 1].l, b[i - 2].l, b[i + 1].l, b[i + 2].l)) lo.push(b[i].l);
    if (b[i].h >= Math.max(b[i - 1].h, b[i - 2].h, b[i + 1].h, b[i + 2].h)) hi.push(b[i].h);
  }
  return { lo, hi };
}

/** Karma's gate on a full read: clean, or coordinated by 2+ S/A holders with no bad one; and Jev's 1h rug odds. */
function karmaGate(rd: Awaited<ReturnType<typeof spotRead>> | null) {
  const kn = (rd?.dossier as Record<string, any> | undefined)?.karma_now;
  const verdict: string | null = kn?.scan?.verdict ?? null;
  const rug = rd?.jev?.rug_1h?.noul as number | undefined, drop = rd?.jev?.drop_1h?.noul as number | undefined;
  const clean = { verdict, sa_holders: kn?.holders_vs_memory?.sa_holders ?? null, readout: kn?.scan?.readout ?? null, rug_1h: rug ?? null, drop_1h: drop ?? null, top30_bad: kn?.holders_vs_memory?.top30_bad_pct ?? null };
  const sa = (kn?.holders_vs_memory?.sa_holders ?? []) as { wallet: string; pct: number; tags: string[] }[];
  const goodCrowd = verdict === "coordinated" && sa.length >= RULES.sa_min && (kn?.holders_vs_memory?.bad_holders ?? 1) === 0;
  const clusters = ((kn?.scan?.connected_wallets ?? []) as { purse: string; pct_supply: number }[]).filter((c) => !NOT_ONE_HAND.has(c.purse));
  const biggest = Math.max(0, ...clusters.map((c) => c.pct_supply)), together = clusters.reduce((a, c) => a + c.pct_supply, 0);
  const smallCaution = verdict === "caution" && Array.isArray(kn?.scan?.connected_wallets) && biggest <= RULES.small_cluster_pct && together <= RULES.small_total_pct;
  Object.assign(clean, { clusters_pct: +together.toFixed(2), biggest_cluster_pct: +biggest.toFixed(2) });
  const cleanNo = !verdict || !(RULES.verdicts.includes(verdict) || goodCrowd || smallCaution) ? `karma ${verdict ?? "no scan"}${verdict === "coordinated" ? ` (S/A holders ${sa.length}, bad ${kn?.holders_vs_memory?.bad_holders ?? "?"})` : verdict === "caution" ? ` (clusters ${together.toFixed(1)}%, biggest ${biggest.toFixed(1)}%)` : ""}` : typeof rug !== "number" ? "no jev" : rug > RULES.max_rug ? `rug_1h ${rug}` : null;
  return { kn, verdict, rug, clean, cleanNo };
}

/** GMGN's single-coin view shaped like a trending row, so the same safety checks run on a pool's coin. Rug ratio and
 *  insider rate exist only on trending rows: they are left out here (Karma's gate and Jev's rug odds cover that ground). */
async function gmgnRow(mint: string): Promise<Trending | null> {
  const i = (await tokenInfo(mint).catch(() => null)) as Record<string, any> | null;
  if (!i) return null;
  const sec = (await security(mint).catch(() => ({}))) as Record<string, any>;
  const st = i.stat ?? {}, px = num(i.price?.price);
  return {
    address: mint, symbol: i.symbol, open_timestamp: i.open_timestamp, creation_timestamp: i.creation_timestamp,
    renounced_mint: sec.renounced_mint === true ? 1 : 0, renounced_freeze_account: sec.renounced_freeze_account === true ? 1 : 0, is_honeypot: num(sec.honeypot),
    liquidity: i.liquidity, market_cap: px * num(i.circulating_supply), holder_count: i.holder_count, volume: i.price?.volume_1h,
    top_10_holder_rate: st.top_10_holder_rate, bundler_rate: st.top_bundler_trader_percentage, dev_team_hold_rate: st.dev_team_hold_rate,
    top70_sniper_hold_rate: st.top70_sniper_hold_rate, entrapment_ratio: st.top_entrapment_trader_percentage, rat_trader_amount_rate: st.top_rat_trader_percentage, bot_degen_rate: st.bot_degen_rate,
  } as unknown as Trending;
}

/** LP mode's scan: Meteora's pools by score first, then the coin (GMGN safety, Karma, Jev), then the position. */
async function lpScan(st: State) {
  const pools = await poolCandidates();
  const held = new Set((st.lp ?? []).map((p) => p.mint));
  const why: Record<string, number> = {};
  const fresh = pools.filter((p) => !held.has(p.token_x.address) && now() - (st.seen[p.token_x.address] ?? 0) >= COOLDOWN_H * 3600);
  log({ ev: "scan", source: "meteora", pools: pools.length, fresh: fresh.length, top: pools.slice(0, 5).map((p) => `${p.name} ${p.rank.score}`) });
  try { appendFileSync(TREND, JSON.stringify({ t: now(), source: "meteora", pools: pools.map((p) => ({ address: p.address, name: p.name, mint: p.token_x.address, tvl: Math.round(p.tvl), base_fee: p.pool_config.base_fee_pct, bin_step: p.pool_config.bin_step, ...p.rank, vol_1h: p.volume["1h"], vol_24h: p.volume["24h"] })) }) + "\n"); } catch {}
  for (const p of fresh.slice(0, 5)) {
    if ((st.lp ?? []).length >= LP.maxOpen || existsSync(PAUSE)) break;
    const mint = p.token_x.address;
    st.seen[mint] = now();
    const t = await gmgnRow(mint);
    const r = t ? safeReason(t, true) : "no gmgn data";
    if (r) { why[r] = (why[r] ?? 0) + 1; log({ ev: "pass", stage: "gmgn", mint, symbol: p.name.split("-")[0], reason: r, pool: p.name, rank: p.rank }); continue; }
    await lpCandidate(st, t!, p);
  }
  if (Object.keys(why).length) log({ ev: "scan_done", source: "meteora", rejected: why });
}

async function scan(st: State) {
  if (STRATEGY === "lp") return lpScan(st);
  const [a, b] = [await trending("5m", 100, RANK_FILTERS).catch(() => []), await trending("1h", 100, RANK_FILTERS).catch(() => [])];
  const all = new Map<string, Trending>();
  for (const t of [...a, ...b]) all.set(t.address, t);
  const held = new Set([...st.open.map((p) => p.mint), ...st.orders.map((o) => o.mint), ...(st.lp ?? []).map((p) => p.mint)]);
  const why: Record<string, number> = {};
  const pass = [...all.values()].filter((t) => {
    if (held.has(t.address) || now() - (st.seen[t.address] ?? 0) < COOLDOWN_H * 3600) return false;
    const r = safeReason(t);
    if (r) why[r] = (why[r] ?? 0) + 1;
    return !r;
  }).sort((x, y) => num(y.volume) - num(x.volume)).slice(0, 5);
  log({ ev: "scan", trending: all.size, pass: pass.length, rejected: why });
  try { appendFileSync(TREND, JSON.stringify({ t: now(), coins: [...all.values()].map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !/logo|image|banner/.test(k)))) }) + "\n"); } catch {}
  for (const t of pass) {
    if (STRATEGY === "lp") { if ((st.lp ?? []).length >= LP.maxOpen) break; st.seen[t.address] = now(); await lpCandidate(st, t); continue; }
    st.seen[t.address] = now();
    const bars = await bars5m(t.address, num(t.open_timestamp || t.creation_timestamp));
    if (bars.length) (st.follow ??= {})[t.address] = { symbol: t.symbol, at: now(), px0: bars.at(-1)!.c, stage: "chart", lo: bars.at(-1)!.c, hi: bars.at(-1)!.c, done: [] };
    const i5 = ichimoku(bars, "5m");
    const px = bars.at(-1)?.c ?? 0;
    const pv = pivots(bars);
    const pl = i5.usable && px > 0 ? (plan(px, i5, pv.lo.filter((x) => x < px), pv.hi.filter((x) => x > px)) as Record<string, any> | null) : null;
    const ichi = { score: i5.score, position: i5.position, bars: bars.length, style: pl?.stand_aside ? "stand aside" : pl?.style ?? null, rr1: pl?.rr1, sl_pct: pl?.sl_pct, entry_vs_now: pl?.entry_vs_now_pct };
    const chartNo = !pl || pl.stand_aside ? "no plan" : !RULES.styles.includes(pl.style) ? `style ${pl.style}` : !((i5.score ?? -9) >= RULES.min_score) ? `score ${i5.score}` : !(pl.rr1 >= RULES.min_rr) ? `rr ${pl.rr1}` : null;
    if (chartNo) { if (st.follow?.[t.address]) st.follow[t.address].stage = "chart no"; log({ ev: "pass", stage: "chart", mint: t.address, symbol: t.symbol, reason: chartNo, ichi }); continue; }
    // the full read: Karma's scan leads, Jev's drop / rug odds after it (~2-3 min)
    const rd = await spotRead(t.address, t.symbol).catch((e: Error) => (log({ ev: "error", where: "read", mint: t.address, msg: e.message.slice(0, 200) }), null));
    const { kn, verdict, rug, clean, cleanNo } = karmaGate(rd);
    if (cleanNo) { log({ ev: "pass", stage: "clean", mint: t.address, symbol: t.symbol, reason: cleanNo, ichi, clean }); if (st.follow?.[t.address]) st.follow[t.address].stage = "karma no"; if (rd) saveRead(t.address, { t: now(), symbol: t.symbol, trending_row: t, ichi, plan: pl, bars, dossier: rd.dossier, jev: rd.jev, clean, gate: cleanNo }); continue; }
    // the brain: Karma's stored scan in the raw (spotRead just stored it) + the whole read + the plan
    const stored = await import("../../karma/db").then((d) => d.getStoredScan<Record<string, any>>(t.address)).catch(() => null);
    const sc = stored?.scan;
    const karmaScan = sc ? { summary: sc.summary, market_structure: sc.market_structure, holder_entry: sc.holder_entry, holder_behavior: sc.holder_behavior, holder_clusters: sc.holder_clusters, holder_sample: sc.holder_sample, bundles: sc.bundles, token_safety: sc.token_safety, creator_fanout: sc.creator_fanout, dev: sc.dev, flagged_holders: (sc.holders ?? []).filter((h: any) => h.kind !== "wallet" || h.grade).slice(0, 30) } : null;
    const age_h = +((now() - num(t.open_timestamp || t.creation_timestamp)) / 3600).toFixed(1);
    // Preset D: GMGN's own flags beside Karma's, so the brain sees where they disagree (flags, not gates).
    const gmgn = Object.fromEntries(["bundler_rate", "insider_rate", "rat_trader_amount_rate", "entrapment_ratio", "top70_sniper_hold_rate", "dev_team_hold_rate", "creator_token_status", "dev_token_burn_ratio", "is_wash_trading", "rug_ratio", "bot_degen_rate", "smart_degen_count", "renowned_count", "volume", "gas_fee", "liquidity", "top_10_holder_rate"].map((k) => [k, t[k] ?? null]));
    const b = await brain({ symbol: t.symbol, mint: t.address, age_h, mcap: num(t.market_cap), plan: pl!, ichi, karmaScan, dossier: rd!.dossier, jev: rd!.jev, gmgn });
    log({ ev: "brain", mint: t.address, symbol: t.symbol, ...b });
    if (st.follow?.[t.address]) st.follow[t.address].stage = b.trade ? "brain yes" : "brain no";
    saveRead(t.address, { t: now(), symbol: t.symbol, trending_row: t, ichi, plan: pl, bars, karmaScan, dossier: rd!.dossier, jev: rd!.jev, gmgn, brain: b });
    if (!b.trade) { log({ ev: "pass", stage: "brain", mint: t.address, symbol: t.symbol, reason: b.reason, vetoes: b.vetoes, ichi, clean }); continue; }
    const kind = pl!.entry >= px ? (["pullback", "cloud floor", "deeper pullback"].includes(pl!.style) ? "now" : "stop") : "limit";
    const o: Order = { mint: t.address, symbol: t.symbol, at: now(), expires: now() + FILL_H * 3600, kind, entry: pl!.entry, sl: pl!.sl, tp1: pl!.tp1, tp2: pl!.tp2, style: pl!.style, why: { ichi, clean, brain: b, mcap: num(t.market_cap), age_h } };
    st.orders.push(o);
    log({ ev: "order", ...o });
    const ratio = num(t.market_cap) / px; // mcap per $ of price
    note(`📋 SETUP ${t.symbol} · ${o.style} (5m Ichimoku ${(i5.score ?? 0) >= 0 ? "+" : ""}${i5.score}/5, ${i5.position})\nKarma ${verdict} · Jev rug 1h ${(rug! * 100).toFixed(0)}% · brain ${(b.confidence * 100).toFixed(0)}%: ${b.reason}\nage ${o.why.age_h}h · mcap ${usd(num(t.market_cap))}\nentry ${usd(o.entry * ratio)} · SL ${usd(o.sl * ratio)} (${pl!.sl_pct}%) · TP1 ${usd(o.tp1 * ratio)} (${pl!.rr1}R) · TP2 ${usd(o.tp2 * ratio)}\nvalid ${FILL_H}h · ${t.address}`);
  }
}

// ---------- LP ----------
/** A coin past the safety filters: pool first (cheap), then the full read and Karma's gate, then the position. */
async function lpCandidate(st: State, t: Trending, given?: Awaited<ReturnType<typeof poolCandidates>>[number]) {
  const { pool, why } = given ? { pool: given, why: "ok" } : await bestPool(t.address);
  if (!pool) { log({ ev: "pass", stage: "pool", mint: t.address, symbol: t.symbol, reason: why }); return; }
  const fx = await prices([t.address]);
  const px0 = fx.get(t.address);
  if (px0) (st.follow ??= {})[t.address] = { symbol: t.symbol, at: now(), px0, stage: "lp pool", lo: px0, hi: px0, done: [] };
  const rd = await spotRead(t.address, t.symbol).catch((e: Error) => (log({ ev: "error", where: "read", mint: t.address, msg: e.message.slice(0, 200) }), null));
  const { clean, cleanNo } = karmaGate(rd);
  const poolInfo = { pool: pool.address, name: pool.name, tvl: Math.round(pool.tvl), base_fee: pool.pool_config.base_fee_pct, bin_step: pool.pool_config.bin_step, fee_tvl_1h: pool.fee_tvl_ratio["1h"], fee_tvl_24h: pool.fee_tvl_ratio["24h"], vol_24h: Math.round(pool.volume["24h"] ?? 0), rank: given?.rank ?? null };
  if (rd) saveRead(t.address, { t: now(), symbol: t.symbol, trending_row: t, dossier: rd.dossier, jev: rd.jev, clean, gate: cleanNo, pool: poolInfo });
  if (cleanNo) { log({ ev: "pass", stage: "clean", mint: t.address, symbol: t.symbol, reason: cleanNo, clean, pool: poolInfo }); if (st.follow?.[t.address]) st.follow[t.address].stage = "karma no"; return; }
  if (existsSync(PAUSE) || (st.lp ?? []).length >= LP.maxOpen) return;
  const sol = (await prices([WSOL])).get(WSOL);
  if (!sol) return;
  const eqSol = (await lpEquityUsd(st)) / sol;
  const p = await openLp(t.address, t.symbol, pool, sol, eqSol, (st.lp ?? []).length).catch((e: Error) => (log({ ev: "error", where: "lp_open", mint: t.address, msg: e.message.slice(0, 900) }), null));
  if (!p) {
    // a failed open (rolled back, ~0.0015 SOL in fees) may retry at the next scans, twice a day per coin
    const f = ((st.lpFails ??= {})[t.address] ??= { n: 0, day: new Date().toISOString().slice(0, 10) });
    if (f.day !== new Date().toISOString().slice(0, 10)) { f.n = 0; f.day = new Date().toISOString().slice(0, 10); }
    if (++f.n <= 2) delete st.seen[t.address];
    return;
  }
  p.why = { clean, pool: poolInfo, age_h: +((now() - num(t.open_timestamp || t.creation_timestamp)) / 3600).toFixed(1), mcap: num(t.market_cap) };
  (st.lp ??= []).push(p);
  if (st.follow?.[t.address]) st.follow[t.address].stage = "lp open";
  log({ ev: "lp_open", ...p });
  save(st);
  await say(`🌊 LP ${t.symbol} · ${p.solIn.toFixed(3)} SOL ($${LP.usd}) SOL-only bid-ask, ${p.bins} bins down to -${Math.round(LP.rangeDown * 100)}%\npool ${pool.name} · fee ${pool.pool_config.base_fee_pct}% · tvl $${Math.round(pool.tvl / 1e3)}k · last hour fees ${(pool.fee_tvl_ratio["1h"] ?? 0).toFixed(2)}% of tvl\nKarma ${clean.verdict} · Jev rug 1h ${((clean.rug_1h ?? 0) * 100).toFixed(0)}% · closes on the round trip, stop -${Math.round(LP.sl * 100)}%\nhttps://gmgn.ai/sol/token/${t.address}`);
}

/** Wallet SOL + every open LP position, in USD (the kill switch's equity in LP mode). */
async function lpEquityUsd(st: State): Promise<number> {
  const fx = await prices([WSOL, ...(st.lp ?? []).map((p) => p.mint)]);
  const sol = fx.get(WSOL) ?? 0;
  const { solBalance } = await import("../degen/live");
  const free = await solBalance().catch(() => null);
  if (free === null) return BANKROLL_USD; // can't read the wallet: never trip the kill switch on a blind read
  const marks = await lpMarks(st.lp ?? [], fx).catch(() => new Map());
  return (free + (st.lp ?? []).reduce((a, p) => a + (marks.get(p.position)?.value ?? p.last?.value ?? p.solIn), 0)) * sol;
}

async function lpMark(st: State) {
  const open = st.lp ?? [];
  if (!open.length) return;
  const fx = await prices([WSOL, ...open.map((p) => p.mint)]);
  const marks = await lpMarks(open, fx).catch((e: Error) => (log({ ev: "error", where: "lp_marks", msg: e.message.slice(0, 200) }), null));
  if (!marks) return;
  for (const p of [...open]) {
    const m = marks.get(p.position);
    if (!m) continue;
    p.last = { value: m.value, tokenShare: m.tokenShare, feesSol: m.feesSol, at: now() };
    p.filled = Math.max(p.filled, m.tokenShare);
    p.aboveSince = m.tokenShare === 0 ? (p.aboveSince ?? now()) : undefined;
    const reason =
      m.value <= (p.sizeSol ?? p.solIn) * (1 - LP.sl) ? `stop -${Math.round(LP.sl * 100)}%`
      : p.filled >= LP.filled && m.tokenShare <= 1 - LP.roundTripSol ? "round trip"
      : p.filled < LP.filled && p.aboveSince && now() - p.aboveSince >= LP.idleMin * 60 ? "idle above the range"
      : null;
    if (!reason) continue;
    const got = await closeLp(p).catch((e: Error) => { log({ ev: "error", where: "lp_close", mint: p.mint, msg: e.message.slice(0, 300) }); return null; });
    if (got === null) {
      if (now() - ((p as LpPos & { alertAt?: number }).alertAt ?? 0) > 600) { (p as LpPos & { alertAt?: number }).alertAt = now(); await say(`⚠️ LP CLOSE FAILED ${p.symbol} (${reason}); retrying every mark`); }
      continue;
    }
    p.closed = now(); p.reason = reason; p.solOut = got; p.pnl_sol = got - p.solIn;
    st.lp = (st.lp ?? []).filter((x) => x !== p); (st.lpClosed ??= []).push(p);
    // over and over: after a round trip or an idle close the coin may be picked again at the next scan; a stop keeps it out a day
    if (reason.startsWith("stop")) st.seen[p.mint] = now() + 22 * 3600; else delete st.seen[p.mint];
    log({ ev: "lp_close", mint: p.mint, symbol: p.symbol, reason, sol_in: p.solIn, sol_out: got, pnl_sol: p.pnl_sol, fees_sol: m.feesSol, filled: p.filled, hours: +((now() - p.opened) / 3600).toFixed(1) });
    save(st);
    const sol = fx.get(WSOL) ?? 0;
    await say(`${p.pnl_sol >= 0 ? "✅" : "🔴"} LP OUT ${p.symbol} · ${reason} · ${p.pnl_sol >= 0 ? "+" : ""}${p.pnl_sol.toFixed(4)} SOL (${p.pnl_sol * sol >= 0 ? "+" : ""}$${(p.pnl_sol * sol).toFixed(2)}, ${((p.pnl_sol / p.solIn) * 100).toFixed(1)}%) · fees ${m.feesSol.toFixed(4)} SOL · ${((now() - p.opened) / 3600).toFixed(1)}h`);
  }
}

// ---------- the add ----------
/** Does conviction remain? A fresh read through Karma's gate, then the brain asked about adding at this price. */
async function conviction(q: Pos, px: number): Promise<boolean> {
  const rd = await spotRead(q.mint, q.symbol).catch(() => null);
  const { cleanNo, clean } = karmaGate(rd);
  if (cleanNo) { log({ ev: "add_no", mint: q.mint, symbol: q.symbol, stage: "clean", reason: cleanNo }); return false; }
  const stored = await import("../../karma/db").then((d) => d.getStoredScan<Record<string, any>>(q.mint)).catch(() => null);
  const b = await brain({
    symbol: q.symbol, mint: q.mint, age_h: 0, mcap: 0, ichi: {}, karmaScan: stored?.scan ? { summary: stored.scan.summary, market_structure: stored.scan.market_structure, holder_entry: stored.scan.holder_entry, holder_behavior: stored.scan.holder_behavior, holder_clusters: stored.scan.holder_clusters } : null,
    plan: { first_fill: q.firstFill, avg_entry: q.entry, now: px, stop: q.sl, tp: q.tp1 }, dossier: rd!.dossier, jev: rd!.jev,
    note: `ADD decision: Dexter already holds $${APE_USD} of this coin, bought at ${q.firstFill}; it is now ${(((px / (q.firstFill ?? q.entry)) - 1) * 100).toFixed(0)}%. Adding $${ADD_USD} lowers the average entry; the stop stays at ${q.sl} (-${Math.round(SL_PCT * 100)}% from the first fill). Say trade:true only if the dip looks like a shakeout and the holders / Karma evidence still hold up; say no if the drop comes from insiders, the dev or a cluster selling.`,
  });
  log({ ev: "add_brain", mint: q.mint, symbol: q.symbol, ...b, clean });
  return b.trade;
}
async function addTo(st: State, q: Pos, p: number, sol: number) {
  const reservedOthers = st.open.filter((x) => x !== q && !x.added && x.addState !== "no").length * ADD_USD;
  if (existsSync(PAUSE) || st.cash_usd - reservedOthers < ADD_USD) { q.added = true; log({ ev: "add_skip", mint: q.mint, symbol: q.symbol, why: "paused or no cash" }); return; }
  const r = await buy(st, { mint: q.mint, symbol: q.symbol, at: now(), expires: now(), kind: "now", entry: p, sl: q.sl, tp1: q.tp1, tp2: q.tp2, style: q.style, why: {} }, sol, ADD_USD);
  q.added = true;
  if (!r) return;
  const tokens = q.usd / q.entry + r.usd / p;
  q.usd += r.usd; q.entry = q.usd / tokens; q.tp1 = q.entry * (1 + TP_PCT); q.tp2 = q.tp1;
  q.raw = (BigInt(q.raw) + BigInt(r.raw)).toString(); q.rawLeft = (BigInt(q.rawLeft) + BigInt(r.raw)).toString(); q.solIn += r.solIn;
  log({ ev: "add", mint: q.mint, symbol: q.symbol, usd: r.usd, avg_entry: q.entry });
  await say(`➕ ADDED ${q.symbol} · $${r.usd.toFixed(0)} at ${(((p / (q.firstFill ?? p)) - 1) * 100).toFixed(0)}% · average entry now ${(((q.entry / (q.firstFill ?? q.entry)) - 1) * 100).toFixed(0)}% from the first buy · SL still -${Math.round(SL_PCT * 100)}% from the first`);
}

// ---------- Pedro asks in the chat ----------
// Pedro, 30 Oct: "Can I ask 'updates?' in telegram and get some kind of response?". Polled every mark (15 s), only
// Pedro's chat, old messages skipped on the first poll. Any message gets the status: money, open bags, pending
// orders, the last 24h funnel and the last decisions.
const TG = process.env.TELEGRAM_BOT_TOKEN, TG_CHAT = process.env.TELEGRAM_CHAT_ID;
async function status(st: State): Promise<string> {
  const px = await prices([...st.open.map((p) => p.mint), ...st.orders.map((o) => o.mint)]);
  const eq = await equity(st, px);
  const c = st.closed, wins = c.filter((x) => (x.pnl_usd ?? 0) > 0).length, pnl = c.reduce((a, x) => a + (x.pnl_usd ?? 0), 0);
  const ago = (t: number) => (now() - t < 3600 ? `${Math.round((now() - t) / 60)}m` : `${((now() - t) / 3600).toFixed(1)}h`);
  const L = [`📊 Dexter young · ${MODE}${existsSync(PAUSE) ? " · PAUSED" : ""}`, `equity $${eq.toFixed(0)} of $${BANKROLL_USD} · cash $${st.cash_usd.toFixed(0)} · ${c.length} closed (${wins} won) · realized ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}`];
  L.push(st.open.length ? `\nopen ${st.open.length}/${MAX_OPEN}:` : `\nopen 0/${MAX_OPEN}`);
  for (const q of st.open) {
    const p = px.get(q.mint) ?? q.last ?? q.entry, chg = (p / q.entry - 1) * 100;
    const val = p * (q.usd / q.entry) * (Number(q.rawLeft) / Number(q.raw));
    L.push(`${chg >= 0 ? "🟢" : "🔴"} ${q.symbol} ${chg >= 0 ? "+" : ""}${chg.toFixed(0)}% · $${val.toFixed(0)} of $${q.usd.toFixed(0)}${q.added ? " (added)" : ""} · TP +${((q.tp1 / q.entry - 1) * 100).toFixed(0)}% · SL ${((q.sl / q.entry - 1) * 100).toFixed(0)}% · ${ago(q.opened)}`);
  }
  for (const o of st.orders) L.push(`⏳ ${o.symbol} ${o.style} order, ${Math.max(0, Math.round((o.expires - now()) / 60))}m left`);
  if (STRATEGY === "lp") {
    const sol = (await prices([WSOL])).get(WSOL) ?? 0, lc = st.lpClosed ?? [], lpnl = lc.reduce((a, x) => a + (x.pnl_sol ?? 0), 0);
    L.splice(1, 2, `wallet + LPs $${(await lpEquityUsd(st)).toFixed(0)} of $${BANKROLL_USD} · ${lc.length} closed (${lc.filter((x) => (x.pnl_sol ?? 0) > 0).length} won) · realized ${lpnl >= 0 ? "+" : ""}${lpnl.toFixed(4)} SOL ($${(lpnl * sol).toFixed(2)})`, `
LP ${(st.lp ?? []).length}/${LP.maxOpen}${(st.lp ?? []).length ? ":" : ""}`);
    for (const p of st.lp ?? []) {
      const v = p.last?.value ?? p.solIn, chg = (v / p.solIn - 1) * 100;
      L.push(`${chg >= 0 ? "🟢" : "🔴"} ${p.symbol} ${chg >= 0 ? "+" : ""}${chg.toFixed(1)}% · ${v.toFixed(3)} of ${p.solIn.toFixed(3)} SOL · fees ${(p.last?.feesSol ?? 0).toFixed(4)} · ${Math.round((p.last?.tokenShare ?? 0) * 100)}% in coin (max ${Math.round(p.filled * 100)}%) · ${ago(p.opened)}`);
    }
  }
  const day: Record<string, any>[] = existsSync(LOG) ? readFileSync(LOG, "utf8").trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return {}; } }).filter((e) => e.t >= now() - 86400) : [];
  const n = (f: (e: Record<string, any>) => boolean) => day.filter(f).length;
  const scans = day.filter((e) => e.ev === "scan");
  L.push(`\nlast 24h: ${scans.length} scans · ${scans.reduce((a, e) => a + (e.trending ?? 0), 0)} GMGN rows · ${scans.reduce((a, e) => a + (e.pass ?? 0), 0)} past the filters\n${STRATEGY === "lp" ? `no pool ${n((e) => e.ev === "pass" && e.stage === "pool")} · GMGN no ${n((e) => e.ev === "pass" && e.stage === "gmgn")} · ` : ""}chart no ${n((e) => e.ev === "pass" && e.stage === "chart")} · Karma/Jev no ${n((e) => e.ev === "pass" && e.stage === "clean")} · brain no ${n((e) => e.ev === "pass" && e.stage === "brain")} · orders ${n((e) => e.ev === "order")} · apes ${n((e) => e.ev === "open")} · sells ${n((e) => e.ev === "close")} · LP in ${n((e) => e.ev === "lp_open")} · LP out ${n((e) => e.ev === "lp_close")}`);
  const last = day.filter((e) => ["pass", "order", "open", "close", "lp_open", "lp_close"].includes(e.ev)).slice(-5).reverse();
  if (last.length) L.push(`\nlast calls:\n${last.map((e) => `${e.symbol} · ${e.ev === "pass" ? `no: ${e.reason}` : e.ev === "close" ? `sold, ${e.reason}, ${(e.pnl_usd ?? 0) >= 0 ? "+" : ""}$${(e.pnl_usd ?? 0).toFixed(2)}` : e.ev === "lp_close" ? `LP out, ${e.reason}, ${(e.pnl_sol ?? 0) >= 0 ? "+" : ""}${(e.pnl_sol ?? 0).toFixed(4)} SOL` : e.ev === "lp_open" ? "LP in" : e.ev} · ${ago(e.t)} ago`).join("\n")}`);
  const lastScan = scans.at(-1);
  L.push(`\nlast scan ${lastScan ? `${ago(lastScan.t)} ago (${lastScan.source === "meteora" ? `${lastScan.pools} Meteora pools qualify, ${lastScan.fresh} not checked in 2h; top: ${(lastScan.top ?? []).join(", ")}` : `${lastScan.trending} coins, ${lastScan.pass} passed`})` : "none"}`);
  return L.join("\n");
}
async function inbox(st: State) {
  if (!TG || !TG_CHAT) return;
  const r = await fetch(`https://api.telegram.org/bot${TG}/getUpdates?timeout=0&offset=${(st.tgUpdate ?? 0) + 1}`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  if (!r?.ok) return;
  const first = st.tgUpdate === undefined;
  for (const u of ((await r.json()) as { result?: { update_id: number; message?: { chat?: { id: number }; text?: string } }[] }).result ?? []) {
    st.tgUpdate = u.update_id;
    if (first || String(u.message?.chat?.id) !== String(TG_CHAT) || !u.message?.text) continue;
    await tgSend(await status(st)).catch(() => {});
  }
}

// ---------- marks ----------
async function equity(st: State, px: Map<string, number>) {
  const sol = px.get(WSOL) ?? 0;
  let open = 0;
  // what's left of each bag at its price; proceeds of a partial sale (TP1) are already in cash_usd
  for (const p of st.open) open += (px.get(p.mint) ?? p.last ?? 0) * (Number(p.rawLeft) / Number(p.raw)) * (p.usd / p.entry);
  void sol;
  return st.cash_usd + open;
}
async function mark(st: State) {
  // outcomes for every coin looked at (every 5 min: low / high between, a row at each horizon), then dropped after 24h
  if (st.follow && now() - (st.lastFollow ?? 0) >= 300) {
    st.lastFollow = now();
    const fx = await prices(Object.keys(st.follow));
    for (const [mint, f] of Object.entries(st.follow)) {
      const p = fx.get(mint);
      if (p) { f.lo = Math.min(f.lo, p); f.hi = Math.max(f.hi, p); }
      for (const h of FOLLOW_H) if (!f.done.includes(h) && now() - f.at >= h * 3600) {
        f.done.push(h);
        log({ ev: "outcome", mint, symbol: f.symbol, stage: f.stage, h, px0: f.px0, px: p ?? null, ret: p ? +(p / f.px0 - 1).toFixed(4) : null, lo: +(f.lo / f.px0 - 1).toFixed(4), hi: +(f.hi / f.px0 - 1).toFixed(4), priced: !!p });
      }
      if (f.done.length >= FOLLOW_H.length) delete st.follow[mint];
    }
  }
  const px = await prices([...st.open.map((p) => p.mint), ...st.orders.map((o) => o.mint)]);
  const sol = px.get(WSOL);
  if (!sol) return;
  const paused = existsSync(PAUSE);
  // pending orders
  for (const o of [...st.orders]) {
    const p = px.get(o.mint);
    const drop = (why: string) => { st.orders = st.orders.filter((x) => x !== o); log({ ev: "order_off", mint: o.mint, symbol: o.symbol, why }); };
    if (now() > o.expires) { drop("expired"); continue; }
    if (!p) continue;
    if (p <= o.sl) { drop("stop broken before fill"); continue; }
    const hit = o.kind === "now" || (o.kind === "limit" ? p <= o.entry : p >= o.entry);
    if (!hit) continue;
    if (paused) { drop("paused"); continue; }
    if (st.open.length >= MAX_OPEN) { drop("max open"); continue; }
    // the ape plus the add held back for this coin and for every open coin that hasn't added yet
    const reserved = st.open.filter((x) => !x.added && !x.addTried).length * ADD_USD;
    if (st.cash_usd - reserved < APE_USD + ADD_USD) { drop("no cash"); continue; }
    const pos = await buy(st, { ...o, entry: p }, sol);
    drop(pos ? "filled" : "fill failed");
    if (!pos) continue;
    // keep the plan's distances from the real fill
    // one quick TP from the real fill (Pedro, 30 Oct; 2x never came): everything out at +TP_PCT
    pos.firstFill = p; pos.sl = p * (1 - SL_PCT); pos.tp1 = p * (1 + TP_PCT); pos.tp2 = pos.tp1;
    st.open.push(pos);
    log({ ev: "open", ...pos });
    await say(`🟢 APED ${pos.symbol} · $${pos.usd.toFixed(0)} · ${pos.style}\nSL -${Math.round(SL_PCT * 100)}% fixed · add $${ADD_USD} at -${Math.round(ADD_AT * 100)}% if conviction holds · TP +${Math.round(TP_PCT * 100)}% from the average, all out\nhttps://gmgn.ai/sol/token/${pos.mint}`);
  }
  // open positions
  for (const q of [...st.open]) {
    // no Jupiter price (a coin that rugs drops off the price API first): price it from a sell quote for what's left, so
    // the stop still works exactly when it matters most
    let p = px.get(q.mint);
    if (!p) {
      const left = BigInt(q.rawLeft), qt = left > 0n ? await quote(q.mint, WSOL, left) : null;
      p = qt ? ((Number(qt.out) / 1e9) * sol) / ((q.usd / q.entry) * (Number(left) / Number(q.raw))) : q.sl * 0.99; // no route at all = treat as stopped
      log({ ev: "price_fallback", mint: q.mint, symbol: q.symbol, px: p, route: !!qt });
    }
    q.last = p;
    const exit = async (frac: number, reason: string) => {
      const got = await sell(q, frac, sol);
      if (got === null) return false;
      st.cash_usd += got;
      if (BigInt(q.rawLeft) <= 0n) {
        q.closed = now(); q.reason = reason; q.pnl_usd = q.solOut * sol - q.usd;
        st.open = st.open.filter((x) => x !== q); st.closed.push(q);
        log({ ev: "close", mint: q.mint, symbol: q.symbol, reason, pnl_usd: q.pnl_usd });
        note(`${q.pnl_usd >= 0 ? "✅" : "🔴"} SOLD ${q.symbol} · ${reason} · ${q.pnl_usd >= 0 ? "+" : ""}$${q.pnl_usd.toFixed(2)} (${((q.pnl_usd / q.usd) * 100).toFixed(0)}%)`);
      }
      return true;
    };
    const first = q.firstFill ?? q.entry;
    if (p <= q.sl) { await exit(1, "stop -55%"); continue; }
    // the add: once, ADD_AT under the first fill, when the conviction check (started in the background, since a full
    // read takes minutes and the stops can't wait on it) came back yes
    if (!q.added && !q.tp1Done && p <= first * (1 - ADD_AT)) {
      if (!q.addState) { q.addState = "checking"; q.addCheckAt = now(); void conviction(q, p).then((ok) => { q.addState = ok ? "yes" : "no"; }); }
      else if (q.addState === "checking" && now() - (q.addCheckAt ?? 0) > 900) q.addState = "no"; // a check lost to a restart
      else if (q.addState === "yes") await addTo(st, q, p, sol);
    }
    if (p >= q.tp1) await exit(1, `TP +${Math.round(TP_PCT * 100)}%`);
  }
  await lpMark(st);
  // the kill switch (LP mode: wallet SOL + open positions, read once a minute)
  let eq = await equity(st, px);
  if (STRATEGY === "lp") { if (now() - (st.lpEquityAt ?? 0) < 60) return; st.lpEquityAt = now(); eq = await lpEquityUsd(st); }
  if (!paused && eq < BANKROLL_USD * KILL_AT) {
    writeFileSync(PAUSE, `${new Date().toISOString()} equity $${eq.toFixed(2)} < $${BANKROLL_USD * KILL_AT}\n`);
    await say(`🛑 KILL SWITCH: equity $${eq.toFixed(0)} is under half the $${BANKROLL_USD} bankroll. No new buys; open positions keep their exits. Pedro restarts by deleting ${PAUSE}.`);
  }
  if (now() - (st.lastStatus ?? 0) > 6 * 3600) {
    st.lastStatus = now();
    const c = st.closed, wins = c.filter((x) => (x.pnl_usd ?? 0) > 0).length, pnl = c.reduce((a, x) => a + (x.pnl_usd ?? 0), 0);
    note(`📊 equity $${eq.toFixed(0)} of $${BANKROLL_USD} · ${st.open.length} open · ${st.orders.length} pending · ${c.length} closed (${wins} won) · realized ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}${paused ? " · PAUSED" : ""}`);
  }
}

async function main() {
  const once = process.argv.includes("once");
  if (process.argv.includes("status")) { console.log(await status(load())); return; } // what Pedro gets on Telegram
  if (process.argv.includes("lp-funnel")) { // the pool-first funnel up to GMGN safety, nothing read or opened: npm run young -- lp-funnel
    for (const p of await poolCandidates()) { const t = await gmgnRow(p.token_x.address); console.log(p.name.padEnd(16), JSON.stringify(p.rank), "->", t ? safeReason(t, true) ?? "PASS (next: Karma + Jev)" : "no gmgn data", t ? `bundlers ${num(t.bundler_rate).toFixed(2)} top10 ${num(t.top_10_holder_rate).toFixed(2)} mcap $${Math.round(num(t.market_cap) / 1e3)}k` : ""); }
    process.exit(0);
  }
  if (process.argv.includes("lp-sim")) { // build + simulate an LP open for one coin, nothing signed: npm run young -- lp-sim <mint>
    const mint = process.argv.at(-1)!, { pool, why } = await bestPool(mint);
    if (!pool) { console.log(`no pool: ${why}`); return; }
    const sol = (await prices([WSOL])).get(WSOL)!;
    const p = await openLp(mint, "?", pool, sol, 3, 0, true);
    console.log(JSON.stringify({ pool: pool.name, address: pool.address, base_fee: pool.pool_config.base_fee_pct, bin_step: pool.pool_config.bin_step, tvl: Math.round(pool.tvl), fee_tvl_1h: pool.fee_tvl_ratio["1h"], sol_size: p.solIn, bins: p.bins, range: [p.minBin, p.maxBin], simulation: (p.why as any)?.simulation }, null, 1));
    process.exit(0);
  }
  if (LIVE && process.env.LIVE !== "1") throw new Error("YOUNG_LIVE=1 needs LIVE=1 too (and data/lp/LIVE_ARMED)");
  const st = load();
  if (STRATEGY === "lp") console.log(`young hunter ${MODE} LP: $${LP.usd} SOL-only bid-ask, ${LP.maxOpen} open, range -${Math.round(LP.rangeDown * 100)}%, round trip or stop -${Math.round(LP.sl * 100)}%, pools fee >= ${LP.minBaseFeePct}% tvl >= $${LP.minTvl / 1e3}k 1h fees >= ${LP.minFeeTvl1h}%, rug <= ${RULES.max_rug}, bundlers <= ${SAFE.max_bundler}`);
  console.log(`young hunter ${MODE}: $${BANKROLL_USD} bankroll, ape $${APE_USD} + add $${ADD_USD} at -${Math.round(ADD_AT * 100)}%, TP +${Math.round(TP_PCT * 100)}% all out, SL -${Math.round(SL_PCT * 100)}% from the first fill, ${MAX_OPEN} open, kill at -${KILL_AT * 100}%, styles ${RULES.styles.join("/")}, score >= ${RULES.min_score}, Karma ${RULES.verdicts.join("/")}, coordinated by S/A or caution with small clusters`);
  let lastScan = 0, scanning = false;
  for (;;) {
    try {
      // the scan runs beside the marks, one at a time: up to 5 full reads (~3-4 min each under Gecko's 429s) must never
      // hold a stop or a TP for 15+ minutes (30 Oct, the wider funnel made 5 reads a scan the norm)
      if (!scanning && now() - lastScan >= SCAN_S && !existsSync(PAUSE)) {
        lastScan = now(); scanning = true;
        const run = scan(st).catch((e: Error) => log({ ev: "error", where: "scan", msg: e.message.slice(0, 300) })).finally(() => { scanning = false; lastScan = now(); save(st); });
        if (once) await run;
      }
      await mark(st);
      await inbox(st).catch(() => {});
      save(st);
    } catch (e) {
      log({ ev: "error", where: "loop", msg: (e as Error).message.slice(0, 300) });
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, MARK_S * 1000));
  }
}
main();
