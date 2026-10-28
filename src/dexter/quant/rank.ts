import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { holders } from "../feeds/gmgn";
import { karmaNow } from "../feeds/karmaNow";
import { writeDexread } from "../feeds/karmaFacts";
import { jevAsk } from "../lp/dossier";
import { dexPair, dropP, floorNow, logCall, spotRead, upFirst } from "./read";
import { BREAK_EVEN, NEED, TARGET, fmtMcap, strengthLabel, thesisLoop, type Thesis } from "./decide";
import { karmaAged, karmaChart, karmaMarket } from "../feeds/karmaNow";
import { FLOOR, MIN_TRADE_MCAP, avoided } from "./floor";

/**
 * THE RANK (Pedro, 16 Oct): not "will it pump" but a sharper filter. One ranked list per sweep, three conditions:
 *   survives          low drop risk (Jev's drop number ranks at AUC ~0.8, the drop model beside it)
 *   real accumulation Karma's full scan is clean (no purse-funded wallet clusters, no closed loops, no bump bots, no
 *                     manufactured book), the top 20 holders are net buying, new holders are arriving
 *   market gate       the list is only LIVE when the market is good: SOL's trend, the breadth of this sweep's own
 *                     universe, and how often Dexter's recent reads actually hit +50% before -35% (the realized regime)
 * Karma's tools are re-run on every read coin first (16 Oct sync, real-quote pools fix), so a sweep read before the
 * fix is judged on the fixed scan. Jev also grades each coin's DATA QUALITY and names the weakest input: a rank on
 * missing data is not a rank. Measured on the ledger as by="rank" (buy weak = live pick, watch weak = pick while the
 * gate is shut); break-even for the +50/-35 bracket is a 41% hit rate, ~44% after fees.
 *
 *   npm run quant -- rank [sweep file]   default: the latest saved sweep
 *   npm run quant -- rank more [maxMcap=none] [minAgeH=6]   (never below the $5M floor, floor.ts)
 *       the sweep only deep-reads its top 15 by 1h volume, so the quieter coins (where a level that holds while
 *       wallets accumulate actually lives) never got Karma's scan. This reads every screened coin of the latest sweep
 *       under maxMcap and over minAgeH that wasn't read yet, saves them as a sweep file, and ranks that.
 *       (Pedro, 16 Oct: "nothing good in the 6h universe? even less than 1M")
 */
type H = Record<string, any>;
const DIR = () => path.join(process.cwd(), "data", "quant");
const r2 = (x: number | null | undefined) => (x == null || !isFinite(x) ? null : Math.round(x * 100) / 100);
const VETO_VERDICTS = new Set(["danger", "coordinated"]);
/** Rank reuses the sweep's Karma scan up to this age. */
const SWEPT_FRESH_MIN = 120;
/** The distribution gate (Pedro, 26 Oct: "you wouldn't ever suggest me something with a distribution in a bad spot right?"):
 *  never suggested, never on watch, never sent to Grok, when the holders pillar reads distributing / insiders exiting.
 *  Concentration (one wallet's dump leaves under half the price, the top 10's under a fifth) is a veto only under
 *  smallMcap; above it the top 10 get graded by Karma and only bad hands that can rock it veto ("if you have fair people
 *  as top holders ... they will probably hold. If we have unfair people with this combination, then it will probably
 *  rock"). Either way the card prints the damage so Pedro can check who's pushing it. */
const DIST = { top1Left: 50, top10Left: 20, badLeft: 50, smallMcap: 80_000, phases: new Set(["distributing"]), controls: new Set(["insiders_exiting"]) };

/**
 * Karma's grade on the coin's top 10 wallets (pools out): its stored record first (caller, trader and dev grades, wallet
 * memory, style), and a behaviour read from the chain for each one it has never checked, remembered for next time.
 * Returns the share of supply in bad, good and unknown hands, and what the bad hands' dump would leave of the price.
 */
async function gradeTop10(mint: string, mcap: number, quoteUsd: number) {
  const top = ((await holders(mint).catch(() => [])) as H[]).filter((h) => !(Number(h.addr_type) === 2 || h.exchange)).slice(0, 10);
  if (!top.length) return null;
  const pct = new Map(top.map((h) => [String(h.address), Number(h.amount_percentage) * 100 || 0]));
  const [{ recordsFor, rememberStyle }, { fingerprintWallet }, { serverCache }] = await Promise.all([import("../../karma/holders-now"), import("../../karma/engine/fingerprint"), import("../../karma/registry")]);
  const wallets = [...pct.keys()];
  let recs = await recordsFor(wallets);
  const unchecked = wallets.filter((w) => recs.get(w)?.unchecked);
  // three at a time, 45 s each: a wallet whose walk runs long stays unknown this time (its trade log keeps what was read)
  let graded = 0;
  for (let i = 0; i < unchecked.length; i += 3)
    await Promise.all(unchecked.slice(i, i + 3).map(async (w) => {
      const b = await Promise.race([fingerprintWallet(w, serverCache, Math.floor(Date.now() / 1000)), new Promise<null>((r) => setTimeout(() => r(null), 45_000))]).catch(() => null);
      if (b && b.klass !== "no-data") { graded++; await rememberStyle({ wallet: w, klass: b.klass, verdict: b.verdict, one_shot_share: b.one_shot_share, checked_at: b.checked_at }).catch(() => undefined); }
    }));
  if (unchecked.length) recs = await recordsFor(wallets);
  // 28 Oct: Karma's holders-now only turns a style into "bad" (dumper, sniper); diamond hands and position traders stayed
  // "unknown", so good read 0% on every coin. For the question this asks (will the top 10 hold?) they're the good hands.
  const HOLDS = new Set(["diamond hands", "position trader"]);
  const verdictOf = (w: string) => { const r = recs.get(w); return r?.verdict === "unknown" && (r.tags ?? []).some((t: string) => HOLDS.has(t)) ? "good" : r?.verdict ?? "unknown"; };
  const share = (v: string) => +wallets.filter((w) => verdictOf(w) === v).reduce((a, w) => a + pct.get(w)!, 0).toFixed(2);
  const bad = share("bad");
  const left = (p: number) => +(100 / (1 + (p / 100) * mcap / Math.max(1, quoteUsd)) ** 2).toFixed(1);
  return {
    good_pct: share("good"), bad_pct: bad, unknown_pct: share("unknown"), bad_dump_leaves_pct: quoteUsd ? left(bad) : null, graded_now: graded, tried_now: unchecked.length,
    rows: wallets.map((w) => ({ wallet: w, pct: +pct.get(w)!.toFixed(2), verdict: verdictOf(w), tags: recs.get(w)?.tags ?? [] })),
  };
}
const MAX_DROP = 0.3; // Jev's drop number above this = not a survivor (base rate ~14%, Jev said 25-50% → 50% dropped)

export async function sol() {
  const k = await fetch("https://api.binance.com/api/v3/klines?symbol=SOLUSDT&interval=1h&limit=168", { signal: AbortSignal.timeout(10_000) }).then((r) => r.json()).catch(() => null) as string[][] | null;
  if (!Array.isArray(k) || k.length < 25) return null;
  const c = k.map((x) => +x[4]), now = c[c.length - 1];
  return { usd: r2(now), h24_pct: r2((now / c[c.length - 25] - 1) * 100), d7_pct: r2((now / c[0] - 1) * 100) };
}

/** The realized regime: of Dexter's reads whose 24h is in, how the last 72h of them did against all of them. */
export function regime() {
  let O: Record<string, H> = {};
  try { O = JSON.parse(readFileSync(path.join(DIR(), "outcomes.json"), "utf8")); } catch {}
  const floor = floorNow(); // reads at the ACT floor and up only (floor.ts)
  const rows = Object.entries(O).filter(([k, x]) => !k.startsWith("call:") && x?.h24 && x.t0 && floor.read(k)).map(([, x]) => x);
  const since = Date.now() / 1000 - 4 * 86400; // 72h of reads whose 24h is complete = t0 in the last 4 days
  const rate = (R: H[], f: (x: H) => boolean) => (R.length ? r2(R.filter(f).length / R.length) : null);
  const recent = rows.filter((x) => x.t0 >= since);
  const U = TARGET.up * 100, D = TARGET.down * 100;
  const of = (R: H[]) => {
    const G = R.filter((x) => x.h24.touch);
    return { reads: R.length, reached_up25: rate(R, (x) => x.h24.max >= TARGET.up), fell20: rate(R, (x) => x.h24.min <= -TARGET.down), fell35: rate(R, (x) => x.h24.down35), up25_before_down20: G.length >= 20 ? rate(G, (x) => !!upFirst(x.h24, U, D)) : null, graded_for_order: G.length, up50_first: rate(R, (x) => x.h24.up50_first) };
  };
  return { all: of(rows), last_72h: of(recent) };
}

/** What we actually got for a coin, measured, before Jev is asked to grade it. */
function coverage(d: H, k: H | null) {
  const out: string[] = [];
  if (!k) out.push("karma_now missing");
  if (k && !k.scan) out.push("karma scan failed");
  if (k?.scan?.partial) out.push("karma scan partial (ran out of time)");
  if (k?.scan && !k.scan.eligible) out.push(`karma scan refused: ${(k.scan.refusal ?? []).join(", ")}`);
  const scanMcap = k?.scan?.mcap_usd, dexMcap = d.mcap_usd;
  if (scanMcap && dexMcap && (scanMcap / dexMcap > 3 || dexMcap / scanMcap > 3)) out.push(`karma scan market cap ${Math.round(scanMcap)} vs DexScreener ${Math.round(dexMcap)}: the scan's market flags are suspect`);
  if (!k?.day) out.push("last-day trades missing");
  else if (k.day.trades_read === 0) out.push("last-day trades: feed returned 0 trades (silent failure)");
  else if (!k.day.complete) out.push(`last-day trades cover only ${k.day.hours_covered}h of 24h`);
  const vol1h = d.money_all_trades?.["1h"]?.volume_usd ?? (d.money_all_trades?.["1h"]?.buy_usd ?? 0) + (d.money_all_trades?.["1h"]?.sell_usd ?? 0);
  if (k?.life?.stage === "quiet" && vol1h > 50_000) out.push(`life stage says quiet but 1h volume is $${Math.round(vol1h / 1000)}k (Gecko volume likely null)`);
  if (!d.launch_forensics) out.push("isitbundled launch forensics missing");
  if (!d.pump_social) out.push("pump.fun social missing");
  if (d.big_money_500usd == null) out.push("Gecko $500+ trades missing");
  if (d.drained_at_read) out.push("pool drained at read");
  return out;
}

export async function rankMore(maxMcap = Infinity, minAgeH = 6, limit = 15) {
  const f = path.join(DIR(), readdirSync(DIR()).filter((x) => /^\d{4}-\d\d-\d\dT\d{4}\.json$/.test(x)).sort().pop()!);
  const saved = JSON.parse(readFileSync(f, "utf8")) as H[];
  const read = new Set(saved.filter((r) => r?.kind === "spot").map((r) => r.dossier?.mint));
  const screens = saved.filter((r) => r?.kind === "screen");
  // the busiest first, capped: each read is ~2 min with Karma's scan and chart (17 Oct: 35 unread $5M+ coins = ~25 min)
  const todo = screens.filter((r) => r.age_hours >= minAgeH && r.mcap_usd >= MIN_TRADE_MCAP && r.mcap_usd < maxMcap && !read.has(r.mint)).sort((a, b) => (b.volume_usd?.h1 ?? 0) - (a.volume_usd?.h1 ?? 0)).slice(0, limit);
  console.log(`rank more: ${todo.length} unread coins in ${path.basename(f)} (>= ${minAgeH}h, $${MIN_TRADE_MCAP / 1e6}M+${Number.isFinite(maxMcap) ? `, < $${Math.round(maxMcap / 1e6)}M` : ""})`);
  const out: H[] = [...screens], queue = [...todo];
  const worker = async () => {
    for (let r; (r = queue.shift()); ) {
      const x = await spotRead(r.mint, r.symbol, r).catch((e) => (console.log(`  spot ${r.symbol}: ${(e as Error).message}`), null));
      if (x) { out.push(x); console.log(`  read ${r.symbol.padEnd(12)} drop ${(x as H).jev?.drop_1h?.noul ?? "-"} · karma ${(x as H).dossier?.karma_now?.scan?.verdict ?? "-"}`); }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const g = path.join(DIR(), `more-${path.basename(f)}`);
  writeFileSync(g, JSON.stringify(out, null, 1));
  console.log(`saved ${g}`);
  return rank(g, { fresh: false });
}

export async function rank(file?: string, opts: { fresh?: boolean } = {}) {
  const f = file ? path.resolve(file) : path.join(DIR(), readdirSync(DIR()).filter((x) => /^\d{4}-\d\d-\d\dT\d{4}\.json$/.test(x)).sort().pop()!);
  const saved = JSON.parse(readFileSync(f, "utf8")) as H[];
  const spots = saved.filter((r) => r?.kind === "spot" && r.dossier?.mint && !avoided(r.dossier.mint)); // hard avoids (floor.ts) never get a thesis
  const screens = saved.filter((r) => r?.kind === "screen");
  console.log(`rank: ${spots.length} read coins from ${path.basename(f)}`);

  // 1. Karma's tools again, two at a time, 4 min each (17 Oct: three at once with GMGN holder calls throttled every scan
  // to a timeout, 3 hours for 9 coins). A scan that fails or times out falls back to the sweep's own, marked with its age:
  // the rank is never worse than the sweep. And the price now (the sweep's reads can be hours old by the rank).
  const fresh = new Map<string, H | null>(), pairNow = new Map<string, H | null>(), chartNow = new Map<string, H>();
  const queue = [...spots];
  const timeout = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
  const worker = async () => {
    for (let r; (r = queue.shift()); ) {
      const d = r.dossier;
      pairNow.set(d.mint, await dexPair(d.mint).catch(() => null));
      const swept = d.karma_now?.scan ? { ...d.karma_now, scan_from: "sweep", scan_age_min: Math.round((Date.now() / 1000 - (d.read_at ?? 0)) / 60) } : null;
      let k: H | null = null;
      // the sweep's scan when it is under SWEPT_FRESH_MIN old (26 Oct: re-scanning all 17 took 40 min of rank on Gecko's
      // free tier, for holders that barely move in an hour); an older or missing one is scanned again
      if (swept && swept.scan_age_min <= SWEPT_FRESH_MIN) k = swept;
      else if (opts.fresh !== false) {
        const top = (await timeout(holders(d.mint), 30_000).catch(() => null) ?? []) as H[];
        const dev = d.launch_forensics?.dev ?? d.dev?.address ?? null;
        k = await timeout(karmaNow(d.mint, top as never, dev, { freshScan: true })(), 420_000).catch(() => null);
        if (k?.scan) k.scan_from = "fresh";
      }
      if (!k?.scan) k = swept ?? k;
      fresh.set(d.mint, k);
      // the chart pillar wants the chart now, not at the read: Karma's chart read again, and How it aged (1h → 30d)
      const [ch, aged] = await Promise.all([timeout(karmaChart(d.mint, d.symbol ?? null), 480_000), timeout(karmaAged(d.mint), 60_000).catch(() => null)]);
      chartNow.set(d.mint, { chart: ch ?? d.karma_chart ?? null, aged });
      console.log(`  karma ${d.symbol.padEnd(12)} ${k?.scan?.verdict ?? (k?.scan ? "not eligible" : "scan failed")}${k?.scan_from === "sweep" ? ` (sweep's scan, ${k.scan_age_min} min old)` : ""}`);
    }
  };
  await Promise.all([worker(), worker()]);

  // 2. The market
  const ch6 = screens.map((s) => Number(s.screen?.price_change?.h6 ?? s.price_change?.h6)).filter((x) => isFinite(x)).sort((a, b) => a - b);
  const ch1 = screens.map((s) => Number(s.screen?.price_change?.h1 ?? s.price_change?.h1)).filter((x) => isFinite(x)).sort((a, b) => a - b);
  const med = (a: number[]) => (a.length ? r2(a[a.length >> 1]) : null);
  const market = {
    sol: await sol(),
    sweep_universe: { coins: ch6.length, median_6h_pct: med(ch6), share_up_6h: ch6.length ? r2(ch6.filter((x) => x > 0).length / ch6.length) : null, median_1h_pct: med(ch1) },
    dexter_realized: regime(),
    karma_tide: await karmaMarket().catch(() => null), // Karma's market tide: BTC/SOL/ETH trend, funding, OI (17 Oct)
  };
  const gateJ = await jevAsk("Dexter rank market gate", {
    question: "Is the Solana memecoin market good enough right now for coins that hold their level after accumulation to break upward in the next 24h? sol: SOL price trend. sweep_universe: this sweep's 1h+-old, " + FLOOR + "+ coins, median 6h and 1h change and the share up over 6h. dexter_realized: of Dexter's own " + FLOOR + "+ reads, what the next 24h did (reached +25%, fell 20%, fell 35%, +25% before -20%), over all of them and over those read in the last 72h (the realized regime: higher recent than overall = a market that is paying). karma_tide: Karma's read of the majors (BTC leads; risk-off = memecoins swim against it; crowded longs = a flush risk).",
    market,
  }, {
    gate: { type: "choice", instructions: "The market for upside right now.", criteria: { good: "paying: risk-on, upside breaks happen", neutral: "mixed: no clear tailwind", bad: "risk-off: breaks fail, bleed dominates" } },
  }).catch(() => null);
  const gate = gateJ?.answers?.gate?.choice ?? "neutral";
  console.log(`market: SOL ${market.sol?.h24_pct ?? "?"}% 24h, ${market.sol?.d7_pct ?? "?"}% 7d · universe median 6h ${market.sweep_universe.median_6h_pct}% (${Math.round((market.sweep_universe.share_up_6h ?? 0) * 100)}% up) · realized ${FLOOR}+: reached +25% ${market.dexter_realized.last_72h.reached_up25} last 72h vs ${market.dexter_realized.all.reached_up25} all, fell 20% ${market.dexter_realized.last_72h.fell20} vs ${market.dexter_realized.all.fell20} · tide ${market.karma_tide?.risk ?? "?"} → gate ${gate.toUpperCase()}`);

  // 3. Per coin: hard vetoes, then Jev
  const rows: H[] = [];
  for (const r of spots) {
    const d = r.dossier, k = fresh.get(d.mint) ?? d.karma_now ?? null;
    const cov = coverage(d, k);
    const pDrop = typeof r.jev?.drop_1h?.noul === "number" ? r.jev.drop_1h.noul : null;
    const model = dropP(Number(d.age_hours) || 0, Number(d.money_all_trades?.["1h"]?.buys) || 0, Number(d.price_change?.h6) || 0);
    const top20 = (k?.day?.top20_trades ?? []) as H[];
    const top20Net = top20.reduce((a, t) => a + (t.buy_sol ?? 0) - (t.sell_sol ?? 0), 0);
    const oneHand = (d.exit_impact?.groups ?? []).filter((g: H) => g.wallets && g.group !== "top100" && g.price_left_pct < 30).map((g: H) => `${g.group} ${g.supply_pct}% leaves ${g.price_left_pct}%`);
    const veto: string[] = [];
    const scanSuspect = cov.some((c) => c.startsWith("karma scan market cap"));
    if (k?.scan?.verdict && VETO_VERDICTS.has(k.scan.verdict) && !scanSuspect) veto.push(`Karma: ${k.scan.verdict}`);
    if (pDrop != null && pDrop > MAX_DROP) veto.push(`drop risk ${pDrop}`);
    if (k?.scan?.connected_wallets?.some((c: H) => (c.pct_supply ?? 0) >= 5)) veto.push("purse-funded cluster >= 5%");
    const left = (g: string) => (d.exit_impact?.groups ?? []).find((x: H) => x.group === g && x.wallets)?.price_left_pct as number | undefined;
    const t1 = left("top1"), t10 = left("top10");
    const conc = [t1 != null && t1 < DIST.top1Left ? `top1 dump leaves ${t1}%` : null, t10 != null && t10 < DIST.top10Left ? `top10 dump leaves ${t10}%` : null].filter(Boolean) as string[];
    let damage: H | null = null;
    if (conc.length) {
      const mcapNow = Number(d.mcap_usd) || 0;
      if (mcapNow < DIST.smallMcap) veto.push(...conc.map((c) => `distribution: ${c}`));
      else if (veto.length) {
        // 28 Oct (Pedro: "grade only the coins that survive the quick checks ofc"): 32 of 41 coins were vetoed and the
        // top-10 grading (~1.5-2 min of RPC history a coin) ran on all of them; a vetoed coin isn't suggested, so it skips it
        damage = { concentration: conc, karma_top10: null, skipped: `vetoed early: ${veto[0]}, holders not graded` };
        console.log(`  damage ${String(d.symbol).padEnd(12)} ${conc.join(", ")} · not graded (vetoed early: ${veto[0]})`);
      } else {
        const g = await gradeTop10(d.mint, mcapNow, Number(d.exit_impact?.pool_quote_usd) || 0).catch(() => null);
        damage = { concentration: conc, karma_top10: g };
        if (g && g.bad_dump_leaves_pct != null && g.bad_dump_leaves_pct < DIST.badLeft) veto.push(`distribution: bad hands hold ${g.bad_pct}%, their dump leaves ${g.bad_dump_leaves_pct}%`);
        console.log(`  damage ${String(d.symbol).padEnd(12)} ${conc.join(", ")} · Karma top 10: good ${g?.good_pct ?? "?"}% bad ${g?.bad_pct ?? "?"}% unknown ${g?.unknown_pct ?? "?"}%${g?.tried_now ? ` (graded now ${g.graded_now} of ${g.tried_now} tried)` : ""}`);
      }
    }
    const facts = {
      symbol: d.symbol, mint: d.mint, age_hours: d.age_hours, mcap_usd: Math.round(d.mcap_usd ?? 0), liquidity_usd: Math.round(d.liquidity_usd ?? 0), holders: d.holders, price_change: d.price_change,
      drop_1h: { jev: pDrop, model: r2(model) },
      karma_scan: k?.scan ?? null,
      karma_holders_vs_memory: k?.holders_vs_memory ?? null, karma_crews_holding: k?.crews_holding ?? null, karma_insiders: k?.insiders ?? null, karma_dev_record: k?.dev_record ?? null, karma_life: k?.life ?? null,
      accumulation: { top20_net_sol: r2(top20Net), top20_trades: top20, day_flow: k?.day?.flow ?? null, identical_buys: k?.day?.identical_buys ?? null, moves: k?.day?.moves ?? null, day_hours_covered: k?.day?.hours_covered ?? null },
      groups_that_can_rug_alone: oneHand, money_all_trades: d.money_all_trades, big_money_500usd: d.big_money_500usd, chart: d.chart,
      karma_chart: chartNow.get(d.mint)?.chart ?? d.karma_chart ?? null, // Karma's chart read now: levels + touch odds, patterns, the week
      karma_aged: chartNow.get(d.mint)?.aged ?? null, // How it aged: 1h → 30d after launch
      price_now: (() => { const p = pairNow.get(d.mint) as H | null; return p ? { volume: p.volume ?? null, price_usd: Number(p.priceUsd), vs_read_pct: d.price_usd ? r2((Number(p.priceUsd) / d.price_usd - 1) * 100) : null, mcap_usd: Math.round(Number(p.marketCap ?? 0)), change_pct: p.priceChange, read_minutes_ago: Math.round((Date.now() / 1000 - (d.read_at ?? 0)) / 60) } : null; })(),
      coverage_problems: cov,
      distribution_damage: damage,
    };
    rows.push({ facts, veto, cov });
  }
  const survivors = rows.filter((x) => !x.veto.length);
  console.log(`vetoed ${rows.length - survivors.length}, ${survivors.length} to Jev`);
  let cost = 0;
  // 3. The thesis on every coin (Pedro, 17 Oct: "it's not a buy/not buy decision, it's a quant analysis"). The vetoes
  // stay as facts on the holders pillar, not as a gate.
  const base_rates = market.dexter_realized;
  const mstate = { gate, sol: market.sol, tide: market.karma_tide, sweep_universe: market.sweep_universe };
  for (const x of rows) {
    const t = await thesisLoop({ ...x.facts, flags: x.veto }, { state: mstate, base_rates });
    cost += t.cost;
    x.thesis = t;
    const hp = t?.pillars?.holders;
    if (DIST.phases.has(hp?.phase)) x.veto.push(`distribution: ${hp.phase}`);
    if (DIST.controls.has(hp?.control)) x.veto.push(`distribution: ${hp.control.replace("_", " ")}`);
  }
  // every read into Karma's wallet_facts (dexread:), the 24h outcome follows from quant -- outcomes: Karma's calibration
  let wrote = 0;
  for (const x of rows) {
    const d = spots.find((r) => r.dossier.mint === x.facts.mint)?.dossier ?? {};
    const k = x.facts.karma_scan, g = x.facts.distribution_damage?.karma_top10 ?? null;
    const kind = x.veto.find((v: string) => v.startsWith("Karma: danger")) ? "danger" : x.veto.find((v: string) => v.startsWith("Karma: coordinated")) ? "coordinated" : x.veto.find((v: string) => v.startsWith("distribution")) ? "distribution" : null;
    wrote += await writeDexread(x.facts.mint, Number(d.read_at) || Math.floor(Date.now() / 1000), {
      features: { age_hours: d.age_hours, mcap_usd: x.facts.mcap_usd, liquidity_usd: x.facts.liquidity_usd, holders: d.holders, price_usd: d.price_usd, price_change: d.price_change,
        volume_1h_usd: d.money_all_trades?.["1h"]?.volume_usd ?? ((d.money_all_trades?.["1h"]?.buy_usd ?? 0) + (d.money_all_trades?.["1h"]?.sell_usd ?? 0)),
        exit_impact: (d.exit_impact?.groups ?? []).filter((g: H) => g.wallets).map((g: H) => ({ group: g.group, supply_pct: g.supply_pct, price_left_pct: g.price_left_pct })),
        karma_verdict: k?.verdict ?? null, drop_1h: x.facts.drop_1h, phase: x.thesis?.pillars?.holders?.phase ?? null, control: x.thesis?.pillars?.holders?.control ?? null,
        p_up25_first: x.thesis?.scenarios?.up_first ?? null, scenarios: x.thesis?.scenarios ?? null, market_gate: gate },
      verdict: { kind, reason: x.veto.length ? x.veto.join("; ") : null },
      top10: g ? { good_pct: g.good_pct, bad_pct: g.bad_pct, unknown_pct: g.unknown_pct } : null,
    }).catch(() => 0);
  }
  if (wrote) console.log(`karma: ${wrote} reads written back (dexread:)`);
  const clean = rows.filter((x) => !x.veto.length);
  console.log(`suggestable (no veto, distribution clean): ${clean.length ? clean.map((x) => x.facts.symbol).join(", ") : "none"}`);

  // 4. The cards, by P(bull)
  const bull = (x: H) => x.thesis?.scenarios?.bull ?? 0;
  const ranked = [...rows].sort((a, b) => bull(b) - bull(a));
  console.log(`\nTHE THESES · market ${gate.toUpperCase()} (tide ${market.karma_tide?.risk ?? "?"}, SOL ${market.sol?.h24_pct ?? "?"}% 24h) · ledger bracket +${TARGET.up * 100}% / -${TARGET.down * 100}% in ${TARGET.hours}h, break-even ${Math.round(BREAK_EVEN * 100)}%, ~${Math.round(NEED * 100)}% after costs`);
  console.log(`  base rates, ${FLOOR}+ reads: reached +25% ${base_rates.all.reached_up25} · fell 20% ${base_rates.all.fell20} · fell 35% ${base_rates.all.fell35}`);
  ranked.forEach((x, i) => console.log(card(x, i + 1)));
  console.log("\ndata coverage (measured):");
  for (const x of rows) if (x.cov.length) console.log(`    ${x.facts.symbol.padEnd(12)} ${x.cov.join(" · ")}`);
  const out = path.join(DIR(), `rank-${path.basename(f)}`);
  writeFileSync(out, JSON.stringify({ from: path.basename(f), at: Math.floor(Date.now() / 1000), market, gate, gate_jev: gateJ?.answers ?? null, rows }, null, 1));
  console.log(`saved ${out} · Jev $${cost.toFixed(4)}`);
}

const DQ = { type: "score", instructions: "How trustworthy and complete is the data behind this coin's read (missing sources, partial reads, contradictions between sources, artifacts)?", criteria: ["Unusable", "Poor", "Adequate", "Good", "Excellent"] };
const WEAK = { type: "choice", instructions: "Which input is the weakest or least trustworthy for this coin right now?", criteria: { karma_scan: "Karma's coin scan", day_trades: "last-day trades / top-20 flows", holders_memory: "holder records vs Karma memory", drop_read: "the drop read", launch_forensics: "launch forensics", market_flow: "money flow / big trades", none: "nothing material is missing" } };

/** Survivors that read stable with upside: not in a falling phase, by P(+25% before -20%), top GROK_N. */
const GROK_N = 3, FALLING = new Set(["bleeding", "distributing", "dead_cat", "exhausted_pump"]);
export function grokPrompt(ranked: H[], market: H, gate: string, sweep: string) {
  const tpl = path.join(process.cwd(), "prompts", "grok-sentiment.template.md");
  let t: string;
  try { t = readFileSync(tpl, "utf8"); } catch { return null; }
  // by the plan's edge (P(TP1 first) x R - (1 - P), in R), the coins with a live plan, not danger (18 Oct: the phase
  // filter left nothing when every coin read "bleeding" or "ranging" in a risk-off tape)
  const edge = (x: H) => { const p = x.thesis?.plan; return p && !p.stand_aside && typeof p.p_tp1_first === "number" ? p.p_tp1_first * p.rr1 - (1 - p.p_tp1_first) : -9; };
  const pick = ranked.filter((x) => x.thesis?.scenarios && !x.veto?.length && edge(x) > -9).sort((a, b) => edge(b) - edge(a)).slice(0, GROK_N);
  if (!pick.length) return null;
  const m = (v: number | null | undefined) => (v == null ? "?" : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : `$${Math.round(v / 1e3)}k`);
  const coins = pick.map((x, i) => {
    const P = x.thesis.pillars, S = x.thesis.scenarios, k = x.facts.karma_scan;
    const caveat = (k?.readout?.[0] ?? "").replace(/\s+/g, " ").slice(0, 160);
    const pl = x.thesis.plan;
    return `${i + 1}. ${x.facts.symbol} — CA ${x.facts.mint} — ~${m(x.facts.price_now?.mcap_usd || x.facts.mcap_usd)}. Dexter: plan ${pl.style} entry ${m(pl.entry_mcap)}, stop ${m(pl.sl_mcap)}, TP1 ${m(pl.tp1_mcap)}; ichimoku ${P.chart.ichi4h?.position ?? "n/a"} (${P.chart.ichimoku ?? "?"}); chart ${P.chart.trend}${P.chart.pattern && P.chart.pattern !== "none" ? `, ${P.chart.pattern}` : ""}, support ${fmtMcap(P.chart.support_mcap)} / resistance ${fmtMcap(P.chart.resistance_mcap)} mcap; holders ${String(P.holders.phase).replace("_", " ")}, control ${String(P.holders.control).replace("_", " ")}; scenarios bull ${S.bull} / base ${S.base} / bear ${S.bear}; Karma ${k?.verdict ?? "-"}${caveat ? ` (${caveat})` : ""}.`;
  }).join("\n");
  const sol = market.sol, tide = market.karma_tide;
  const mk = `Today's market reads ${gate === "bad" ? "risk-off" : gate === "good" ? "risk-on" : "mixed"} (${tide?.note ?? "tide n/a"}; SOL ${sol?.h24_pct ?? "?"}% 24h, ${sol?.d7_pct ?? "?"}% 7d).`;
  const body = t.replaceAll("{{floor}}", FLOOR).replaceAll("{{up}}", String(TARGET.up * 100)).replaceAll("{{down}}", String(TARGET.down * 100)).replace("{{market}}", mk).replace("{{coins}}", coins);
  const out = path.join(process.cwd(), "prompts", `grok-${sweep.replace(/\.json$/, "")}.md`);
  writeFileSync(out, body);
  return out;
}

/** Grok's reply back into Dexter: `npm run quant -- grok-in [sweep] [file]` (default file data/grok/inbox.md, where Pedro
 *  or Claude pastes the reply). Every JSON block is matched to a coin of that sweep's decision by CA or ticker and saved
 *  on its row as `grok`, plus data/quant/grok-<sweep>.json; the mood line rides along. Graded later like any input. */
export async function grokIn(sweep?: string, file?: string) {
  const rf = sweep ? path.join(DIR(), `rank-${sweep.replace(/^rank-/, "")}`) : path.join(DIR(), readdirSync(DIR()).filter((x) => /^rank-\d{4}-\d\d-\d\dT\d{4}\.json$/.test(x)).sort().pop()!);
  const src = file ?? path.join(process.cwd(), "data", "grok", "inbox.md");
  const text = readFileSync(src, "utf8");
  const blocks: H[] = [];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) { try { const v = JSON.parse(m[1]); blocks.push(...(Array.isArray(v) ? v : v.coins ?? [v])); } catch {} }
  // no fenced blocks: the widest [...] or {...} span in the reply (Grok often answers with a bare array between prose)
  if (!blocks.length) for (const [a, b] of [["[", "]"], ["{", "}"]]) {
    // from the first opener, try each closer from the end inward (markdown links after the JSON also hold brackets)
    const i = text.indexOf(a);
    let got = false;
    for (let j = text.lastIndexOf(b); i >= 0 && j > i && !got; j = text.lastIndexOf(b, j - 1)) {
      try { const v = JSON.parse(text.slice(i, j + 1)); blocks.push(...(Array.isArray(v) ? v : v.coins ?? [v])); got = true; } catch {}
    }
    if (got) break;
  }
  const R = JSON.parse(readFileSync(rf, "utf8")) as H;
  // a whole-JSON reply carries its mood as a field, often {line, links} (19 Oct: the regex read the mood as "{")
  const whole = (() => { try { return JSON.parse(text) as H; } catch { return null; } })();
  const wm = whole?.mood, moodField = typeof wm === "string" ? wm : wm?.line ?? null;
  const mood = moodField ?? text.match(/mood[^\n:]*[:\-]\s*(.+)/i)?.[1]?.trim() ?? blocks.find((b) => b.mood)?.mood ?? null;
  let hit = 0;
  for (const b of blocks) {
    const id = JSON.stringify(b);
    const row = R.rows.find((r: H) => id.includes(r.facts.mint)) ?? R.rows.find((r: H) => new RegExp(`"\\$?${r.facts.symbol.replace(/[^\w]/g, "")}"`, "i").test(id));
    if (!row) continue;
    row.grok = { at: Math.floor(Date.now() / 1000), ...b };
    hit++;
    const v = typeof b.verdict === "object" ? `${b.verdict.answer}: ${b.verdict.why}` : b.verdict, mt = typeof b.mention_trend === "object" ? b.mention_trend.label : b.mention_trend;
    console.log(`  ${row.facts.symbol.padEnd(10)} ${row.facts.mint} · sentiment ${b.sentiment_score ?? "?"} (conf ${b.confidence ?? "?"}) · mentions ${mt ?? "?"} · bots ${b.bots?.estimate ?? "?"} · ${String(v ?? "?").slice(0, 120)}`);
  }
  R.grok_mood = mood;
  // pass 2: pillars 4-5 again for every coin Grok read, on its X evidence (pillars 1-3 kept from the sweep)
  const mstate = { gate: R.gate, sol: R.market?.sol, tide: R.market?.karma_tide, sweep_universe: R.market?.sweep_universe };
  for (const row of R.rows.filter((r: H) => r.grok)) {
    if (!row.thesis) continue;
    row.thesis_pass1 = row.thesis;
    row.thesis = await thesisLoop({ ...row.facts, flags: row.veto, grok: row.grok, grok_mood: mood }, { state: mstate, base_rates: R.market?.dexter_realized }, row.thesis);
    console.log(card(row, R.rows.indexOf(row) + 1));
    const a = row.thesis_pass1.scenarios ?? {}, b = row.thesis.scenarios ?? {};
    console.log(`    pass 1 → 2 bull ${Math.round((a.bull ?? 0) * 100)}% → ${Math.round((b.bull ?? 0) * 100)}% · bear ${Math.round((a.bear ?? 0) * 100)}% → ${Math.round((b.bear ?? 0) * 100)}%`);
  }
  writeFileSync(rf, JSON.stringify(R, null, 1));
  writeFileSync(path.join(DIR(), `grok-${path.basename(rf).replace(/^rank-/, "")}`), JSON.stringify({ at: Date.now(), mood, blocks }, null, 1));
  console.log(`grok-in: ${blocks.length} blocks, ${hit} matched to coins in ${path.basename(rf)}${mood ? ` · mood: ${mood.slice(0, 160)}` : ""}`);
}

/** One coin's thesis, pillar by pillar, then the scenario split. */
export function card(x: H, n: number) {
  const T: Thesis | undefined = x.thesis, P = T?.pillars ?? {}, S = T?.scenarios ?? {};
  const pc = (v: unknown) => (typeof v === "number" ? `${Math.round(v * 100)}%` : "?");
  const sc = (v: unknown, L: string[]) => (typeof v === "number" ? L[Math.round(v)] : "?");
  const N = P.narrative;
  const lines = [
    `\n${String(n).padStart(2)}. ${x.facts.symbol}  ${x.facts.chain && x.facts.chain !== "solana" ? `[${x.facts.chain}] ` : ""}${x.facts.mint}  ~$${((x.facts.price_now?.mcap_usd || x.facts.mcap_usd || 0) / 1e6).toFixed(1)}M${x.facts.price_now ? ` (${typeof x.facts.price_now.vs_read_pct === "number" ? `${x.facts.price_now.vs_read_pct >= 0 ? "+" : ""}${x.facts.price_now.vs_read_pct}% since read` : "price now"})` : ""}`,
    `    market    BTC ${P.market?.btc ?? "?"} · ${P.market?.supports_ta ?? "?"} a chart read · tide ${P.market?.tide ?? "?"}`,
    `    chart     ${P.chart?.from_chart === false ? `${P.chart?.trend ?? "?"} (NO CHART READ: trend from price change only)` : P.chart?.trend ?? "?"} · pattern ${P.chart?.pattern ?? "?"} → resolves ${pc(P.chart?.pattern_resolves)} in 7d · support ${fmtMcap(P.chart?.support_mcap)} mcap (holds ${pc(P.chart?.holds_support)}) · resistance ${fmtMcap(P.chart?.resistance_mcap)} mcap${x.facts.karma_aged?.length ? "" : " · aged: n/a"}${P.chart?.week ? ` · week ±25%: up ${pc(P.chart.week.up25)} / down ${pc(P.chart.week.down25)} (physics, upper bound)` : ""}`,
    ...(P.chart?.health?.manufactured ? [`    !!        MANUFACTURED CHART: ${P.chart.health.move}x on ${P.chart.health.flags.join(", ")}`] : []),
    ...(P.chart?.ichi4h?.position ? [`    ichimoku  ${P.chart.ichi4h.tf ?? "4h"} ${P.chart.ichi4h.position} · score ${P.chart.ichi4h.score >= 0 ? "+" : ""}${P.chart.ichi4h.score}/5 · ${P.chart.ichi4h.tk_cross ? `${P.chart.ichi4h.tk_cross.dir} TK cross ${P.chart.ichi4h.tk_cross.bars_ago} bars ago` : "no recent TK cross"} · chikou ${P.chart.ichi4h.chikou ?? "?"} · cloud ahead ${P.chart.ichi4h.cloud_ahead ?? "?"} · kijun ${fmtMcap(P.chart.ichi4h.kijun_mcap)} · cloud ${fmtMcap(P.chart.ichi4h.cloud_bottom_mcap)}–${fmtMcap(P.chart.ichi4h.cloud_top_mcap)} → Jev: ${P.chart.ichimoku ?? "?"}${P.chart.ichi4h.note ? ` (${P.chart.ichi4h.note})` : ""}`] : P.chart?.ichi4h?.unusable ? [`    ichimoku  n/a: ${P.chart.ichi4h.unusable}`] : []),
    ...(T?.plan?.stand_aside ? [`    plan      STAND ASIDE: ${T.plan.stand_aside}`] : T?.plan ? [
      `    plan      ${T.plan.style} (${T.plan.tf ?? "4h"}) · entry ${fmtMcap(T.plan.entry_mcap)} (${T.plan.entry_vs_now_pct >= 0 ? "+" : ""}${T.plan.entry_vs_now_pct}% from now) · SL ${fmtMcap(T.plan.sl_mcap)} (${T.plan.sl_pct}%) · TP1 ${fmtMcap(T.plan.tp1_mcap)} (+${T.plan.tp1_pct}%, ${T.plan.rr1}R) · TP2 ${fmtMcap(T.plan.tp2_mcap)} (+${T.plan.tp2_pct}%, ${T.plan.rr2}R)${T.plan.hurdle_mcap ? ` · first hurdle ${fmtMcap(T.plan.hurdle_mcap)}` : ""}${T.plan.thin ? " · THIN" : ""} · P(fill 72h) ${pc(T.plan.p_fill)} · P(TP1 before SL, 7d) ${pc(T.plan.p_tp1_first)}`,
      ...(T.plan.alt ? [`    or        ${T.plan.alt.style} · entry ${fmtMcap(T.plan.alt.entry_mcap)} (${T.plan.alt.entry_vs_now_pct >= 0 ? "+" : ""}${T.plan.alt.entry_vs_now_pct}%) · SL ${fmtMcap(T.plan.alt.sl_mcap)} (${T.plan.alt.sl_pct}%) · TP1 ${fmtMcap(T.plan.alt.tp1_mcap)} (+${T.plan.alt.tp1_pct}%, ${T.plan.alt.rr1}R) · TP2 ${fmtMcap(T.plan.alt.tp2_mcap)} (+${T.plan.alt.tp2_pct}%, ${T.plan.alt.rr2}R)${T.plan.alt.hurdle_mcap ? ` · first hurdle ${fmtMcap(T.plan.alt.hurdle_mcap)}` : ""}${T.plan.alt.thin ? " · THIN" : ""}`] : []),
    ] : []),
    ...(x.facts.distribution_damage?.skipped ? [`    damage    ${x.facts.distribution_damage.concentration.join(" · ")} · ${x.facts.distribution_damage.skipped}`] : []),
    ...(x.facts.distribution_damage && !x.facts.distribution_damage.skipped ? [`    damage    ${x.facts.distribution_damage.concentration.join(" · ")} · Karma on the top 10: good ${x.facts.distribution_damage.karma_top10?.good_pct ?? "?"}% · bad ${x.facts.distribution_damage.karma_top10?.bad_pct ?? "?"}% · unknown ${x.facts.distribution_damage.karma_top10?.unknown_pct ?? "?"}% → check who's pushing it`] : []),
    `    holders   Karma ${P.holders?.karma ?? "-"}${x.veto?.length ? ` [${x.veto.join("; ")}]` : ""} · ${P.holders?.phase ?? "?"} · ${P.holders?.control ?? "?"} · accumulation ${sc(P.holders?.accumulation, ["Fake", "Weak", "Mixed", "Real", "Strong"])}`,
    `    narrative ${typeof N === "string" ? N : `meta ${sc(N?.meta, ["Dead", "Stale", "Neutral", "Live", "Hot"])} · tech ${sc(N?.tech, ["Broken", "None", "Claimed", "Working", "Proven"])} · sentiment ${sc(N?.sentiment, ["Hostile", "Negative", "Thin", "Positive", "Strong"])} · Grok ${N?.grok_verdict ?? "?"}`}`,
    `    thesis    72h ±20%: bull ${pc(S.bull)} · base ${pc(S.base)} · bear ${pc(S.bear)} (prior ${S.prior ? `${Math.round(S.prior.bull * 100)}/${Math.round(S.prior.base * 100)}/${Math.round(S.prior.bear * 100)}` : "30/20/50"}) → ${S.call ?? "?"} · strength ${strengthLabel(S.strength)} · weakest ${S.weakest ?? "?"} · data ${sc(S.data_quality, ["Unusable", "Poor", "Adequate", "Good", "Excellent"])} · +25% before -20% (24h) ${pc(S.up_first)}${P.upside25_model != null ? ` (model ${pc(P.upside25_model)})` : ""}`,
  ];
  return lines.join("\n");
}
