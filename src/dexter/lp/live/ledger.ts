import { createRequire } from "node:module";
import type { Connection as ConnectionT, PublicKey as PublicKeyT } from "@solana/web3.js";

/**
 * THE CHAIN LEDGER (28 Sep swordcat incident). A position's cost and P&L are the bot's SOL deltas in the transactions
 * that position sent, read from each transaction's own pre/post balances. Never two wallet-balance snapshots: anything
 * else that moves SOL in between (a stray or orphan close landing, a dust sale, a lagging fallback RPC) leaks into the
 * number. The snapshot method booked swordcat's cut as +0.023 SOL; the chain says −0.21.
 *
 *   txDelta     one signature → the bot's SOL change in it (fees and rent included), exact.
 *   sumDeltas   many signatures → their total (retries while a fresh tx isn't indexed yet).
 *   history     the wallet's whole history since a time → per-tx deltas + the accounts each touched, for reconcile.
 */
const require = createRequire(import.meta.url);
const { PublicKey } = require("@solana/web3.js") as typeof import("@solana/web3.js");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface TxFlow {
  sig: string;
  t: number;
  sol: number; // bot's native SOL change, fees included
  err: boolean;
  accounts: string[];
  mints: string[]; // token mints whose balances this tx touched for the bot
}

async function getTx(c: ConnectionT, sig: string) {
  for (let a = 0; a < 6; a++) {
    try {
      const tx = await c.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
      if (tx) return tx;
    } catch (e) {
      if (!/429|fetch failed|timeout/i.test((e as Error).message)) throw e;
    }
    await sleep(1_500 * (a + 1));
  }
  return null;
}

export async function txFlow(c: ConnectionT, sig: string, bot: PublicKeyT): Promise<TxFlow | null> {
  const tx = await getTx(c, sig);
  if (!tx?.meta) return null;
  const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses }).staticAccountKeys
    .concat(tx.meta.loadedAddresses?.writable ?? [], tx.meta.loadedAddresses?.readonly ?? [])
    .map((k) => k.toBase58());
  const i = keys.indexOf(bot.toBase58());
  const owner = bot.toBase58();
  const mints = new Set<string>();
  for (const b of [...(tx.meta.preTokenBalances ?? []), ...(tx.meta.postTokenBalances ?? [])]) if (b.owner === owner) mints.add(b.mint);
  return {
    sig, t: tx.blockTime ?? 0, err: !!tx.meta.err, accounts: keys, mints: [...mints],
    sol: i < 0 ? 0 : (tx.meta.postBalances[i] - tx.meta.preBalances[i]) / 1e9,
  };
}

export const txDelta = async (c: ConnectionT, sig: string, bot: PublicKeyT) => (await txFlow(c, sig, bot))?.sol ?? null;

/** Total SOL change over a set of signatures; null if any of them can't be read (caller falls back and says so). */
export async function sumDeltas(c: ConnectionT, sigs: string[], bot: PublicKeyT): Promise<number | null> {
  let s = 0;
  for (const sig of sigs) {
    const d = await txDelta(c, sig, bot);
    if (d === null) return null;
    s += d;
  }
  return s;
}

/** Every bot transaction since `since` (unix s), oldest first. ~1 call per tx: offline reconcile only, never per tick. */
export async function history(c: ConnectionT, bot: PublicKeyT, since: number, pace = 250): Promise<TxFlow[]> {
  const sigs: { signature: string; blockTime?: number | null }[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await c.getSignaturesForAddress(bot, { before, limit: 1000 }, "confirmed");
    sigs.push(...page);
    if (page.length < 1000 || (page.at(-1)?.blockTime ?? 0) < since) break;
    before = page.at(-1)!.signature;
  }
  const out: TxFlow[] = [];
  for (const s of sigs.filter((x) => (x.blockTime ?? 0) >= since).reverse()) {
    const f = await txFlow(c, s.signature, bot);
    if (f) out.push(f);
    await sleep(pace);
  }
  return out;
}

export const pubkey = (s: string) => new PublicKey(s);
