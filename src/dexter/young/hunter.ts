import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { kline, trending, type Trending } from "../feeds/gmgn";
import { ichimoku, plan, type Bar } from "../quant/ichimoku";
import { spotRead } from "../quant/read";
import { avoided } from "../quant/floor";
import { send as tgSend } from "../lp/notify";
import { brain } from "./brain";

/**
 * DEXTER · YOUNG (Pedro, 29 Oct: "monitor GMGN trends with your API key, see what's clean and if there's a set-up with all
 * of your tools (adapted ichimoku on clean, newest coins, less than a day old)" ... "I'd go with live trading, YOLO").
 *
 *   scan     every SCAN_S: GMGN trending 5m + 1h, coins 5h-24h old (5m Ichimoku needs 60 bars for its kijun), hard
 *            safety (renounced, no honeypot / wash) and GMGN's holder fields (top 10, bundlers, rug ratio, bots)
 *   chart    5m candles from the launch, Ichimoku 20/60/120/30 and plan() (the card's own levels); only the styles and
 *            scores in RULES pass (set from the 29 Oct young-coin 5m backtest)
 *   clean    the full read (spotRead: every lens, Karma's scan first, then Jev's drop / rug odds): Karma must say clean,
 *            Jev's 1h rug odds under RULES.max_rug
 *   brain    Sonnet 5.5 with thinking (brain.ts) reads all of it plus Karma's raw scan and says yes / no (Pedro, 29 Oct)
 *   order    the plan's entry as a pending order for FILL_H: a pullback / floor fills when price comes down to it, a
 *            reclaim / breakout when price goes up through it; dropped if price breaks the stop first
 *   exits    every MARK_S on Jupiter's price: stop; TP1 sells half and moves the stop to entry; TP2 sells the rest;
 *            time stop HOLD_H
 *   risk     Pedro's numbers, hardcoded (29 Oct): $300 bankroll, $50 bags, 3 open, new buys stop for good when equity
 *            falls under half the bankroll (PAUSE file, only Pedro deletes it). Exits keep running when paused.
 *   mode     PAPER unless YOUNG_LIVE=1 (live sends also need LIVE=1 and data/lp/LIVE_ARMED, lp/live/send.ts)
 * State: data/young/{state.json, log.jsonl, PAUSE}.   npm run young [-- once]
 */
const DIR = process.env.YOUNG_DIR ?? path.join(process.cwd(), "data", "young");
mkdirSync(DIR, { recursive: true });
const STATE = path.join(DIR, "state.json"), LOG = path.join(DIR, "log.jsonl"), PAUSE = path.join(DIR, "PAUSE");
const LIVE = process.env.YOUNG_LIVE === "1";
const MODE = LIVE ? "LIVE" : "paper";
const BANKROLL_USD = 300, BAG_USD = 50, MAX_OPEN = 3, KILL_AT = 0.5;
const SCAN_S = 180, MARK_S = 15, FILL_H = 4, HOLD_H = 12, COOLDOWN_H = 2;
const MIN_AGE_H = 5, MAX_AGE_H = 24;
// Preset A of Pedro's GMGN filter note (29 Oct, gmgn-trending-filters-2026-10-29.md): GMGN's documented thresholds and
// the X consensus, tighter of the two. Sent to GMGN as server-side rank filters (so the 100 coins back are already in
// the age window and past the floor: 127 of 135 were dropped here on age alone) and re-checked here, since GMGN
// silently ignores a filter it doesn't know. Rate filters also drop coins GMGN has no data for: fine, safety first.
const SAFE = { min_liq: 15_000, min_mcap: 50_000, max_mcap: 20_000_000, min_holders: 150, max_top10: 0.3, max_bundler: 0.15, max_insider: 0.1, max_dev: 0.05, max_sniper70: 0.1, max_entrapment: 0.1, max_rat: 0.3, max_rug_ratio: 0.2, max_bot_rate: 0.8 };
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
  max_rug: 0.15,
  verdicts: ["clean"],
  // Pedro, 29 Oct: "it can be coordinated if the top traders are S or A". A coordinated verdict passes when at least
  // SA_MIN of the top-20 holders are Karma S/A callers or traders and none is graded bad (D/F, dumping dev, bundler).
  // danger never passes. The brain still reads the whole scan and can veto.
  sa_min: 2,
};
const WSOL = "So11111111111111111111111111111111111111112";
const JUP = "https://lite-api.jup.ag/swap/v1";
const COST = 0.02; // paper: round-trip swap fees + slippage beyond the quote

type Order = { mint: string; symbol: string; at: number; expires: number; kind: "limit" | "stop" | "now"; entry: number; sl: number; tp1: number; tp2: number; style: string; why: Record<string, unknown> };
type Pos = { mint: string; symbol: string; opened: number; entry: number; sl: number; tp1: number; tp2: number; usd: number; raw: string; rawLeft: string; solIn: number; solOut: number; tp1Done: boolean; style: string; why: Record<string, unknown>; closed?: number; reason?: string; pnl_usd?: number; last?: number; alertAt?: number };
type State = { started: number; cash_usd: number; orders: Order[]; open: Pos[]; closed: Pos[]; seen: Record<string, number>; lastStatus?: number };

const now = () => Math.floor(Date.now() / 1000);
const num = (x: unknown) => (x === null || x === undefined || x === "" ? 0 : Number(x));
const log = (e: Record<string, unknown>) => appendFileSync(LOG, JSON.stringify({ t: now(), ...e }) + "\n");
const say = (text: string) => (log({ ev: "msg", text }), tgSend(`[young ${MODE}] ${text}`).catch(() => {}));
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

async function buy(st: State, o: Order, sol: number): Promise<Pos | null> {
  const lamports = BigInt(Math.floor((BAG_USD / sol) * 1e9));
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
function safeReason(t: Trending): string | null {
  const age = (now() - num(t.open_timestamp || t.creation_timestamp)) / 3600;
  if (!(age >= MIN_AGE_H && age <= MAX_AGE_H)) return "age";
  if (num(t.renounced_mint) !== 1 || num(t.renounced_freeze_account) !== 1) return "not_renounced";
  if (num(t.is_honeypot) === 1 || t.is_wash_trading === true) return "honeypot_or_wash";
  if (num(t.liquidity) < SAFE.min_liq) return "liquidity";
  if (num(t.market_cap) < SAFE.min_mcap || num(t.market_cap) > SAFE.max_mcap) return "mcap";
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

async function scan(st: State) {
  const [a, b] = [await trending("5m", 100, RANK_FILTERS).catch(() => []), await trending("1h", 100, RANK_FILTERS).catch(() => [])];
  const all = new Map<string, Trending>();
  for (const t of [...a, ...b]) all.set(t.address, t);
  const held = new Set([...st.open.map((p) => p.mint), ...st.orders.map((o) => o.mint)]);
  const why: Record<string, number> = {};
  const pass = [...all.values()].filter((t) => {
    if (held.has(t.address) || now() - (st.seen[t.address] ?? 0) < COOLDOWN_H * 3600) return false;
    const r = safeReason(t);
    if (r) why[r] = (why[r] ?? 0) + 1;
    return !r;
  }).sort((x, y) => num(y.volume) - num(x.volume)).slice(0, 5);
  log({ ev: "scan", trending: all.size, pass: pass.length, rejected: why });
  for (const t of pass) {
    st.seen[t.address] = now();
    const bars = await bars5m(t.address, num(t.open_timestamp || t.creation_timestamp));
    const i5 = ichimoku(bars, "5m");
    const px = bars.at(-1)?.c ?? 0;
    const pv = pivots(bars);
    const pl = i5.usable && px > 0 ? (plan(px, i5, pv.lo.filter((x) => x < px), pv.hi.filter((x) => x > px)) as Record<string, any> | null) : null;
    const ichi = { score: i5.score, position: i5.position, bars: bars.length, style: pl?.stand_aside ? "stand aside" : pl?.style ?? null, rr1: pl?.rr1, sl_pct: pl?.sl_pct, entry_vs_now: pl?.entry_vs_now_pct };
    const chartNo = !pl || pl.stand_aside ? "no plan" : !RULES.styles.includes(pl.style) ? `style ${pl.style}` : !((i5.score ?? -9) >= RULES.min_score) ? `score ${i5.score}` : !(pl.rr1 >= RULES.min_rr) ? `rr ${pl.rr1}` : null;
    if (chartNo) { log({ ev: "pass", stage: "chart", mint: t.address, symbol: t.symbol, reason: chartNo, ichi }); continue; }
    // the full read: Karma's scan leads, Jev's drop / rug odds after it (~2-3 min)
    const rd = await spotRead(t.address, t.symbol).catch((e: Error) => (log({ ev: "error", where: "read", mint: t.address, msg: e.message.slice(0, 200) }), null));
    const kn = (rd?.dossier as Record<string, any> | undefined)?.karma_now;
    const verdict: string | null = kn?.scan?.verdict ?? null;
    const rug = rd?.jev?.rug_1h?.noul as number | undefined, drop = rd?.jev?.drop_1h?.noul as number | undefined;
    const clean = { verdict, sa_holders: kn?.holders_vs_memory?.sa_holders ?? null, readout: kn?.scan?.readout ?? null, rug_1h: rug ?? null, drop_1h: drop ?? null, top30_bad: kn?.holders_vs_memory?.top30_bad_pct ?? null };
    const sa = (kn?.holders_vs_memory?.sa_holders ?? []) as { wallet: string; pct: number; tags: string[] }[];
    const goodCrowd = verdict === "coordinated" && sa.length >= RULES.sa_min && (kn?.holders_vs_memory?.bad_holders ?? 1) === 0;
    const cleanNo = !verdict || !(RULES.verdicts.includes(verdict) || goodCrowd) ? `karma ${verdict ?? "no scan"}${verdict === "coordinated" ? ` (S/A holders ${sa.length}, bad ${kn?.holders_vs_memory?.bad_holders ?? "?"})` : ""}` : typeof rug !== "number" ? "no jev" : rug > RULES.max_rug ? `rug_1h ${rug}` : null;
    if (cleanNo) { log({ ev: "pass", stage: "clean", mint: t.address, symbol: t.symbol, reason: cleanNo, ichi, clean }); continue; }
    // the brain: Karma's stored scan in the raw (spotRead just stored it) + the whole read + the plan
    const stored = await import("../../karma/db").then((d) => d.getStoredScan<Record<string, any>>(t.address)).catch(() => null);
    const sc = stored?.scan;
    const karmaScan = sc ? { summary: sc.summary, market_structure: sc.market_structure, holder_entry: sc.holder_entry, holder_behavior: sc.holder_behavior, holder_clusters: sc.holder_clusters, holder_sample: sc.holder_sample, bundles: sc.bundles, token_safety: sc.token_safety, creator_fanout: sc.creator_fanout, dev: sc.dev, flagged_holders: (sc.holders ?? []).filter((h: any) => h.kind !== "wallet" || h.grade).slice(0, 30) } : null;
    const age_h = +((now() - num(t.open_timestamp || t.creation_timestamp)) / 3600).toFixed(1);
    // Preset D: GMGN's own flags beside Karma's, so the brain sees where they disagree (flags, not gates).
    const gmgn = Object.fromEntries(["bundler_rate", "insider_rate", "rat_trader_amount_rate", "entrapment_ratio", "top70_sniper_hold_rate", "dev_team_hold_rate", "creator_token_status", "dev_token_burn_ratio", "is_wash_trading", "rug_ratio", "bot_degen_rate", "smart_degen_count", "renowned_count", "volume", "gas_fee", "liquidity", "top_10_holder_rate"].map((k) => [k, t[k] ?? null]));
    const b = await brain({ symbol: t.symbol, mint: t.address, age_h, mcap: num(t.market_cap), plan: pl!, ichi, karmaScan, dossier: rd!.dossier, jev: rd!.jev, gmgn });
    log({ ev: "brain", mint: t.address, symbol: t.symbol, ...b });
    if (!b.trade) { log({ ev: "pass", stage: "brain", mint: t.address, symbol: t.symbol, reason: b.reason, vetoes: b.vetoes, ichi, clean }); continue; }
    const kind = pl!.entry >= px ? (["pullback", "cloud floor", "deeper pullback"].includes(pl!.style) ? "now" : "stop") : "limit";
    const o: Order = { mint: t.address, symbol: t.symbol, at: now(), expires: now() + FILL_H * 3600, kind, entry: pl!.entry, sl: pl!.sl, tp1: pl!.tp1, tp2: pl!.tp2, style: pl!.style, why: { ichi, clean, brain: b, mcap: num(t.market_cap), age_h } };
    st.orders.push(o);
    log({ ev: "order", ...o });
    const ratio = num(t.market_cap) / px; // mcap per $ of price
    await say(`📋 SETUP ${t.symbol} · ${o.style} (5m Ichimoku ${(i5.score ?? 0) >= 0 ? "+" : ""}${i5.score}/5, ${i5.position})\nKarma ${verdict} · Jev rug 1h ${(rug! * 100).toFixed(0)}% · brain ${(b.confidence * 100).toFixed(0)}%: ${b.reason}\nage ${o.why.age_h}h · mcap ${usd(num(t.market_cap))}\nentry ${usd(o.entry * ratio)} · SL ${usd(o.sl * ratio)} (${pl!.sl_pct}%) · TP1 ${usd(o.tp1 * ratio)} (${pl!.rr1}R) · TP2 ${usd(o.tp2 * ratio)}\nvalid ${FILL_H}h · ${t.address}`);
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
    if (st.cash_usd < BAG_USD) { drop("no cash"); continue; }
    const pos = await buy(st, { ...o, entry: p }, sol);
    drop(pos ? "filled" : "fill failed");
    if (!pos) continue;
    // keep the plan's distances from the real fill
    pos.sl = p * (o.sl / o.entry); pos.tp1 = p * (o.tp1 / o.entry); pos.tp2 = p * (o.tp2 / o.entry);
    st.open.push(pos);
    log({ ev: "open", ...pos });
    await say(`🟢 BUY ${pos.symbol} · $${pos.usd.toFixed(0)} · ${pos.style}\nSL ${((pos.sl / p - 1) * 100).toFixed(1)}% · TP1 +${((pos.tp1 / p - 1) * 100).toFixed(1)}% (sell half, stop to entry) · TP2 +${((pos.tp2 / p - 1) * 100).toFixed(1)}%\nhttps://gmgn.ai/sol/token/${pos.mint}`);
  }
  // open positions
  for (const q of [...st.open]) {
    // no Jupiter price (a coin that rugs drops off the price API first): price it from a sell quote for what's left, so
    // the stop and the time stop still work exactly when they matter most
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
        await say(`${q.pnl_usd >= 0 ? "✅" : "🔴"} SOLD ${q.symbol} · ${reason} · ${q.pnl_usd >= 0 ? "+" : ""}$${q.pnl_usd.toFixed(2)} (${((q.pnl_usd / q.usd) * 100).toFixed(0)}%)`);
      }
      return true;
    };
    if (p <= q.sl) await exit(1, q.tp1Done ? "stop at entry after TP1" : "stop");
    else if (p >= q.tp2) await exit(1, "TP2");
    else if (!q.tp1Done && p >= q.tp1) { if (await exit(0.5, "TP1")) { q.tp1Done = true; q.sl = q.entry; log({ ev: "tp1", mint: q.mint, symbol: q.symbol }); await say(`💰 TP1 ${q.symbol}: half sold, stop moved to entry`); } }
    else if (now() - q.opened > HOLD_H * 3600) await exit(1, `time stop ${HOLD_H}h`);
  }
  // the kill switch
  const eq = await equity(st, px);
  if (!paused && eq < BANKROLL_USD * KILL_AT) {
    writeFileSync(PAUSE, `${new Date().toISOString()} equity $${eq.toFixed(2)} < $${BANKROLL_USD * KILL_AT}\n`);
    await say(`🛑 KILL SWITCH: equity $${eq.toFixed(0)} is under half the $${BANKROLL_USD} bankroll. No new buys; open positions keep their exits. Pedro restarts by deleting ${PAUSE}.`);
  }
  if (now() - (st.lastStatus ?? 0) > 6 * 3600) {
    st.lastStatus = now();
    const c = st.closed, wins = c.filter((x) => (x.pnl_usd ?? 0) > 0).length, pnl = c.reduce((a, x) => a + (x.pnl_usd ?? 0), 0);
    await say(`📊 equity $${eq.toFixed(0)} of $${BANKROLL_USD} · ${st.open.length} open · ${st.orders.length} pending · ${c.length} closed (${wins} won) · realized ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}${paused ? " · PAUSED" : ""}`);
  }
}

async function main() {
  const once = process.argv.includes("once");
  if (LIVE && process.env.LIVE !== "1") throw new Error("YOUNG_LIVE=1 needs LIVE=1 too (and data/lp/LIVE_ARMED)");
  const st = load();
  console.log(`young hunter ${MODE}: $${BANKROLL_USD} bankroll, $${BAG_USD} bags, ${MAX_OPEN} open, kill at -${KILL_AT * 100}%, styles ${RULES.styles.join("/")}, score >= ${RULES.min_score}, Karma ${RULES.verdicts.join("/")}`);
  if (!existsSync(STATE)) await say(`started: $${BANKROLL_USD} bankroll, $${BAG_USD} bags, max ${MAX_OPEN} open, kill at -${KILL_AT * 100}%. Coins ${MIN_AGE_H}-${MAX_AGE_H}h old from GMGN trending, 5m Ichimoku (${RULES.styles.join(", ")}; score >= ${RULES.min_score}), Karma clean, Jev rug 1h <= ${RULES.max_rug * 100}%.`);
  let lastScan = 0;
  for (;;) {
    try {
      if (now() - lastScan >= SCAN_S && !existsSync(PAUSE)) { lastScan = now(); await scan(st); save(st); }
      await mark(st);
      save(st);
    } catch (e) {
      log({ ev: "error", where: "loop", msg: (e as Error).message.slice(0, 300) });
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, MARK_S * 1000));
  }
}
main();
