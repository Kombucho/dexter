import { rpc } from "../rpc";

/**
 * A coin's first trades, rebuilt from the chain: every transaction that touched the bonding curve, oldest
 * first, up to the moment real SOL in the curve first reaches the cutoff (~21 SOL ≈ $10k on the standard
 * curve). One Helius call per 100 transactions (`getTransactionsForAddress`, sortOrder asc, works on the
 * free tier, verified 27 Sep 2026). Transactions are v1 now: maxSupportedTransactionVersion must be 1.
 *
 * Everything the lab measures comes from this tape and stops at the cutoff, so no feature can see the
 * outcome. That is the whole point: at the peak every winner "has lots of buyers".
 */
export interface Trade {
  t: number;
  slot: number;
  sig: string;
  signer: string;
  owner: string;
  kind: "buy" | "sell";
  /** Tokens (ui units, 6 decimals) the owner gained or gave up in this tx. */
  tokens: number;
  /** SOL paid in (buy) or taken out (sell), this owner's share of the curve's change. */
  sol: number;
  /** Buyer isn't the signer: tokens delivered to a different wallet than the one that paid (hidden buy). */
  forwarded: boolean;
  /** Owners buying in this same transaction (≥2 = multi-wallet bundle). */
  co_buyers: number;
  real_sol_after: number;
}

export interface Tape {
  mint: string;
  curve: string;
  created_t: number | null;
  create_slot: number | null;
  creator: string | null;
  trades: Trade[];
  /** First time real SOL reached the cutoff; null if it never did within the pages read. */
  cutoff_t: number | null;
  txs_read: number;
  /** pump.fun Mayhem Mode: an AI agent wallet is minted an extra 1B tokens at creation and trades for 24h.
   *  It is not a holder in any meaningful sense, so its trades are dropped from the tape. */
  mayhem_agent: string | null;
}

interface RawTx {
  slot: number;
  blockTime: number | null;
  meta: {
    err: unknown;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: { mint: string; owner?: string; uiTokenAmount: { amount: string } }[];
    postTokenBalances?: { mint: string; owner?: string; uiTokenAmount: { amount: string } }[];
    loadedAddresses?: { writable: string[]; readonly: string[] };
  } | null;
  transaction: { signatures: string[]; message: { accountKeys: (string | { pubkey: string })[] } };
}

export async function earlyTape(mint: string, curve: string, opts: { cutoffSol: number; maxTx: number }): Promise<Tape> {
  const tape: Tape = { mint, curve, created_t: null, create_slot: null, creator: null, trades: [], cutoff_t: null, txs_read: 0, mayhem_agent: null };
  let token: string | undefined;
  let real = 0;
  while (tape.txs_read < opts.maxTx) {
    const res = await rpc.call<{ data: RawTx[]; paginationToken?: string | null }>("getTransactionsForAddress", [
      curve,
      { transactionDetails: "full", sortOrder: "asc", limit: 100, encoding: "json", maxSupportedTransactionVersion: 1, ...(token ? { paginationToken: token } : {}) },
    ]);
    for (const tx of res.data) {
      tape.txs_read++;
      if (!tx.meta || tx.meta.err) continue;
      const keys = [
        ...tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey)),
        ...(tx.meta.loadedAddresses?.writable ?? []),
        ...(tx.meta.loadedAddresses?.readonly ?? []),
      ];
      const ci = keys.indexOf(curve);
      if (ci < 0) continue;
      const solDelta = (tx.meta.postBalances[ci] - tx.meta.preBalances[ci]) / 1e9;
      const delta = new Map<string, number>();
      const add = (b: { mint: string; owner?: string; uiTokenAmount: { amount: string } }, sign: number) => {
        if (b.mint !== mint || !b.owner || b.owner === curve) return;
        delta.set(b.owner, (delta.get(b.owner) ?? 0) + (sign * Number(b.uiTokenAmount.amount)) / 1e6);
      };
      for (const b of tx.meta.preTokenBalances ?? []) add(b, -1);
      for (const b of tx.meta.postTokenBalances ?? []) add(b, +1);
      const signer = keys[0];
      if (tape.created_t === null) {
        tape.created_t = tx.blockTime;
        tape.create_slot = tx.slot;
        tape.creator = signer;
        const agent = [...delta].find(([o, d]) => d >= 500_000_000 && o !== signer);
        if (agent) tape.mayhem_agent = agent[0];
      }
      if (tape.mayhem_agent) delta.delete(tape.mayhem_agent);
      const moves = [...delta].filter(([, d]) => Math.abs(d) > 1e-6);
      const buyers = moves.filter(([, d]) => d > 0);
      const sellers = moves.filter(([, d]) => d < 0);
      const buyTok = buyers.reduce((s, [, d]) => s + d, 0);
      const sellTok = sellers.reduce((s, [, d]) => s - d, 0);
      real += solDelta;
      for (const [owner, d] of moves) {
        const isBuy = d > 0;
        const share = isBuy ? (buyTok > 0 ? d / buyTok : 0) : sellTok > 0 ? -d / sellTok : 0;
        tape.trades.push({
          t: tx.blockTime ?? 0,
          slot: tx.slot,
          sig: tx.transaction.signatures[0],
          signer,
          owner,
          kind: isBuy ? "buy" : "sell",
          tokens: Math.abs(d),
          sol: Math.abs(solDelta) * share,
          forwarded: isBuy && owner !== signer,
          co_buyers: buyers.length,
          real_sol_after: real,
        });
      }
      if (tape.cutoff_t === null && real >= opts.cutoffSol) {
        tape.cutoff_t = tx.blockTime;
        return tape;
      }
    }
    if (!res.paginationToken || !res.data.length) break;
    token = res.paginationToken;
  }
  return tape;
}
