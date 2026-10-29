import { readFileSync } from "node:fs";
import path from "node:path";
import { chartHealth, ichimoku } from "../quant/ichimoku";
import { gmgnBars } from "./gmgn";

/**
 * Karma's coin-page lenses for coins past their first hour (vendored Karma @ src/karma, 16 Oct sync):
 *   life        where the coin is in its life (running, at highs, steady, cooling, bleeding, quiet, dead)
 *   holders     every top holder against Karma's wallet memory (graded callers, devs, bundlers, side wallets)
 *   crews       wallets seen together on 5+ other coins (seed/co_crews.json), now holding this one
 *   dev         the dev's record as a dev: dumps on buyers, bundled launches, graduation, a grade
 *   day         the last day rebuilt from the coin's own trades: big moves and who drove them, identical-amount
 *               buys (one hand, many wallets) and what they still hold, and what each top holder bought/sold
 *   scan        Karma's full coin scan (engine/coin.ts, the coin page itself): connected wallets funded by one purse,
 *               how the top holders trade (closed loops, reward farms), market structure (bump bots, volume vs
 *               liquidity, a manufactured book), fresh wallets, and its verdict + 3-line readout. 16 Oct, Pedro on
 *               OWLDACITY: "are you using Karma tools at all?" (the lenses above called it clean; the scan says
 *               engineered exit liquidity). This leads; the other lenses add to it.
 * The scan (~1-2 min cold) and the day dissection (~50s) start first and are awaited last.
 * Karma's memory lives in its Supabase; its keys are borrowed from Karma's .env.local when Dexter has none.
 */
const KARMA_DIR = process.env.KARMA_DIR ?? path.join(process.env.HOME ?? "", "Desktop", "03_Code", "Karma");
let envDone = false;
export function karmaEnv() {
  if (envDone) return;
  envDone = true;
  // COINGECKO_API_KEY left out again (Pedro, 28 Oct, after one keyed sweep cost ~1,600 overage credits: "turn off paid
  // coingecko, too many credits"). It was borrowed for that one run; before it, left out since 26 Oct (karma-c3)
  try {
    for (const line of readFileSync(path.join(KARMA_DIR, ".env.local"), "utf8").split("\n")) {
      const m = line.match(/^(SUPABASE_URL|SUPABASE_SECRET_KEY|HELIUS_API_KEY|SOLANA_RPC_EXTRA_URLS|PUBLICNODE_SOLANA_URL)=(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
}

/** A lens that runs long gives null, never takes the others down with it (17 Oct: BONK's scan finished in 67s alone,
 *  but sat in one 240s budget with the day dissection and holder lenses, and was lost with them under load). */
const within = <T>(p: Promise<T>, ms: number): Promise<T | null> => Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ms))]);
const r2 = (x: number | null | undefined) => (x == null ? null : Math.round(x * 100) / 100);
const short = (w: string) => `${w.slice(0, 4)}…${w.slice(-4)}`;
type Top = { address: string; amount_percentage?: number | string };

export function karmaNow(mint: string, top: Top[], dev: string | null, opts: { freshScan?: boolean } = {}) {
  karmaEnv();
  const lib = (async () => ({
    reg: await import("../../karma/registry"),
    life: await import("../../karma/coin-life"),
    dis: await import("../../karma/sources/dissect"),
    hn: await import("../../karma/holders-now"),
    crews: await import("../../karma/co-crews"),
    dev: await import("../../karma/dev-karma"),
    coin: await import("../../karma/engine/coin"),
    verdict: await import("../../karma/engine/verdict"),
    cfg: await import("../../karma/scoring.config"),
    db: await import("../../karma/db"),
    now: await import("../../karma/coin-now"),
  }))();
  const day = lib.then((L) => L.dis.dissect(mint, L.reg.serverCache)).catch(() => null);
  // a scan Karma stored in the last 30 min is reused, like the coin page does; a fresh one is stored back
  const scanP = lib.then(async (L) => {
    const stored = await L.db.getStoredScan<import("../../karma/engine/coin").CoinScan>(mint);
    if (!opts.freshScan && stored && stored.ageSeconds < 1800 && !stored.scan.partial) return { L, scan: stored.scan };
    const scan = await L.coin.scanCoin(L.reg.serverRpc, mint, L.cfg.SCORING, Math.floor(Date.now() / 1000), L.reg.serverCache, L.reg.walletRegistry(), L.reg.excludedFunders());
    await L.db.putStoredScan(mint, scan, scan.eligible).catch(() => {});
    return { L, scan };
  }).catch(() => null);
  return async () => {
    const L = await lib;
    const pct = (h: Top) => +(h.amount_percentage ?? 0) * 100;
    const wallets = top.map((h) => h.address);
    const [life, hn, dr] = await Promise.all([
      within(L.life.coinLife(mint, L.reg.serverCache), 60_000),
      top.length ? within(L.hn.holdersNow(mint, top.slice(0, 30).map((h) => ({ wallet: h.address, pct_supply: pct(h), kind: "wallet", handle: null, verified: false, source_url: null, grade: null })) as never, Math.floor(Date.now() / 1000)), 60_000) : null,
      dev ? within(L.dev.devReport(L.reg.serverRpc, dev, L.reg.serverCache), 90_000) : null,
    ]);
    const sc = await within(scanP, 300_000), scan = sc?.scan;
    const d = await within(day, 150_000);
    const hold = new Map(top.map((h) => [h.address, pct(h)]));
    // Karma's insider groups by what they hold now: crews across coins, wallets the deployer funded, first-hour
    // buyers, sibling-coin wallets, the dev (coin-now.ts; its holder and day reads hit the caches warmed above)
    const now = scan?.eligible ? await within(sc!.L.now.coinNow(mint, scan, sc!.L.reg.serverCache), 90_000) : null;
    return {
      scan: scan ? {
        eligible: scan.eligible, partial: !!scan.partial, refusal: scan.refusal_reasons?.length ? scan.refusal_reasons : undefined,
        verdict: scan.eligible && scan.summary ? sc!.L.verdict.coinVerdict(scan) : null,
        readout: scan.summary?.readout ?? null,
        signals: scan.summary?.signals ?? null,
        connected_wallets: (scan.holder_clusters ?? []).slice(0, 4).map((c) => { const x = c as unknown as Record<string, unknown>; return { purse: x.funder, wallets: x.member_count, pct_supply: r2(x.pct_total as number), purse_sol: r2(x.funder_balance_sol as number) }; }),
        market_severity: (scan.market_structure as { severity?: string } | null | undefined)?.severity ?? null,
        // the scan's own market cap: far from DexScreener's means its market flags rest on a bad pool (STONK, 16 Oct)
        mcap_usd: (scan.market_structure as { lp?: { mcap_usd?: number | null } } | null | undefined)?.lp?.mcap_usd ?? null,
        pct_fresh: r2(scan.summary?.pct_fresh), pct_bundled: r2(scan.summary?.pct_bundled), pct_bad_kol: r2(scan.summary?.pct_bad_kol),
      } : null,
      insiders: now?.insiders ?? null,
      life: life ? { stage: life.stage, vs_ath: r2(life.vs_ath), line: life.line } : null,
      holders_vs_memory: hn ? {
        top30_bad_pct: r2(hn.bad_pct), top30_good_pct: r2(hn.good_pct), top30_unknown_pct: r2(hn.unknown_pct),
        flagged: hn.rows.filter((r) => r.tags.length).slice(0, 8).map((r) => ({ wallet: short(r.wallet), pct: r2(r.pct), verdict: r.verdict, tags: r.tags })),
        // Top-20 holders Karma grades S or A as a caller or trader (holders-now tags them "caller A" / "trader S"): the young
        // hunter lets a coordinated coin through when these are who coordinated it (Pedro, 29 Oct).
        sa_holders: hn.rows.filter((r) => r.tags.some((t) => /^(caller|trader) [SA]$/.test(t))).map((r) => ({ wallet: short(r.wallet), pct: r2(r.pct), tags: r.tags })),
        bad_holders: hn.rows.filter((r) => r.verdict === "bad").length,
        since_last_snapshot: hn.since ? { entered: hn.since.entered.length, left: hn.since.left.length, up: hn.since.up.length, down: hn.since.down.length } : null,
      } : null,
      crews_holding: L.crews.crewsAmong(wallets).map(({ crew, here }) => ({ crew: crew.id, tier: crew.tier, together_on_coins: crew.together, wallets_here: here.length, pct_held: r2(here.reduce((a, w) => a + (hold.get(w) ?? 0), 0)) })),
      // a creator with hundreds of launches is a launchpad deployer, not this coin's dev: its grade says nothing here
      dev_record: dr && dr.launches > 200 ? { launches: dr.launches, note: "launchpad deployer, not a dev: no grade" } : dr ? { launches: dr.launches, graduated: dr.graduated, dumps: dr.dumps, bundles: dr.bundles, checked: dr.checked, grade: dr.trust?.grade ?? null, title: dr.trust?.title ?? null, confidence: dr.trust?.confidence ?? null, verdict: dr.trust?.verdict ?? null } : null,
      day: d ? {
        hours_covered: r2((d.to - d.from) / 3600), complete: d.complete, trades_read: d.trades_read,
        flow: d.flow,
        moves: d.moves.slice(0, 4).map((m) => ({ ...m, actors: m.actors.slice(0, 4).map((a) => ({ wallet: short(a.wallet), sol: r2(a.sol), pct_supply: r2(a.pct_supply), top_holder: hold.has(a.wallet) })) })),
        identical_buys: d.clusters.slice(0, 4).map((c) => ({ sol_each: r2(c.sol), wallets: c.wallets.length, minutes: Math.round((c.last - c.first) / 60), pct_supply_bought: r2(c.pct_supply), pct_still_held: r2(c.still_pct) })),
        // the top 20 holders' own trades in the window: who is unloading
        top20_trades: top.slice(0, 20).flatMap((h) => {
          const w = d.wallets[h.address];
          return w ? [{ wallet: short(h.address), pct: r2(pct(h)), buy_sol: r2(w.buy_sol), sell_sol: r2(w.sell_sol), net_pct_supply: d.supply ? r2((w.net_tokens / d.supply) * 100) : null }] : [];
        }),
      } : null,
    };
  };
}

/** Karma's market tide (sources/market.ts, the coin page's top strip): BTC / SOL / ETH trend, 24h and 7d change, funding,
 *  open interest and a squeeze proxy, rolled into risk-on / risk-off / mixed. Cached 10 min, one Binance read a sweep. */
export async function karmaMarket() {
  karmaEnv();
  const [{ fetchMarketRegime }, { serverCache }] = await Promise.all([import("../../karma/sources/market"), import("../../karma/registry")]);
  const m = await fetchMarketRegime(serverCache, Math.floor(Date.now() / 1000));
  return m ? { risk: m.risk, note: m.note, assets: m.assets.map((a) => ({ ...a, chg_24h: r2(a.chg_24h), chg_7d: r2(a.chg_7d), oi_change_24h: r2(a.oi_change_24h) })) } : null;
}

/** Karma's chart read (quant/chart-read-assemble.ts, the coin page's chart panel): patterns on 1h..1d bars with the weekly
 *  trend's agreement, support / resistance levels with physics + Jev odds of a touch in 24h / 7d, the week's ±25% odds,
 *  1h / 4h ideas that survived the daily and weekly tests, Jev's graded record on these claims, and its headline.
 *  Candles stripped (display only). Gecko candles: ~10-30 s a coin under the throttle. */
export function karmaChart(mint: string, symbol: string | null, network = "solana", tries = 3) {
  karmaEnv();
  return (async () => {
    const [{ assembleChartRead }, { serverCache }] = await Promise.all([import("../../karma/quant/chart-read-assemble"), import("../../karma/registry")]);
    // GeckoTerminal's candles come back empty under throttling: wait and ask again (30s, 60s) before calling it missing
    let c = null as Awaited<ReturnType<typeof assembleChartRead>>;
    for (let i = 0; i < tries && !c; i++) {
      if (i) await new Promise((r) => setTimeout(r, 30_000 * i));
      c = await within(assembleChartRead({ mint, network, symbol, cache: serverCache }), 120_000);
    }
    if (!c) return null;
    // Ichimoku, crypto settings (quant/ichimoku.ts), on the same pool's 4h and 1h candles (cached by the read above)
    // the candle fetch can come back short under load (VRAX, 18 Oct: 0 4h bars in the run, 113 alone): one retry
    const fetchC = () => within(import("../../karma/quant/chart-read-engine").then((E) => E.fetchChartCandles(network, mint, serverCache)), 90_000);
    let cs = await fetchC();
    if ((cs?.candles4h?.length ?? 0) < 60 && (cs?.candles1h?.length ?? 0) < 60) { await new Promise((r) => setTimeout(r, 20_000)); cs = (await fetchC()) ?? cs; }
    // GMGN's candles reach back to the launch where Gecko's start at the pool: the longer history wins per timeframe (20 Oct)
    const g = network === "solana" ? await Promise.all([gmgnBars(mint, "4h").catch(() => []), gmgnBars(mint, "1h").catch(() => [])]) : [[], []];
    // and 15m for a coin too young for both (Pedro, 20 Oct: "can't we do ichimoku on younger coins on 15 min?"): base line
    // after 15h, full cloud after ~37h; GMGN only. Weighted by its own backtest (quant -- ichi-backtest 15m), like 1h and 4h
    const young = (b: unknown[] | null | undefined, n: number) => (b?.length ?? 0) < n;
    const g15 = network === "solana" && young(cs?.candles4h, 60) && young(cs?.candles1h, 60) && young(g[0], 60) && young(g[1], 60) ? await gmgnBars(mint, "15m").catch(() => []) : [];
    const longer = <T,>(a: T[] | null | undefined, b: T[]) => (b.length > (a?.length ?? 0) ? b : a ?? null);
    const b4 = longer(cs?.candles4h as never[], g[0] as never[]), b1 = longer(cs?.candles1h as never[], g[1] as never[]);
    const ichi = { h4: { ...ichimoku(b4, "4h"), source: b4 === g[0] ? "gmgn" : "gecko" }, h1: { ...ichimoku(b1, "1h"), source: b1 === g[1] ? "gmgn" : "gecko" }, m15: g15.length ? { ...ichimoku(g15, "15m"), source: "gmgn" } : null };
    // is the trend a market or a staircase (ichimoku.ts chartHealth; mcap from the pool's price × the read's supply later)
    const h1 = b1 as { t: number; o: number; h: number; l: number; c: number; v?: number }[] | null;
    const near = (side: string) => c.levels.filter((l) => l.side === side).slice(0, 3).map((l) => ({ price: l.price, dist: r2(l.dist), p_touch_24h: r2(l.p_touch_24h), p_touch_7d: r2(l.p_touch_7d), from: l.sources }));
    return {
      headline: c.headline, timeframe: c.timeframe, young: !!c.young, week: c.week ?? null,
      patterns: c.patterns.slice(0, 4).map((p) => ({ label: p.label, bias: p.bias, tf: p.tf, weekly: p.weekly, confirmed: p.confirmed, p_resolves: r2(p.p_resolves) })),
      resistance: near("resistance"), support: near("support"),
      hypotheses: (c.hypotheses ?? []).slice(0, 3).map((h) => ({ tf: h.tf, kind: h.kind, bias: h.bias, target: h.target, stop: h.stop, window_h: h.window_h, p: r2(h.p), p_chance: r2(h.p_chance), tests: h.tests })),
      jev_record: c.record ?? null,
      price: c.price ?? null,
      ichimoku: ichi,
      candles1h_tail: (h1 ?? []).slice(-120).map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c, v: (x as { v?: number }).v ?? 0 })),
    };
  })().catch(() => null);
}

/** Karma's "How it aged" (coin-timeline.ts, 17 Oct): market cap, move, high and volume at rungs from 1h to 30d after
 *  launch, with the snapshotted holder book (count, top 10, bad/clean) where Karma kept one. pump.fun coins only. */
export async function karmaAged(mint: string) {
  karmaEnv();
  const [{ coinTimeline }, { serverCache }] = await Promise.all([import("../../karma/coin-timeline"), import("../../karma/registry")]);
  const t = await coinTimeline(mint, serverCache).catch(() => null);
  return t ? t.rows.filter((r) => r.mcap != null).map((r) => ({ at: r.label, mcap: r.mcap ? Math.round(r.mcap) : null, change: r2(r.change), high: r.high ? Math.round(r.high) : null, volume_usd: r.volume_usd ? Math.round(r.volume_usd) : null, holders: r.book?.holders ?? null, top10: r2(r.book?.top10), bad: r2(r.book?.bad) })) : null;
}
