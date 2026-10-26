import type { KV } from "../cache";
import type { CoinTrade } from "../side-wallets";
import { gtJson } from "./geckoterminal";
import { STABLES } from "./onchain-trades";
import { getSolPriceUsd } from "./dexscreener";
import { extractWalletDelta, type RpcTransaction, type SignatureInfo, type SolanaRpc } from "./solana";

/**
 * A coin's recent trades without pump.fun's swap feed (behind a Cloudflare challenge since 22 Oct 2026).
 *
 * The whole coin, from GeckoTerminal's trade list: each call returns the newest 300 trades of a pool above a USD size,
 * within the last day. One call at every size covers a quiet coin's whole day; a busy one is read in tiers, every
 * trade back as far as 300 reach, then only the bigger ones further back. `full_from` says from when every trade is
 * in, `sizes` from when each tier is; moves are driven by big trades, which the higher tiers keep for the whole day.
 *
 * One wallet's trades on a coin, from the chain: its token account's signatures, each transaction read once. Exact,
 * for the 20 holders a coin page lists.
 */

/** USD sizes read in turn, until a tier's 300 reach back past the window. */
const TIERS = [0, 50, 300, 1500];
const TTL_S = 300;
/** Below this a "trade" is a closed account's rent coming back (~0.002 SOL), not a sale. */
const MIN_TRADE_SOL = 0.005;

interface GtTrade {
  attributes: {
    block_timestamp: string; tx_hash: string; tx_from_address: string; kind: string;
    from_token_address: string; to_token_address: string; from_token_amount: string; to_token_amount: string;
    price_from_in_usd: string; price_to_in_usd: string; volume_in_usd: string;
  };
}

export interface CoinDay {
  trades: CoinTrade[]; // oldest first
  /** Every trade is in from here to `to`. */
  full_from: number;
  /** Per tier read: trades of at least `usd` are all in from `from`. */
  sizes: Array<{ usd: number; from: number }>;
  from: number;
  to: number;
  complete: boolean;
}

const SOL = "So11111111111111111111111111111111111111112";

/** A trade against SOL keeps its SOL leg; one against anything else (USDC, PUMP, a paired coin) is its USD in SOL. */
function toTrade(mint: string, t: GtTrade, solUsd: number | null): CoinTrade | null {
  const a = t.attributes;
  const buy = a.to_token_address === mint;
  if (!buy && a.from_token_address !== mint) return null;
  const quote = buy ? a.from_token_address : a.to_token_address;
  const sol = quote === SOL ? Number(buy ? a.from_token_amount : a.to_token_amount) || 0 : solUsd ? (Number(a.volume_in_usd) || 0) / solUsd : 0;
  if (!sol) return null;
  const tokens = Number(buy ? a.to_token_amount : a.from_token_amount) || 0;
  return {
    wallet: a.tx_from_address, buy, at: Math.floor(Date.parse(a.block_timestamp) / 1000), sol, sig: a.tx_hash,
    tokens, price_usd: Number(buy ? a.price_to_in_usd : a.price_from_in_usd) || 0, usd: Number(a.volume_in_usd) || 0,
  };
}

async function poolTier(pool: string, usd: number): Promise<GtTrade[] | null> {
  const q = usd > 0 ? `?trade_volume_in_usd_greater_than=${usd}` : "";
  const j = await gtJson<{ data?: GtTrade[] }>(`/networks/solana/pools/${pool}/trades${q}`, { retries: 1, timeoutMs: 12_000 }).catch((e) => { console.warn(`[coin-trades] ${pool.slice(0, 6)} $${usd}+: ${String(e).slice(0, 60)}`); return null; });
  return j ? (j.data ?? []) : null;
}

/** The coin's pools worth reading: the deepest DEX pool and, for a pump.fun coin, its bonding curve, any quote. */
async function poolsOf(mint: string, cache: KV): Promise<string[]> {
  const { candlePools } = await import("./pumpfun");
  return candlePools(mint, cache);
}

/** The coin's trades over the last `windowS` seconds. Null when no pool could be read at all. */
export async function coinDay(mint: string, windowS: number, cache: KV): Promise<CoinDay | null> {
  const key = `gt_day:${mint}:${windowS}`;
  const hit = await cache.get<CoinDay>(key);
  if (hit) return hit;
  const to = Math.floor(Date.now() / 1000);
  const start = to - windowS;
  const [pools, solUsd] = await Promise.all([poolsOf(mint, cache), getSolPriceUsd(cache).catch(() => null)]);
  const bySig = new Map<string, CoinTrade>();
  // Per pool and tier, the oldest time every trade of that size is in. Across pools a tier counts only when every
  // pool covered it, from the latest of their reaches.
  const perPool: Array<Map<number, number>> = [];
  let read = 0;
  for (const pool of pools) {
    const reach = new Map<number, number>();
    perPool.push(reach);
    for (const usd of TIERS) {
      // A refused tier (keyless 429) leaves its size unread; the bigger tiers after it still cover the day.
      const rows = await poolTier(pool, usd);
      if (!rows) continue;
      read++;
      for (const r of rows) {
        const t = toTrade(mint, r, solUsd);
        if (t && t.at >= start) bySig.set(`${t.sig}:${t.wallet}:${t.buy}`, t);
      }
      const full = rows.length < 300;
      const oldest = full ? start : Math.max(start, Math.floor(Date.parse(rows.at(-1)!.attributes.block_timestamp) / 1000));
      reach.set(usd, oldest);
      if (oldest <= start) {
        // This size and every bigger one is whole for the window.
        for (const u of TIERS) if (u > usd) reach.set(u, start);
        break;
      }
    }
  }
  // The deepest pool unread is no read: an answering curve with no trades since graduation isn't the coin's day.
  if (!read || !perPool[0]?.size) return null;
  const reach = new Map<number, number>();
  for (const u of TIERS) if (perPool.every((m) => m.has(u))) reach.set(u, Math.max(...perPool.map((m) => m.get(u)!)));
  const sizes = TIERS.filter((u) => reach.has(u)).map((u) => ({ usd: u, from: reach.get(u)! }));
  const fullFrom = reach.get(0) ?? to;
  const out: CoinDay = {
    trades: [...bySig.values()].sort((a, b) => a.at - b.at),
    full_from: fullFrom,
    sizes,
    from: start,
    to,
    complete: fullFrom <= start,
  };
  await cache.set(key, out, TTL_S);
  return out;
}

let rpcP: Promise<SolanaRpc> | null = null;
const rpc = () => (rpcP ??= import("../registry").then((m) => m.serverRpc));

/**
 * One wallet's trades on one coin since `since`, from its token accounts' signatures (Token and Token-2022 alike).
 * Exact, newest first. A settled read is cached 5 minutes; null when the chain couldn't be read.
 */
export async function walletCoinTrades(wallet: string, mint: string, since: number, cache: KV, deadline = Infinity): Promise<CoinTrade[] | null> {
  // One read serves any window inside the one it read (the scan's prewarm and the coin page's read a minute later).
  const key = `wct3:${wallet}:${mint}`;
  const hit = await cache.get<{ since: number; trades: CoinTrade[] }>(key);
  if (hit && hit.since <= since) return hit.trades.filter((t) => t.at >= since);
  const r = await rpc();
  const accts = await r.call<{ value: Array<{ pubkey: string }> }>("getTokenAccountsByOwner", [wallet, { mint }, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]).catch(() => null);
  if (!accts) return null;
  const out: CoinTrade[] = [];
  let solUsd: number | null | undefined;
  for (const { pubkey } of accts.value) {
    if (Date.now() > deadline) return null;
    const sigs = await r.call<SignatureInfo[]>("getSignaturesForAddress", [pubkey, { limit: 200 }]).catch(() => null);
    if (!sigs) return null;
    const recent = sigs.filter((s) => !s.err && (s.blockTime ?? 0) >= since);
    const txs = await Promise.all(
      recent.map((s) =>
        r.call<RpcTransaction | null>("getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "finalized" }]).catch(() => undefined),
      ),
    );
    if (txs.some((t) => t === undefined)) return null;
    for (const tx of txs) {
      const d = tx && extractWalletDelta(tx, wallet);
      const q = d?.tokenDeltas[mint];
      if (!tx || !d || !q) continue;
      // The SOL leg is the holder's own, unless another wallet paid it: a trading app's relayer, or a wallet buying
      // into this one (measured on scribes: AH75Bn's 3.8% came in four buys AgmLJB signed and paid for). Then the
      // payer's SOL is the leg, and the payer is kept with the trade.
      let sol = d.solDelta;
      let via: string | undefined;
      // Paid in a stablecoin (measured: AH75Bn bought 3.8% of scribes with 2,000 USDC routed through USD1 and SOL):
      // the dollar leg, in SOL at today's price.
      const stable = Object.entries(d.tokenDeltas).find(([m, v]) => STABLES.has(m) && v !== 0 && Math.sign(v) === -Math.sign(q));
      if (Math.abs(sol) < MIN_TRADE_SOL && stable) {
        solUsd ??= await getSolPriceUsd(cache).catch(() => null);
        if (solUsd) sol = stable[1] / solUsd;
      }
      const k0 = tx.transaction.message.accountKeys[0];
      const payer = typeof k0 === "string" ? k0 : k0?.pubkey;
      if (Math.abs(sol) < MIN_TRADE_SOL && payer && payer !== wallet) {
        const p = extractWalletDelta(tx, payer);
        if (p && !p.tokenDeltas[mint] && Math.abs(p.solDelta) >= MIN_TRADE_SOL) { sol = p.solDelta; via = payer; }
      }
      // A buy spends SOL for the coin, a sell the reverse; a transfer in or out moves no SOL and isn't a trade, and
      // neither is a send that closed the account (its rent, ~0.002 SOL, comes back and reads like a tiny sell).
      if (Math.abs(sol) < MIN_TRADE_SOL || (!(q > 0 && sol < 0) && !(q < 0 && sol > 0))) continue;
      out.push({ wallet, buy: q > 0, at: d.timestamp, sol: Math.abs(sol), sig: d.signature, tokens: Math.abs(q), ...(via ? { via } : {}) });
    }
  }
  out.sort((a, b) => b.at - a.at);
  await cache.set(key, { since, trades: out }, TTL_S);
  return out;
}

/** walletCoinTrades for several wallets, five at a time, until `deadline`. A wallet missing from the map wasn't read. */
export async function walletsCoinTrades(wallets: string[], mint: string, since: number, cache: KV, deadline: number): Promise<Map<string, CoinTrade[]>> {
  const out = new Map<string, CoinTrade[]>();
  const queue = [...wallets];
  await Promise.all(
    Array.from({ length: 5 }, async () => {
      for (let w = queue.shift(); w; w = queue.shift()) {
        if (Date.now() > deadline) return;
        const got = await walletCoinTrades(w, mint, since, cache, deadline).catch(() => null);
        if (got) out.set(w, got);
      }
    }),
  );
  return out;
}
