import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { curveAddress, readCurves } from "../chain/curve";
import { solUsd } from "../feeds/dexscreener";
import { rpc } from "../rpc";
import { kline, tokenInfo } from "../feeds/gmgn";
import { db, now } from "../store";
import { earlyBuyers, earlyFeatures } from "./features";
import { earlyTape } from "./tape";

/**
 * Builds the lab dataset: one row per coin that reached ~$10k (21 real SOL), with early-window features at
 * that moment and what happened next.
 *
 * Two sources, because each has a blind spot:
 *  - Dexter's own launch stream: unbiased (every launch), but only a few hours deep so far.
 *  - GeckoTerminal's PumpSwap boards: recent graduates (the winners live here), but only graduates, and
 *    the boards sort by activity, so they over-sample coins that are still alive.
 * The analysis therefore reports two contrasts: among ALL coins that hit $10k (stream only), and among
 * graduates (both sources). Mixing them into one "winner vs loser" pile would fake the base rate.
 *
 * Outcome: peak market cap within 24h of launch, from GeckoTerminal hourly highs once the coin has a
 * PumpSwap pool; a coin still on its curve can't be past ~$50k, so it is not a winner. win70 = peak ≥ $70k.
 * Resumable: rows already in dataset.jsonl are skipped.
 */
const OUT_DIR = path.join(process.cwd(), "data", "lab");
const OUT = path.join(OUT_DIR, "dataset.jsonl");
const CUTOFF_SOL = 21;
const WIN_USD = 70_000;
const GECKO = "https://api.geckoterminal.com/api/v2";

let lastGecko = 0;
async function gecko<T>(p: string): Promise<T | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = lastGecko + 2200 - Date.now(); // free tier: 30 calls/min
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastGecko = Date.now();
    const r = await fetch(GECKO + p, { headers: { accept: "application/json" } }).catch(() => null);
    if (r?.status === 429) {
      await new Promise((res) => setTimeout(res, 15_000));
      continue;
    }
    if (!r?.ok) return null;
    return (await r.json()) as T;
  }
  return null;
}

async function geckoGraduates(maxAgeH: number, minAgeH: number): Promise<{ mint: string; pool: string; pool_t: number }[]> {
  const out = new Map<string, { mint: string; pool: string; pool_t: number }>();
  for (const sort of ["h24_volume_usd_desc", "h24_tx_count_desc"])
    for (let page = 1; page <= 10; page++) {
      const j = await gecko<{ data: { id: string; attributes: { pool_created_at: string }; relationships: { base_token: { data: { id: string } } } }[] }>(
        `/networks/solana/dexes/pumpswap/pools?page=${page}&sort=${sort}`,
      );
      if (!j?.data?.length) break;
      for (const p of j.data) {
        const t = Math.floor(Date.parse(p.attributes.pool_created_at) / 1000);
        const age = (now() - t) / 3600;
        const mint = p.relationships.base_token.data.id.replace("solana_", "");
        if (age > maxAgeH || age < minAgeH || mint === "So11111111111111111111111111111111111111112") continue;
        if (!out.has(mint)) out.set(mint, { mint, pool: p.id.replace("solana_", ""), pool_t: t });
      }
    }
  return [...out.values()];
}

/**
 * Peak market cap within 24h of launch. Hourly HIGHS lie on thin pools: one sandwich or dust trade prints an
 * absurd wick (WOAR read $71M peak, trades at $2k). So: the highest hourly CLOSE among hours that traded at
 * least MIN_HOUR_VOL_USD, times the coin's real supply (not every graduate has 1B: WSOS read $149M).
 */
const MIN_HOUR_VOL_USD = 1_000;
/**
 * Primary outcome source: GMGN 15-minute candles over [launch, launch + 24h] (GMGN returns at most 100
 * candles and silently keeps the LATEST 100: 5m candles lost e/acc's first 15.7h, its peak; 15m = 96 fits), same robust rule as below
 * (highest close among candles that traded ≥ MIN_CANDLE_USD) × GMGN's circulating supply. Unlike
 * GeckoTerminal this covers coins still on the curve, and it has no 30/min cap.
 */
const MIN_CANDLE_USD = 250;
async function peakGmgn(mint: string, createdT: number): Promise<number | null> {
  const [info, candles] = await Promise.all([tokenInfo(mint, "sol", 3600), kline(mint, "15m", createdT - 60, createdT + 24 * 3600)]);
  const supply = Number(info.circulating_supply ?? info.total_supply ?? 0);
  if (!supply || !candles.length) return null;
  const close = candles.filter((c) => Number(c.amount) >= MIN_CANDLE_USD).reduce((m, c) => Math.max(m, Number(c.close)), 0);
  return close > 0 ? close * supply : null;
}

async function peakUsd(mint: string, createdT: number): Promise<{ peak_usd: number | null; graduated: boolean }> {
  const g = await peakGmgn(mint, createdT).catch(() => null);
  if (g !== null) {
    const info = await tokenInfo(mint, "sol", 3600).catch(() => null);
    return { peak_usd: g, graduated: !!info?.migrated_timestamp };
  }
  return peakGecko(mint, createdT);
}

async function peakGecko(mint: string, createdT: number): Promise<{ peak_usd: number | null; graduated: boolean }> {
  const pools = await gecko<{ data: { id: string; relationships: { dex: { data: { id: string } } } }[] }>(`/networks/solana/tokens/${mint}/pools?page=1`);
  const pool = pools?.data?.find((p) => p.relationships.dex.data.id === "pumpswap") ?? pools?.data?.[0];
  if (!pool) return { peak_usd: null, graduated: false };
  const [ohlcv, supply] = await Promise.all([
    gecko<{ data: { attributes: { ohlcv_list: number[][] } } }>(`/networks/solana/pools/${pool.id.replace("solana_", "")}/ohlcv/hour?limit=72&token=base`),
    rpc.call<{ value: { uiAmount: number } }>("getTokenSupply", [mint]).then((r) => r.value.uiAmount).catch(() => null),
  ]);
  if (!supply) return { peak_usd: null, graduated: true };
  const rows = (ohlcv?.data?.attributes?.ohlcv_list ?? []).filter((r) => r[0] >= createdT - 3600 && r[0] <= createdT + 24 * 3600 && r[5] >= MIN_HOUR_VOL_USD);
  const close = rows.reduce((m, r) => Math.max(m, r[4]), 0);
  return { peak_usd: close > 0 ? close * supply : null, graduated: true };
}

async function socials(mint: string): Promise<Record<string, boolean | number | null>> {
  try {
    const a = await rpc.call<{ content?: { json_uri?: string } }>("getAsset", { id: mint });
    const uri = a.content?.json_uri;
    if (!uri) return { has_twitter: null, has_telegram: null, has_website: null, description_chars: null };
    const j = (await (await fetch(uri, { signal: AbortSignal.timeout(5000) })).json()) as Record<string, unknown>;
    const s = (k: string) => typeof j[k] === "string" && (j[k] as string).trim().length > 0;
    return { has_twitter: s("twitter"), has_telegram: s("telegram"), has_website: s("website"), description_chars: typeof j.description === "string" ? j.description.length : 0 };
  } catch {
    return { has_twitter: null, has_telegram: null, has_website: null, description_chars: null };
  }
}

async function buildOne(mint: string, source: string, sol: number) {
  const curve = await curveAddress(mint);
  const state = (await readCurves([curve]).catch(() => new Map())).get(curve);
  const tape = await earlyTape(mint, curve, { cutoffSol: CUTOFF_SOL, maxTx: 1500 });
  if (!tape.cutoff_t || !tape.created_t) return { mint, skipped: "never reached 21 SOL in the tape read" };
  const [features, social, outcome] = await Promise.all([
    earlyFeatures(tape, { custom_curve: state?.custom ?? false }),
    socials(mint),
    peakUsd(mint, tape.created_t).then((o) => (state && !state.complete ? { ...o, graduated: false } : o)),
  ]);
  const row = {
    mint,
    source,
    created_t: tape.created_t,
    cutoff_t: tape.cutoff_t,
    built_t: now(),
    sol_usd: sol,
    features: { ...features, ...social },
    early_buyers: earlyBuyers(tape),
    creator: tape.creator,
    outcome: {
      graduated: outcome.graduated,
      peak_usd_24h: outcome.peak_usd,
      win70: (outcome.peak_usd ?? 0) >= WIN_USD,
      observed_h: Math.min(24, (now() - tape.created_t) / 3600),
    },
  };
  appendFileSync(OUT, JSON.stringify(row) + "\n");
  return { mint, win70: row.outcome.win70, peak: outcome.peak_usd };
}

/** Re-read peaks for graduates whose outcome came back empty (GeckoTerminal 429s, pool not indexed yet).
 *  Appends the corrected row; the loader keeps the last row per mint. */
async function repeak() {
  const rows = readFileSync(OUT, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const last = new Map(rows.map((r) => [r.mint, r]));
  const all = process.argv.includes("--all");
  const todo = [...last.values()].filter((r) => r.outcome.graduated && (all || r.outcome.peak_usd_24h === null));
  console.log(`repeak: ${todo.length} graduates${all ? "" : " without a peak"}`);
  let fixed = 0;
  for (const r of todo) {
    const o = await peakUsd(r.mint, r.created_t);
    if (o.peak_usd === null && !all) continue;
    r.outcome = { ...r.outcome, peak_usd_24h: o.peak_usd, win70: (o.peak_usd ?? 0) >= WIN_USD, observed_h: Math.min(24, (now() - r.created_t) / 3600) };
    appendFileSync(OUT, JSON.stringify(r) + "\n");
    fixed++;
  }
  console.log(`repeak: fixed ${fixed}/${todo.length}`);
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  if (process.argv.includes("--repeak")) return repeak();
  const done = new Set(existsSync(OUT) ? readFileSync(OUT, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).mint) : []);
  const sol = await solUsd();

  // Stream: coins at least 1h old whose curve reached ~$10k. peak_mcap_sol is reserve-priced (pre-fix), so
  // it's only a coarse filter; the tape decides whether 21 real SOL was actually reached.
  const stream = (db().prepare("select mint from coins where source = 'pumpportal' and first_seen_t < ? and (peak_mcap_sol >= 75 or graduated_t is not null)").all(now() - 3600) as { mint: string }[]).map((r) => ({ mint: r.mint, source: "stream" }));
  // LAB_SOURCES=stream skips the GeckoTerminal board (and its 30/min quota) when only the stream needs building.
  const wantGecko = (process.env.LAB_SOURCES ?? "stream,gecko").includes("gecko");
  const grads = wantGecko ? (await geckoGraduates(Number(process.env.LAB_MAX_AGE_H ?? 48), 2)).map((g) => ({ mint: g.mint, source: "gecko-graduate" })) : [];
  const all = [...stream, ...grads].filter((c, i, a) => a.findIndex((x) => x.mint === c.mint) === i && !done.has(c.mint));
  console.log(`cohort: ${stream.length} stream, ${grads.length} gecko graduates; ${all.length} to build, ${done.size} already built`);

  let i = 0;
  const worker = async () => {
    while (i < all.length) {
      const c = all[i++];
      const t0 = Date.now();
      try {
        const r = await buildOne(c.mint, c.source, sol);
        console.log(`[${i}/${all.length}] ${c.source} ${c.mint} ${"skipped" in r ? r.skipped : `win70=${r.win70} peak=${r.peak ? Math.round(r.peak) : "-"}`} ${((Date.now() - t0) / 1000).toFixed(0)}s`);
      } catch (e) {
        console.log(`[${i}/${all.length}] ${c.mint} failed: ${(e as Error).message}`);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

if (process.argv[1]?.endsWith("build.ts")) main();
