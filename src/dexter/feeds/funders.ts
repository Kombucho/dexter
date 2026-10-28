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
 * Dexter's RPC pool (2 calls per unnamed funder, cached a day).
 */
const SERVICE_SOL = 1_000;
const SERVICE_TX_PER_MIN = 10;
export type FunderKind = "exchange" | "bot" | "program" | "service" | "wallet";
export type Funder = { address: string; kind: FunderKind; label: string | null; sol: number | null; tx_per_min: number | null };

// 28 Oct: through Dexter's RPC pool (QuickNode, Shyft, Chainstack + fallbacks). It was its own client on ALCHEMY_API_KEY:
// with Alchemy's month spent every call 429'd through 3 backoffs (~40 s a funder, 64 s of a read) and came back null,
// and a funder nobody could look up was labelled "wallet", one hand, so an exchange funding many holders read as a cluster
async function call<T>(method: string, params: unknown[]): Promise<T | null> {
  const { serverRpc } = await import("../../karma/registry");
  return serverRpc.call<T>(method, params).catch(() => null);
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
