/**
 * GeckoTerminal, keyless: BIG-MONEY flow (Pedro, 2 Oct: "can you count money?"). GMGN's buys/sells are trade COUNTS:
 * CRIME read 7:1 buyers while wallets trading $500+ sold $277k against $198k bought. Gecko's trade list carries the
 * USD size and side of every swap, so this counts dollars, from trades of at least MIN_USD only (bot dust and
 * fee-farming buys drop out). Free tier is ~30 calls/min: calls are spaced, pools cached.
 * ONE pacer for every Gecko call in the process (3 Oct: read.ts kept its own, the two together tripped the limit and
 * 12 of 13 sweep reads lost their big-money input to a silent null). A 429/5xx is retried, a 404 is a real miss.
 */
// 18 Oct: Karma pays for CoinGecko (COINGECKO_API_KEY, Basic: 300 req/min, 100k/month) and Dexter ran keyless for weeks
// (scoring 40 min, the Ichimoku backtest 1 coin a minute on 429s). With the key: the pro on-chain endpoint (same paths and
// payloads as GeckoTerminal), spaced for 300/min; without it, the free API as before.
import { karmaEnv } from "./karmaNow";
karmaEnv();
const KEY = process.env.COINGECKO_API_KEY?.trim() || null;
const BASE = KEY ? "https://pro-api.coingecko.com/api/v3/onchain/networks/solana" : "https://api.geckoterminal.com/api/v2/networks/solana";
export const geckoKeyed = !!KEY;
const MIN_USD = 500;
const WINDOW_H = 6; // recent money; falls back to the whole list when fewer than MIN_TRADES big trades landed in it
const MIN_TRADES = 8;
const SPACING_MS = KEY ? 220 : 2500; // ~270/min under the 300/min plan; 2.5 s keyless

let nextFree = 0;
export async function get<T>(p: string, tries = 4): Promise<T | null> {
  for (let a = 0; a < tries; a++) {
    const wait = nextFree - Date.now();
    nextFree = Math.max(nextFree, Date.now()) + SPACING_MS;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const r = await fetch(BASE + p, { headers: { accept: "application/json", ...(KEY ? { "x-cg-pro-api-key": KEY } : {}) }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (r?.ok) return (await r.json().catch(() => null)) as T | null;
    if (r && r.status < 500 && r.status !== 429) return null;
    nextFree = Math.max(nextFree, Date.now() + 15_000 * (a + 1)); // throttled: back off everyone, not just this call
  }
  return null;
}

const pools = new Map<string, { pool: string | null; created: number; at: number }>();
/** The token's deepest pool (Gecko lists them by liquidity) and when it was created; cached 6h. */
async function topPool(mint: string): Promise<{ pool: string; created: number } | null> {
  const c = pools.get(mint);
  if (c && Date.now() - c.at < 6 * 3600_000) return c.pool ? { pool: c.pool, created: c.created } : null;
  const j = await get<{ data?: { attributes: { address: string; pool_created_at?: string } }[] }>(`/tokens/${mint}/pools?page=1`);
  if (!j) return null; // throttled: don't cache a miss
  const a = j.data?.[0]?.attributes;
  pools.set(mint, { pool: a?.address ?? null, created: a?.pool_created_at ? Date.parse(a.pool_created_at) : 0, at: Date.now() });
  return a ? { pool: a.address, created: a.pool_created_at ? Date.parse(a.pool_created_at) : 0 } : null;
}

export type MoneyFlow = { buy_usd: number; sell_usd: number; ratio: number; buyers: number; sellers: number; trades: number; window_h: number };

/** Dollars bought vs sold by trades >= $500 in the last 6h (or the last 300 such trades if the 6h window is thin). */
export async function bigMoneyFlow(mint: string): Promise<MoneyFlow | null> {
  const top = await topPool(mint);
  if (!top) return null;
  const { pool, created } = top;
  type T = { attributes: { kind: "buy" | "sell"; volume_in_usd: string; tx_from_address: string; block_timestamp: string } };
  const j = await get<{ data?: T[] }>(`/pools/${pool}/trades?trade_volume_in_usd_greater_than=${MIN_USD}`);
  if (!j?.data) return null;
  // the pool's seeding swap lands in its creation second (a pump.fun migration reads as a ~$20k "buy": 3 Oct, SpaceX
  // showed 158 SOL bought by one wallet at 06:54:06, the pool's birth): it is liquidity, not a buyer
  const all = j.data.map((x) => ({ kind: x.attributes.kind, usd: Number(x.attributes.volume_in_usd) || 0, from: x.attributes.tx_from_address, t: Date.parse(x.attributes.block_timestamp) }))
    .filter((x) => !created || x.t > created + 2000);
  const recent = all.filter((x) => Date.now() - x.t <= WINDOW_H * 3600_000);
  const use = recent.length >= MIN_TRADES ? recent : all;
  if (!use.length) return { buy_usd: 0, sell_usd: 0, ratio: 0, buyers: 0, sellers: 0, trades: 0, window_h: 0 }; // none is a reading, not a gap
  const buys = use.filter((x) => x.kind === "buy"), sells = use.filter((x) => x.kind === "sell");
  const buy_usd = buys.reduce((a, x) => a + x.usd, 0), sell_usd = sells.reduce((a, x) => a + x.usd, 0);
  return {
    buy_usd: Math.round(buy_usd), sell_usd: Math.round(sell_usd), ratio: +(buy_usd / Math.max(1, sell_usd)).toFixed(2),
    buyers: new Set(buys.map((x) => x.from)).size, sellers: new Set(sells.map((x) => x.from)).size, trades: use.length,
    window_h: +((Date.now() - Math.min(...use.map((x) => x.t))) / 3600_000).toFixed(1),
  };
}
