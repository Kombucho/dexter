/**
 * DexScreener, keyless. Two jobs:
 *
 *  1. Paid attention. A boost or an enhanced token profile costs real money. Someone paying to be seen
 *     is preparing a push, so a Solana coin appearing here gets a loading read. (Boosts on a coin that
 *     already ran are marketing for the exit, which the read's price context tells apart.)
 *  2. Prices for graduated coins, 30 mints per call, for tracking and grading.
 */
const BASE = "https://api.dexscreener.com";

async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(BASE + path, { headers: { accept: "application/json" } });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

export interface Attention {
  mint: string;
  kind: "boost" | "profile";
  amount: number | null;
}

export async function latestAttention(): Promise<Attention[]> {
  const [boosts, profiles] = await Promise.all([
    get<{ chainId: string; tokenAddress: string; amount?: number; totalAmount?: number }[]>("/token-boosts/latest/v1"),
    get<{ chainId: string; tokenAddress: string }[]>("/token-profiles/latest/v1"),
  ]);
  const out: Attention[] = [];
  for (const b of boosts ?? []) if (b.chainId === "solana") out.push({ mint: b.tokenAddress, kind: "boost", amount: b.totalAmount ?? b.amount ?? null });
  for (const p of profiles ?? []) if (p.chainId === "solana") out.push({ mint: p.tokenAddress, kind: "profile", amount: null });
  return out;
}

export interface DexPrice {
  mint: string;
  mcap_usd: number;
  liquidity_usd: number;
  created_t: number | null;
  symbol: string;
  /** Summed across every pair of the mint: the coin's last-hour activity, not one pool's. */
  vol_h1_usd: number;
  txns_h1: number;
}

/** Best (most liquid) pair per mint. Market cap falls back to FDV: memecoins have no locked supply. */
export async function dexPrices(mints: string[]): Promise<Map<string, DexPrice>> {
  const out = new Map<string, DexPrice>();
  for (let i = 0; i < mints.length; i += 30) {
    const chunk = mints.slice(i, i + 30);
    const pairs = await get<
      {
        baseToken: { address: string; symbol: string };
        marketCap?: number;
        fdv?: number;
        liquidity?: { usd?: number };
        pairCreatedAt?: number;
        volume?: { h1?: number };
        txns?: { h1?: { buys?: number; sells?: number } };
      }[]
    >(`/tokens/v1/solana/${chunk.join(",")}`);
    for (const p of pairs ?? []) {
      const mint = p.baseToken.address;
      const liq = p.liquidity?.usd ?? 0;
      const prev = out.get(mint);
      const vol = (prev?.vol_h1_usd ?? 0) + (p.volume?.h1 ?? 0);
      const txns = (prev?.txns_h1 ?? 0) + (p.txns?.h1?.buys ?? 0) + (p.txns?.h1?.sells ?? 0);
      if (prev && prev.liquidity_usd >= liq) {
        prev.vol_h1_usd = vol;
        prev.txns_h1 = txns;
        continue;
      }
      out.set(mint, {
        vol_h1_usd: vol,
        txns_h1: txns,
        mint,
        mcap_usd: p.marketCap ?? p.fdv ?? 0,
        liquidity_usd: liq,
        created_t: p.pairCreatedAt ? Math.floor(p.pairCreatedAt / 1000) : prev?.created_t ?? null,
        symbol: p.baseToken.symbol,
      });
    }
  }
  return out;
}

let solCache: { v: number; t: number } | null = null;
export async function solUsd(): Promise<number> {
  if (solCache && Date.now() - solCache.t < 300_000) return solCache.v;
  const j = await get<{ pairs?: { priceUsd?: string }[] }>("/latest/dex/pairs/solana/8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj");
  const v = Number(j?.pairs?.[0]?.priceUsd ?? solCache?.v ?? 150);
  solCache = { v, t: Date.now() };
  return v;
}
