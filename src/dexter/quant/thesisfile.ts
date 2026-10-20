import { readFileSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { holders } from "../feeds/gmgn";
import { karmaAged, karmaChart, karmaMarket, karmaNow } from "../feeds/karmaNow";
import { thesisLoop } from "./decide";
import { card, regime, sol } from "./rank";
import { dexPair, dropP } from "./read";
import { FLOOR, avoided, belowFloor } from "./floor";

/**
 * Theses for a coin list that arrives with its X read already done (Pedro, 17 Oct: "can you analyze these coins?",
 * organic-sweep-filtered-2026-10-17.json from his Grok workspace: 38 coins, an organic score after a 209-account farm
 * blocklist). Pillar 4 (narrative) is that file's entry; Dexter builds pillars 1-3 itself (the market, Karma's chart
 * read + How it aged, Karma's full holder scan) and the thesis on top.
 *
 *   npm run quant -- thesis <organic.json> [farm-networks.json]
 * Saves data/quant/thesis-<name>.json as it goes (cards print as each coin finishes); the farm blocklist is kept in
 * data/grok/ for the next Grok prompt.
 */
type H = Record<string, any>;
const timeout = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);

export async function thesisFile(file: string, farm?: string) {
  const O = JSON.parse(readFileSync(file, "utf8")) as H;
  if (farm) { mkdirSync(path.join(process.cwd(), "data", "grok"), { recursive: true }); copyFileSync(farm, path.join(process.cwd(), "data", "grok", "farm-networks.json")); }
  const all: H[] = (O.coins ?? []).slice().sort((a: H, b: H) => (b.organic_score ?? 0) - (a.organic_score ?? 0));
  // under the ACT floor at the file's own market cap: listed, not read (a thesis on a coin Pedro won't trade is waste)
  for (const c of all.filter((c) => avoided(c.ca))) console.log(`avoided ${c.coin} ${c.ca}: ${avoided(c.ca)}`);
  // a watchlist Pedro hands over (O.watchlist) is analysed in full, under-floor coins flagged on the card, not skipped
  // and a coin an S/A caller called (callsweep marks it floor_exempt) is read under the floor too
  const coins = all.filter((c) => (O.watchlist || c.floor_exempt || !belowFloor(Number(c.mcap_usd ?? 0))) && !avoided(c.ca));
  const under = all.filter((c) => !c.floor_exempt && belowFloor(Number(c.mcap_usd ?? 0)));
  if (under.length && !O.watchlist) console.log(`skipped ${under.length} under the ${FLOOR} floor: ${under.map((c) => `${c.coin} ${c.ca} $${(Number(c.mcap_usd ?? 0) / 1e6).toFixed(1)}M`).join(" · ")}`);
  const tide = await karmaMarket().catch(() => null), s = await sol();
  const base_rates = regime();
  // the chain's own tape when the file brings one (Robinhood, 17 Oct: daily txs -42% since mid-Sept, the 39-coin basket's
  // median -7% in 24h, 27 of 39 down) and the file's caveats on its own X read
  const state = { sol: s, tide, x_mood: O.market_mood ?? null, chain_meta: O.meta_claim_check ?? null, x_read_caveats: O.caveats ?? null };
  console.log(`thesis: ${coins.length} coins from ${path.basename(file)} · tide ${tide?.risk ?? "?"} · SOL ${s?.h24_pct ?? "?"}% 24h, ${s?.d7_pct ?? "?"}% 7d`);
  const out = path.join(process.cwd(), "data", "quant", `thesis-${path.basename(file)}`);
  const rows: H[] = [];
  const ctx = { O, state, base_rates };
  const save = () => writeFileSync(out, JSON.stringify({ from: path.basename(file), source: file, at: Math.floor(Date.now() / 1000), market: state, base_rates, rows }, null, 1));
  const queue = [...coins];
  const worker = async () => {
    for (let c; (c = queue.shift()); ) {
      const row = await readCoin(c, ctx);
      rows.push(row);
      console.log(card(row, rows.length) + (row.cov.length ? `\n    gaps      ${row.cov.join(" · ")}` : ""));
      save();
    }
  };
  await Promise.all([worker(), worker()]);
  save();
  await gapPass(rows, ctx, save);
  console.log(`\nsaved ${out}`);
}

/** One coin, all pillars: the market pair, Karma's scan and lenses, the chart read now, How it aged, then the thesis. */
async function readCoin(c: H, ctx: { O: H; state: H; base_rates: H }): Promise<H> {
  const { O, state, base_rates } = ctx;
  const mint = c.ca as string;
  // the chain: Solana unless the file says otherwise ("robinhood (4663)"); DexScreener and GeckoTerminal share the slug
  const chain = mint.startsWith("0x") ? String(c.chain ?? O.chain ?? "").split(/[\s(]/)[0].toLowerCase() || "robinhood" : "solana";
  const net = chain === "bsc" ? "bsc" : chain; // DexScreener and GeckoTerminal share these slugs
  const pair = await dexPair(mint, chain).catch(() => null) as H | null;
  const mcap = Number(pair?.marketCap ?? c.mcap_usd ?? 0);
  // GMGN's holder list is Solana-only; Karma's EVM scan reads the holder book from Blockscout itself
  const top = chain === "solana" ? (((await timeout(holders(mint), 30_000).catch(() => null)) ?? []) as H[]) : [];
  const [k, chart, aged] = await Promise.all([
    timeout(karmaNow(mint, top as never, null, { freshScan: false })(), 420_000).catch(() => null),
    timeout(karmaChart(mint, c.coin ?? null, chain), 480_000),
    timeout(karmaAged(mint), 60_000).catch(() => null),
  ]) as [H | null, H | null, H[] | null];
  const veto: string[] = [];
  if (belowFloor(mcap)) veto.push(`under the ${FLOOR} floor ($${(mcap / 1e6).toFixed(1)}M)`);
  if (k?.scan?.verdict === "danger" || k?.scan?.verdict === "coordinated") veto.push(`Karma: ${k.scan.verdict}`);
  if (k?.scan?.connected_wallets?.some((w: H) => (w.pct_supply ?? 0) >= 5)) veto.push("purse-funded cluster >= 5%");
  const top20 = (k?.day?.top20_trades ?? []) as H[];
  const ageH = pair?.pairCreatedAt ? (Date.now() - Number(pair.pairCreatedAt)) / 3600_000 : 0;
  const facts: H = {
    symbol: String(c.coin ?? "").replace(/^\$/, ""), mint, chain, mcap_usd: Math.round(mcap), liquidity_usd: Math.round(Number(pair?.liquidity?.usd ?? 0)), age_hours: Math.round(ageH),
    price_usd: Number(pair?.priceUsd ?? 0), price_change: pair?.priceChange ?? null, volume_usd: pair?.volume ?? null, txns: pair?.txns ?? null,
    price_now: pair ? { price_usd: Number(pair.priceUsd), mcap_usd: Math.round(mcap), vs_read_pct: null, change_pct: pair.priceChange } : null,
    drop_1h: { model: dropP(ageH, Number(pair?.txns?.h1?.buys ?? 0), Number(pair?.priceChange?.h6 ?? 0)) },
    karma_scan: k?.scan ?? null, karma_holders_vs_memory: k?.holders_vs_memory ?? null, karma_crews_holding: k?.crews_holding ?? null, karma_insiders: k?.insiders ?? null, karma_dev_record: k?.dev_record ?? null, karma_life: k?.life ?? null,
    accumulation: { top20_net_sol: top20.length ? Math.round(top20.reduce((a, t) => a + (t.buy_sol ?? 0) - (t.sell_sol ?? 0), 0) * 100) / 100 : null, top20_trades: top20, day_flow: k?.day?.flow ?? null, identical_buys: k?.day?.identical_buys ?? null, moves: k?.day?.moves ?? null, day_hours_covered: k?.day?.hours_covered ?? null },
    karma_chart: chart, karma_aged: aged,
    // the X read: the coin entry itself in an organic-sweep file; a watchlist carries the latest one it has (x_read), else pending
    grok: O.watchlist ? (c.x_read ?? null) : c, grok_mood: O.watchlist ? (c.x_read ? `X read from ${c.x_read_from}` : null) : O.market_mood ?? null,
    flags: veto,
  };
  const t = await thesisLoop(facts, { state, base_rates });
  return { facts, veto, thesis: t, cov: [!k?.scan ? "karma scan missing" : null, !chart ? "chart read missing" : null, !aged?.length ? "aged ladder missing" : null].filter(Boolean) };
}

/** What a row is missing that a second, quiet read could fill. */
const gapsOf = (r: H) => [...(r.cov ?? []).filter((g: string) => g !== "aged ladder missing"), ...(r.thesis?.scenarios ? [] : ["thesis empty"])];

/** The gaps, one coin at a time with the heavy load gone (17 Oct: chart reads and Karma scans that failed in a two-worker
 *  run under another run's load). A re-read replaces the row only if it fills more than it loses. */
async function gapPass(rows: H[], ctx: { O: H; state: H; base_rates: H }, save: () => void) {
  // the ones that can change the picture first: Karma clean/caution before coordinated/danger, then by organic score
  const rankK = (r: H) => ({ clean: 0, caution: 1 } as H)[r.facts.karma_scan?.verdict ?? ""] ?? 2;
  const todo = rows.filter((r) => gapsOf(r).length).sort((a, b) => rankK(a) - rankK(b) || (b.facts.grok?.organic_score ?? 0) - (a.facts.grok?.organic_score ?? 0));
  if (!todo.length) return console.log("\ngaps: none");
  console.log(`\ngaps: ${todo.length} coins re-read one at a time (${todo.map((r) => `${r.facts.symbol}: ${gapsOf(r).join(", ")}`).join(" · ")})`);
  for (const r of todo) {
    const src = (ctx.O.coins ?? []).find((c: H) => c.ca === r.facts.mint) ?? { ca: r.facts.mint, coin: r.facts.symbol, ...(r.facts.grok ?? {}) };
    const again = await readCoin(src, ctx);
    const better = gapsOf(again).length < gapsOf(r).length;
    if (better) rows[rows.indexOf(r)] = again;
    const S = (better ? again : r).thesis?.scenarios ?? {}, F = (better ? again : r).facts, P = (better ? again : r).thesis?.pillars ?? {};
    console.log(`UPDATE ${F.symbol} ${F.chain && F.chain !== "solana" ? `[${F.chain}] ` : ""}${F.mint} $${((F.mcap_usd ?? 0) / 1e6).toFixed(1)}M · Karma ${F.karma_scan?.verdict ?? "-"} · ${P.chart?.from_chart === false ? "no chart" : P.chart?.trend ?? "?"}${P.chart?.support_mcap ? ` sup $${(P.chart.support_mcap / 1e6).toFixed(1)}M` : ""} · bull/base/bear ${Math.round((S.bull ?? 0) * 100)}/${Math.round((S.base ?? 0) * 100)}/${Math.round((S.bear ?? 0) * 100)} · ${better ? "filled" : "no better"}`);
    console.log(`  ${r.facts.symbol.padEnd(10)} ${better ? `filled: ${gapsOf(r).filter((g) => !gapsOf(again).includes(g)).join(", ") || "-"}${gapsOf(again).length ? ` · still missing ${gapsOf(again).join(", ")}` : ""}` : `no better (${gapsOf(again).join(", ")})`}`);
    if (better) console.log(card(again, rows.indexOf(again) + 1));
    save();
  }
}

/** `npm run quant -- thesis gaps <thesis-file>`: the gap pass on a saved thesis run (its source file must still exist). */
export async function thesisGaps(file: string) {
  const R = JSON.parse(readFileSync(file, "utf8")) as H;
  const srcPath = R.source ?? path.join(process.env.HOME ?? "", "Downloads", R.from);
  const O = JSON.parse(readFileSync(srcPath, "utf8")) as H;
  const ctx = { O, state: R.market, base_rates: R.base_rates };
  await gapPass(R.rows, ctx, () => writeFileSync(file, JSON.stringify(R, null, 1)));
  console.log(`saved ${file}`);
}
