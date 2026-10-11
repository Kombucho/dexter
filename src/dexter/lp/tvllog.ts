import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pools, WSOL } from "./meteora";

/**
 * FORWARD TVL LOG (PR #3, 11 Oct: "Log hourly TVL forward for the deepest SOL pool of every coin Dexter reads, from now").
 * No source serves historical DLMM TVL, so the fee-capture study has no denominator for past positions. From the first
 * run on, every hour: for each coin Dexter has read (data/quant), its deepest SOL-quoted Meteora pool (re-resolved once a
 * day), one row with the pool's TVL now and its last hour of fees and volume (Meteora data API, free).
 *
 * Output: data/quant/pool-tvl-forward/<pool>.json = [{t, tvl_usd, fees_usd, volume_usd, price}], t = the hour (unix s,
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
  let rows = 0;
  // one GET per pool (the list endpoint takes no OR filter): ~100 calls an hour on a free 30/s API
  for (const addr of addrs) {
    const r = await fetch(`https://dlmm.datapi.meteora.ag/pools/${addr}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
    const p = r?.ok ? ((await r.json().catch(() => null)) as { address: string; tvl: number; fees?: Record<string, number>; volume?: Record<string, number>; current_price: number } | null) : null;
    if (!p?.address) continue;
    const f = path.join(OUT(), `${p.address}.json`);
    const L: { t: number }[] = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : [];
    const row = { t: hour, tvl_usd: +p.tvl.toFixed(2), fees_usd: +(p.fees?.["1h"] ?? 0).toFixed(4), volume_usd: +(p.volume?.["1h"] ?? 0).toFixed(2), price: p.current_price };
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
    for (;;) {
      await tvlOnce().catch((e) => console.log(`tvllog failed: ${(e as Error).message}`));
      if (!process.argv.includes("--every")) break;
      await new Promise((r) => setTimeout(r, 3600_000 - (Date.now() % 3600_000) + 60_000)); // a minute past each hour
    }
  })();
}
