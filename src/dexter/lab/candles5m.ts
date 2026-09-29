import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * 5-MINUTE CANDLES for Pedro's universe (Pedro, 29 Sep: "why the next 12 hours? It should be the next 2 hours ...
 * a bot that apes in, reaps, and is out looking for the same setup"). A 2h trade can't be labelled or featurised on
 * hourly candles (two points), so every universe coin's main pool gets its 5m history from GeckoTerminal: an
 * independent indexer (GMGN candles print phantom pumps), 1000 candles per call, paced at ~25 calls/min.
 *
 * In:  data/lab/universe_pools.json {mint: pool}.  Out: data/lab/candles5m/<mint>.json [{t,o,h,l,c,v}] ascending.
 * Resumable: a coin with a file is skipped (FORCE=1 refetches).
 */
const LAB = path.join(process.cwd(), "data", "lab");
const OUT = path.join(LAB, "candles5m");
const FROM = Number(process.env.FROM ?? Date.UTC(2026, 8, 1) / 1000); // 1 Sep 2026
const GT = "https://api.geckoterminal.com/api/v2";
type C = { t: number; o: number; h: number; l: number; c: number; v: number };

let last = 0;
async function get(url: string): Promise<{ data?: { attributes?: { ohlcv_list?: number[][] } } } | null> {
  for (let a = 0; a < 6; a++) {
    const wait = last + 2500 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (r?.status === 429) {
      await new Promise((res) => setTimeout(res, 30_000));
      continue;
    }
    return r?.ok ? await r.json() : null;
  }
  return null;
}

async function history(pool: string): Promise<C[]> {
  const out: C[] = [];
  let before = Math.floor(Date.now() / 1000);
  while (before > FROM) {
    const j = await get(`${GT}/networks/solana/pools/${pool}/ohlcv/minute?aggregate=5&limit=1000&before_timestamp=${before}&currency=usd&token=base`);
    const list = j?.data?.attributes?.ohlcv_list ?? [];
    if (!list.length) break;
    for (const [t, o, h, l, c, v] of list) out.push({ t, o, h, l, c, v });
    const oldest = Math.min(...list.map((k) => k[0]));
    if (oldest >= before) break;
    before = oldest;
  }
  const seen = new Set<number>();
  return out.filter((k) => k.t >= FROM && k.c > 0 && !seen.has(k.t) && (seen.add(k.t), true)).sort((a, b) => a.t - b.t);
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const pools = JSON.parse(readFileSync(path.join(LAB, "universe_pools.json"), "utf8")) as Record<string, string>;
  const mints = Object.keys(pools);
  let i = 0;
  for (const mint of mints) {
    i++;
    const f = path.join(OUT, `${mint}.json`);
    if (existsSync(f) && !process.env.FORCE) continue;
    const cs = await history(pools[mint]);
    writeFileSync(f, JSON.stringify(cs));
    console.log(`${i}/${mints.length} ${mint.slice(0, 8)} ${cs.length} candles${cs.length ? ` ${new Date(cs[0].t * 1000).toISOString().slice(5, 16)} → ${new Date(cs.at(-1)!.t * 1000).toISOString().slice(5, 16)}` : ""}`);
  }
}

main();
