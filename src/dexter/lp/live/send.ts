import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Keypair as KeypairT, PublicKey as PublicKeyT, Transaction as TransactionT, VersionedTransaction as VersionedTransactionT } from "@solana/web3.js";
import { connection, type Built } from "./executor";
import { checkTransaction, PROGRAMS } from "./guard";

/**
 * SEND: the only place a transaction gets signed and submitted.
 *
 *   armed      impossible unless env LIVE=1 AND data/lp/LIVE_ARMED holds a date (YYYY-MM-DD) that is today or later.
 *              Pedro writes that file; an unarmed or expired bot throws here, BEFORE anything is signed.
 *   guard      every transaction is re-checked by guard.ts right before signing (after the priority fee is added),
 *              whatever the caller already checked.
 *   fees       compute-unit price from Helius getPriorityFeeEstimate ("High"), capped at MAX_CU_PRICE micro-lamports
 *              (a hot market can't make the bot pay a fortune per transaction).
 *   delivery   resend every 2s until confirmed; if the blockhash expires, legacy transactions are re-stamped with a
 *              fresh one and re-signed (up to 3 rounds). Jupiter's versioned swaps can't be re-stamped: the caller
 *              rebuilds the swap (BlockhashExpired).
 */
const require = createRequire(import.meta.url);
const { ComputeBudgetProgram, VersionedTransaction } = require("@solana/web3.js") as typeof import("@solana/web3.js");

export const ARM_FILE = path.join(process.cwd(), "data", "lp", "LIVE_ARMED");
const MAX_CU_PRICE = Number(process.env.MAX_CU_PRICE ?? 200_000); // micro-lamports per CU (~0.00006 SOL at 300k CU)
const ROUNDS = 3;

export class NotArmed extends Error {
  name = "NotArmed";
}
export class BlockhashExpired extends Error {
  name = "BlockhashExpired";
}

/** Throws NotArmed unless LIVE=1 and the arm file holds a date ≥ today (UTC). */
export function assertArmed() {
  if (process.env.LIVE !== "1") throw new NotArmed("LIVE=1 is not set: sending is disabled");
  if (!existsSync(ARM_FILE)) throw new NotArmed(`${ARM_FILE} missing: Pedro arms the bot by writing a date (YYYY-MM-DD) there`);
  const until = readFileSync(ARM_FILE, "utf8").trim().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || until < today) throw new NotArmed(`arm file says "${until}", today is ${today}: expired or unreadable`);
}

export function isArmed() {
  try {
    assertArmed();
    return true;
  } catch {
    return false;
  }
}

/** Helius priority-fee estimate for these accounts, capped. Falls back to the median of recent fees. */
export async function priorityFee(accountKeys: string[]): Promise<number> {
  const r = await fetch(`https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getPriorityFeeEstimate", params: [{ accountKeys: accountKeys.slice(0, 64), options: { priorityLevel: "High" } }] }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  let est = r?.ok ? ((await r.json()) as { result?: { priorityFeeEstimate?: number } }).result?.priorityFeeEstimate : undefined;
  if (est === undefined) {
    const recent = await connection().getRecentPrioritizationFees().catch(() => []);
    const fees = recent.map((f) => f.prioritizationFee).sort((a, b) => a - b);
    est = fees.length ? fees[Math.floor(fees.length / 2)] : 10_000;
  }
  return Math.min(MAX_CU_PRICE, Math.max(1_000, Math.round(est)));
}

const hasCuPrice = (tx: TransactionT) => tx.instructions.some((ix) => ix.programId.toBase58() === PROGRAMS.COMPUTE_BUDGET && ix.data[0] === 3);

async function confirm(sig: string, raw: Buffer | Uint8Array, lastValid: number): Promise<"ok" | "expired"> {
  const c = connection();
  for (;;) {
    const st = (await c.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(`transaction ${sig} failed on-chain: ${JSON.stringify(st.err)}`);
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") return "ok";
    if ((await c.getBlockHeight("confirmed")) > lastValid) return "expired";
    await c.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

/**
 * Sign and submit one built transaction as `bot` (+ the Built's own signer keys). `owner` is Pedro's payout address
 * when the transaction pays him, else null. Returns the confirmed signature.
 */
export async function send(b: Built, bot: KeypairT, owner: PublicKeyT | null, extraMints: string[] = []): Promise<string> {
  assertArmed();
  const c = connection();
  const extra = b.signerKeys ?? [];
  if (b.tx instanceof VersionedTransaction) {
    const tx = b.tx as VersionedTransactionT;
    checkTransaction(tx, bot.publicKey, owner, extraMints);
    tx.sign([bot, ...extra]);
    const raw = tx.serialize();
    const { lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
    const sig = await c.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 0 });
    if ((await confirm(sig, raw, lastValidBlockHeight)) === "expired") throw new BlockhashExpired(`${b.what}: blockhash expired before ${sig} confirmed; rebuild the swap`);
    return sig;
  }
  const tx = b.tx as TransactionT;
  if (!hasCuPrice(tx)) {
    const keys = [...new Set(tx.instructions.flatMap((ix) => [ix.programId.toBase58(), ...ix.keys.filter((k) => k.isWritable).map((k) => k.pubkey.toBase58())]))];
    tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: await priorityFee(keys) }));
  }
  for (let round = 1; round <= ROUNDS; round++) {
    const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.feePayer = bot.publicKey;
    tx.signatures = [];
    checkTransaction(tx, bot.publicKey, owner, extraMints); // last check, on exactly what gets signed
    tx.sign(bot, ...extra);
    const raw = tx.serialize();
    const sig = await c.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 0 });
    if ((await confirm(sig, raw, lastValidBlockHeight)) === "ok") return sig;
  }
  throw new BlockhashExpired(`${b.what}: not confirmed after ${ROUNDS} blockhash rounds`);
}
