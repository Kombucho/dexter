import { cache } from "../rpc";

/**
 * WHO FUNDED A WALLET, labelled (Pedro, 3 Oct: "can you label if it's a program or an exchange?"). A top-100 "cluster"
 * funded by one address was read as one hand; on 3 Oct the biggest such funder (5tzFki…) was Binance, funding wallets
 * in four unrelated coins. So every funder gets a kind before it counts as a cluster:
 *
 *   exchange   GMGN names it (Binance, Bybit, Coinbase Hot Wallet N, KuCoin, MEXC, Crypto.com…)
 *   bot        GMGN names it and the name says bot/service (Dividends Bot…)
 *   program    the address is an executable account
 *   service    unnamed, but exchange-sized: >= SERVICE_SOL in balance or >= SERVICE_TX_PER_MIN transactions a minute
 *              (3 Oct: F7p3dF… 5,126 SOL at 205 tx/min, AxiomR… the Axiom platform at 38 tx/min, HBQ2… a 72 SOL
 *              disperser at 43 tx/min)
 *   wallet     none of the above: a person or a small operator. Only these stay "one hand" in the exit table.
 *
 * Public mainnet RPC (2 calls per unnamed funder, paced, cached a day): Helius credits are kept for the reads that need them.
 */
const RPC = process.env.ALCHEMY_API_KEY ? `https://solana-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}` : "https://api.mainnet-beta.solana.com";
const SERVICE_SOL = 1_000;
const SERVICE_TX_PER_MIN = 10;
export type FunderKind = "exchange" | "bot" | "program" | "service" | "wallet";
export type Funder = { address: string; kind: FunderKind; label: string | null; sol: number | null; tx_per_min: number | null };

let next = 0;
async function call<T>(method: string, params: unknown[]): Promise<T | null> {
  for (let a = 0; a < 3; a++) {
    const wait = next - Date.now();
    next = Math.max(next, Date.now()) + 300;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (r?.ok) return (((await r.json().catch(() => null)) as { result?: T } | null)?.result ?? null);
    next = Math.max(next, Date.now() + 3_000 * (a + 1));
  }
  return null;
}

export async function labelFunder(address: string, gmgnName?: string | null): Promise<Funder> {
  if (gmgnName) return { address, kind: /bot|service|relay/i.test(gmgnName) ? "bot" : "exchange", label: gmgnName, sol: null, tx_per_min: null };
  const key = `funder:${address}`;
  const hit = await cache.get<Funder>(key);
  if (hit) return hit;
  const info = await call<{ value: { lamports: number; executable: boolean } | null }>("getAccountInfo", [address, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
  const sigs = (await call<{ blockTime: number | null }[]>("getSignaturesForAddress", [address, { limit: 100 }])) ?? [];
  const ts = sigs.map((s) => s.blockTime).filter((t): t is number => !!t);
  const spanMin = ts.length > 1 ? (Math.max(...ts) - Math.min(...ts)) / 60 : null;
  const sol = info?.value ? info.value.lamports / 1e9 : null, rate = spanMin ? ts.length / spanMin : null;
  const kind: FunderKind = info?.value?.executable ? "program" : (sol ?? 0) >= SERVICE_SOL || (rate ?? 0) >= SERVICE_TX_PER_MIN ? "service" : "wallet";
  const label = address.startsWith("Axiom") ? "Axiom (vanity address)" : null;
  const f: Funder = { address, kind, label, sol: sol === null ? null : +sol.toFixed(1), tx_per_min: rate === null ? null : +rate.toFixed(1) };
  if (info !== null) await cache.set(key, f, 86_400); // a failed lookup is not cached
  return f;
}
