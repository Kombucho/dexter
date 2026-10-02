/**
 * GeckoTerminal, keyless: BIG-MONEY flow (Pedro, 2 Oct: "can you count money?"). GMGN's buys/sells are trade COUNTS:
 * CRIME read 7:1 buyers while wallets trading $500+ sold $277k against $198k bought. Gecko's trade list carries the
 * USD size and side of every swap, so this counts dollars, from trades of at least MIN_USD only (bot dust and
 * fee-farming buys drop out). Free tier is ~30 calls/min: calls are spaced, pools cached, a throttle returns null.
 */
const BASE = "https://api.geckoterminal.com/api/v2/networks/solana";
const MIN_USD = 500;
const WINDOW_H = 6; // recent money; falls back to the whole list when fewer than MIN_TRADES big trades landed in it
const MIN_TRADES = 8;
const SPACING_MS = 2500;

let nextFree = 0;
async function get<T>(p: string): Promise<T | null> {
  const wait = nextFree - Date.now();
  nextFree = Math.max(nextFree, Date.now()) + SPACING_MS;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  try {
    const r = await fetch(BASE + p, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

const pools = new Map<string, { pool: string | null; at: number }>();
/** The token's deepest pool (Gecko lists them by liquidity); cached 6h. */
async function topPool(mint: string): Promise<string | null> {
  const c = pools.get(mint);
  if (c && Date.now() - c.at < 6 * 3600_000) return c.pool;
  const j = await get<{ data?: { attributes: { address: string } }[] }>(`/tokens/${mint}/pools?page=1`);
  if (!j) return null; // throttled: don't cache a miss
  const pool = j.data?.[0]?.attributes.address ?? null;
  pools.set(mint, { pool, at: Date.now() });
  return pool;
}

export type MoneyFlow = { buy_usd: number; sell_usd: number; ratio: number; buyers: number; sellers: number; trades: number; window_h: number };

/** Dollars bought vs sold by trades >= $500 in the last 6h (or the last 300 such trades if the 6h window is thin). */
export async function bigMoneyFlow(mint: string): Promise<MoneyFlow | null> {
  const pool = await topPool(mint);
  if (!pool) return null;
  type T = { attributes: { kind: "buy" | "sell"; volume_in_usd: string; tx_from_address: string; block_timestamp: string } };
  const j = await get<{ data?: T[] }>(`/pools/${pool}/trades?trade_volume_in_usd_greater_than=${MIN_USD}`);
  if (!j?.data) return null;
  const all = j.data.map((x) => ({ kind: x.attributes.kind, usd: Number(x.attributes.volume_in_usd) || 0, from: x.attributes.tx_from_address, t: Date.parse(x.attributes.block_timestamp) }));
  const recent = all.filter((x) => Date.now() - x.t <= WINDOW_H * 3600_000);
  const use = recent.length >= MIN_TRADES ? recent : all;
  if (!use.length) return null;
  const buys = use.filter((x) => x.kind === "buy"), sells = use.filter((x) => x.kind === "sell");
  const buy_usd = buys.reduce((a, x) => a + x.usd, 0), sell_usd = sells.reduce((a, x) => a + x.usd, 0);
  return {
    buy_usd: Math.round(buy_usd), sell_usd: Math.round(sell_usd), ratio: +(buy_usd / Math.max(1, sell_usd)).toFixed(2),
    buyers: new Set(buys.map((x) => x.from)).size, sellers: new Set(sells.map((x) => x.from)).size, trades: use.length,
    window_h: +((Date.now() - Math.min(...use.map((x) => x.t))) / 3600_000).toFixed(1),
  };
}
