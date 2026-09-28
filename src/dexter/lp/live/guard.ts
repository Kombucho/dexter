import { createRequire } from "node:module";
import type { PublicKey as PublicKeyT, Transaction as TransactionT, VersionedTransaction as VersionedTransactionT } from "@solana/web3.js";
import { POLICY } from "../treasury";

/**
 * THE GUARD: what the bot's wallet may sign, enforced in plain code before any signature. Jev, the picker and every
 * outside input (token names, X posts, API responses) can be wrong or hostile; none of them can widen this.
 *
 *   programs   every TOP-LEVEL instruction must call an allowlisted program (Meteora DLMM, Jupiter v6, and the
 *              plumbing they need). Jupiter's route AMMs run as CPIs inside Jupiter, so they never appear here.
 *   transfers  System transfers only to the bot itself, the bot's own token accounts (wrapping SOL), or Pedro's
 *              payout address. Every other System instruction is refused.
 *   sizing     treasury caps (lp/treasury.ts POLICY) re-checked at the executor boundary, independent of the caller.
 */
const require = createRequire(import.meta.url);
const { PublicKey, VersionedTransaction } = require("@solana/web3.js") as typeof import("@solana/web3.js");

export const PROGRAMS = {
  DLMM: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
  JUPITER_V6: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  SYSTEM: "11111111111111111111111111111111",
  TOKEN: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  TOKEN_2022: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  ATA: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  COMPUTE_BUDGET: "ComputeBudget111111111111111111111111111111",
  MEMO: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
} as const;
const ALLOWED = new Set<string>(Object.values(PROGRAMS));
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

export class GuardError extends Error {
  name = "GuardError";
}

/** The bot's associated token account for `mint` (classic Token and Token-2022). */
export function ata(owner: PublicKeyT, mint: string, tokenProgram: string = PROGRAMS.TOKEN): PublicKeyT {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), new PublicKey(tokenProgram).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(PROGRAMS.ATA))[0];
}

interface Ix { program: string; accounts: string[]; data: Uint8Array }
function instructions(tx: TransactionT | VersionedTransactionT): Ix[] {
  if (tx instanceof VersionedTransaction) {
    const m = tx.message;
    const keys = m.staticAccountKeys.map((k) => k.toBase58());
    // Program ids are always static keys; accounts past the static list come from lookup tables (unresolved here).
    return m.compiledInstructions.map((ix) => ({ program: keys[ix.programIdIndex], accounts: ix.accountKeyIndexes.map((i) => keys[i] ?? `alt#${i}`), data: ix.data }));
  }
  return tx.instructions.map((ix) => ({ program: ix.programId.toBase58(), accounts: ix.keys.map((k) => k.pubkey.toBase58()), data: ix.data }));
}

/**
 * Throws GuardError unless every instruction is allowed. `bot` is the signer; `owner` is Pedro's payout address
 * (may be null when no payout is involved).
 */
// 1 InitializeAccount, 8 Burn, 9 CloseAccount, 15 BurnChecked, 16/18 InitializeAccount2/3, 17 SyncNative
const TOKEN_OK = new Set([1, 8, 9, 15, 16, 17, 18]);

export function checkTransaction(tx: TransactionT | VersionedTransactionT, bot: PublicKeyT, owner: PublicKeyT | null, extraMints: string[] = []): { instructions: number; programs: string[] } {
  const ixs = instructions(tx);
  const okDest = new Set<string>([bot.toBase58(), ...(owner ? [owner.toBase58()] : [])]);
  const okRentDest = new Set(okDest);
  for (const mint of [WSOL_MINT, ...extraMints]) for (const tp of [PROGRAMS.TOKEN, PROGRAMS.TOKEN_2022]) okDest.add(ata(bot, mint, tp).toBase58());
  for (const [i, ix] of ixs.entries()) {
    if (!ALLOWED.has(ix.program)) throw new GuardError(`instruction ${i}: program ${ix.program} is not allowlisted`);
    if (ix.program === PROGRAMS.SYSTEM) {
      const kind = ix.data.length >= 4 ? new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength).getUint32(0, true) : -1;
      if (kind !== 2) throw new GuardError(`instruction ${i}: System instruction type ${kind} refused (only transfers)`);
      const [from, to] = ix.accounts;
      if (from !== bot.toBase58()) throw new GuardError(`instruction ${i}: transfer from ${from}, not the bot`);
      if (!okDest.has(to)) throw new GuardError(`instruction ${i}: transfer to ${to} refused (only the bot, its token accounts, or Pedro)`);
    }
    // Top-level token instructions: account setup, sync, burn of the bot's own dust, and close-account paying rent
    // back to the bot or Pedro. Transfers, approvals and authority changes are refused (DLMM/Jupiter move tokens
    // inside their own programs, not with top-level token instructions).
    if (ix.program === PROGRAMS.TOKEN || ix.program === PROGRAMS.TOKEN_2022) {
      const kind = ix.data.length ? ix.data[0] : -1;
      if (!TOKEN_OK.has(kind)) throw new GuardError(`instruction ${i}: token instruction type ${kind} refused`);
      if (kind === 9 && !okRentDest.has(ix.accounts[1])) throw new GuardError(`instruction ${i}: close-account pays ${ix.accounts[1]}, not the bot or Pedro`);
    }
  }
  return { instructions: ixs.length, programs: [...new Set(ixs.map((x) => x.program))] };
}

/** Treasury caps at the executor boundary: the caller's sizing is re-checked here, whatever it claims. */
/** One-off plumbing test (lp:live test-roundtrip): the only way under the minimum, and never above this. */
export const TEST_MAX_SOL = 0.05;

export function checkSize(sizeSol: number, equitySol: number, openCount: number, opts: { test?: boolean } = {}) {
  if (!(sizeSol > 0)) throw new GuardError(`size ${sizeSol} SOL is not positive`);
  if (opts.test) {
    if (sizeSol > TEST_MAX_SOL) throw new GuardError(`test size ${sizeSol} SOL > test cap ${TEST_MAX_SOL}`);
    if (openCount > 0) throw new GuardError(`test needs no other open positions (${openCount} open)`);
    return;
  }
  if (sizeSol < POLICY.MIN_POSITION_SOL) throw new GuardError(`size ${sizeSol} SOL < minimum ${POLICY.MIN_POSITION_SOL}`);
  if (sizeSol > equitySol * POLICY.MAX_POSITION_SHARE + 1e-9) throw new GuardError(`size ${sizeSol} SOL > ${POLICY.MAX_POSITION_SHARE * 100}% of equity ${equitySol} SOL`);
  if (openCount >= POLICY.MAX_OPEN) throw new GuardError(`${openCount} positions open, max ${POLICY.MAX_OPEN}`);
}
