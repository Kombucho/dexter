import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pools, WSOL } from "./meteora";

/**
 * FORWARD TVL LOG (PR #3, 11 Oct: "Log hourly TVL forward for the deepest SOL pool of every coin Dexter reads, from now").
 * No source serves historical DLMM TVL, so the fee-capture study has no denominator for past positions. From the first
 * run on, every hour: for each coin Dexter has read (data/quant), its deepest SOL-quoted Meteora pool (re-resolved once a
 * day), one row with the pool's TVL now and its last hour of fees and volume (Meteora data API, free).
 *
 * Output: data/quant/pool-tvl-forward/<pool>.json = [{t, tvl_usd, fees_usd, volume_usd, price, sol_usd}], t = the hour (unix s,
 * floored). A separate folder from data/quant/pool-tvl/ (the harvest-window history, tvl null) so neither run skips or
 * overwrites the other. `npm run quant -- tvllog` once; `tvllog --every` keeps going hourly.
 */
const OUT = () => path.join(process.cwd(), "data", "quant", "pool-tvl-forward");
const MAP = () => path.join(OUT(), "_pools.json");

function readMints() {
  const dir = path.join(process.cwd(), "data", "quant"), m = new Set<string>();
  for (const f of readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\dT\d{4}\.json$/.test(f)))
    for (const r of JSON.parse(readFileSync(path.join(dir, f), "utf8")) as Record<string, any>[]) {
      const mint = r?.kind === "spot" || r?.kind === "lp" ? r.dossier?.mint : r?.kind === "screen" ? r.mint : null;
      if (mint) m.add(mint);
    }
  return [...m];
}

/** USD per SOL now (Binance SOLUSDT, public, no key); null if it does not answer. */
async function solUsd(): Promise<number | null> {
  const r = await fetch("https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT", { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const j = r?.ok ? ((await r.json().catch(() => null)) as { price?: string } | null) : null;
  return j?.price ? +(+j.price).toFixed(4) : null;
}

/** Fill sol_usd on rows logged before the field existed: the open of Binance's SOLUSDT hour candle at t (one call). */
export async function backfillSolUsd(log = console.log) {
  const files = readdirSync(OUT()).filter((f) => f.endsWith(".json") && !f.startsWith("_"));
  const need = new Set<number>();
  const docs = files.map((f) => { const L = JSON.parse(readFileSync(path.join(OUT(), f), "utf8")) as Record<string, number | null>[]; for (const r of L) if (r.sol_usd == null) need.add(r.t as number); return [f, L] as const; });
  if (!need.size) return log("sol_usd: nothing to fill");
  const from = Math.min(...need) * 1000;
  const r = await fetch(`https://api.binance.com/api/v3/klines?symbol=SOLUSDT&interval=1h&startTime=${from}&limit=1000`, { signal: AbortSignal.timeout(15_000) });
  const k = new Map(((await r.json()) as [number, string][]).map((x) => [x[0] / 1000, +(+x[1]).toFixed(4)]));
  let filled = 0;
  for (const [f, L] of docs) {
    let changed = false;
    for (const row of L) if (row.sol_usd == null && k.has(row.t as number)) { row.sol_usd = k.get(row.t as number)!; changed = true; filled++; }
    if (changed) writeFileSync(path.join(OUT(), f), JSON.stringify(L));
  }
  log(`sol_usd: filled ${filled} rows over ${need.size} hours`);
}

export async function tvlOnce(log = console.log) {
  mkdirSync(OUT(), { recursive: true });
  const map: { at: number; pools: Record<string, string | null> } = existsSync(MAP()) ? JSON.parse(readFileSync(MAP(), "utf8")) : { at: 0, pools: {} };
  const mints = readMints(), now = Math.floor(Date.now() / 1000);
  const stale = now - map.at > 86400;
  // the deepest SOL pool per coin, re-resolved daily (a deeper pool can open) and for coins new since the last run
  for (const mint of mints) {
    if (!stale && mint in map.pools) continue;
    const r = await pools({ filterBy: `token_x=${mint} && token_y=${WSOL} && tvl>=1000`, sortBy: "tvl:desc", pageSize: 1 }).catch(() => null);
    map.pools[mint] = r?.data[0]?.address ?? null;
  }
  if (stale) map.at = now;
  writeFileSync(MAP(), JSON.stringify(map, null, 1));
  const addrs = [...new Set(Object.values(map.pools).filter((p): p is string => !!p))];
  const hour = Math.floor(now / 3600) * 3600;
  // USD per SOL at log time (PR #3: `price` is the pool's own price, so dep_sol could not be set against tvl_usd)
  const sol = await solUsd();
  let rows = 0;
  // one GET per pool (the list endpoint takes no OR filter): ~100 calls an hour on a free 30/s API
  for (const addr of addrs) {
    const r = await fetch(`https://dlmm.datapi.meteora.ag/pools/${addr}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
    const p = r?.ok ? ((await r.json().catch(() => null)) as { address: string; tvl: number; fees?: Record<string, number>; volume?: Record<string, number>; current_price: number } | null) : null;
    if (!p?.address) continue;
    const f = path.join(OUT(), `${p.address}.json`);
    const L: { t: number }[] = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : [];
    const row = { t: hour, tvl_usd: +p.tvl.toFixed(2), fees_usd: +(p.fees?.["1h"] ?? 0).toFixed(4), volume_usd: +(p.volume?.["1h"] ?? 0).toFixed(2), price: p.current_price, sol_usd: sol };
    const k = L.findIndex((x) => x.t === hour);
    if (k >= 0) L[k] = row; else L.push(row);
    writeFileSync(f, JSON.stringify(L));
    rows++;
    await new Promise((res) => setTimeout(res, 100));
  }
  log(`tvllog ${new Date(hour * 1000).toISOString().slice(0, 13)}h: ${mints.length} coins, ${addrs.length} pools, ${rows} rows`);
}

if (process.argv[1]?.endsWith("tvllog.ts")) {
  (async () => {
    if (process.argv.includes("--backfill-sol")) return backfillSolUsd();
    for (;;) {
      await tvlOnce().catch((e) => console.log(`tvllog failed: ${(e as Error).message}`));
      if (!process.argv.includes("--every")) break;
      await new Promise((r) => setTimeout(r, 3600_000 - (Date.now() % 3600_000) + 60_000)); // a minute past each hour
    }
  })();
}
