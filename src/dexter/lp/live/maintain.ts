import { createRequire } from "node:module";
import { connection, swapTokenToSol, type Built } from "./executor";
import { checkTransaction, PROGRAMS } from "./guard";

/**
 * MAINTENANCE: what sol-incinerator does, done natively so no third-party program ever needs the bot's signature.
 *   empty token account          close it, rent (~0.0015-0.002 SOL) back to the bot
 *   dust (not in a position)     sell through Jupiter if the quote beats DUST_SOL, else burn it and close the account
 * Runs after every position close and once a day. Every transaction passes guard.ts like any other.
 */
const require = createRequire(import.meta.url);
const { PublicKey, Transaction, TransactionInstruction } = require("@solana/web3.js") as typeof import("@solana/web3.js");
type PublicKeyT = import("@solana/web3.js").PublicKey;

const DUST_SOL = 0.003; // below this a swap costs more than it returns; burn + close instead
const WSOL = "So11111111111111111111111111111111111111112";

const u64 = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};
const closeIx = (program: string, account: PublicKeyT, bot: PublicKeyT) =>
  new TransactionInstruction({ programId: new PublicKey(program), keys: [{ pubkey: account, isSigner: false, isWritable: true }, { pubkey: bot, isSigner: false, isWritable: true }, { pubkey: bot, isSigner: true, isWritable: false }], data: Buffer.from([9]) });
const burnIx = (program: string, account: PublicKeyT, mint: PublicKeyT, bot: PublicKeyT, amount: bigint) =>
  new TransactionInstruction({ programId: new PublicKey(program), keys: [{ pubkey: account, isSigner: false, isWritable: true }, { pubkey: mint, isSigner: false, isWritable: true }, { pubkey: bot, isSigner: true, isWritable: false }], data: Buffer.concat([Buffer.from([8]), u64(amount)]) });

export interface Plan { closes: number; burns: number; swaps: string[]; rentBackSol: number; builds: Built[] }

/** Build (don't send) the maintenance transactions for the bot. `keepMints` = tokens still inside open positions. */
export async function plan(bot: PublicKeyT, keepMints: Set<string> = new Set(), opts: { emptyOnly?: boolean } = {}): Promise<Plan> {
  const c = connection();
  const out: Plan = { closes: 0, burns: 0, swaps: [], rentBackSol: 0, builds: [] };
  const ixs: InstanceType<typeof TransactionInstruction>[] = [];
  for (const program of [PROGRAMS.TOKEN, PROGRAMS.TOKEN_2022]) {
    const r = await c.getParsedTokenAccountsByOwner(bot, { programId: new PublicKey(program) });
    for (const a of r.value) {
      const info = a.account.data.parsed.info as { mint: string; tokenAmount: { amount: string } };
      if (info.mint === WSOL || keepMints.has(info.mint)) continue;
      const amount = BigInt(info.tokenAmount.amount);
      if (amount > 0n && opts.emptyOnly) continue;
      if (amount > 0n) {
        const swap = await swapTokenToSol(info.mint, amount.toString(), bot).catch(() => null);
        const outSol = Number((swap?.detail as { outLamports?: string } | undefined)?.outLamports ?? 0) / 1e9;
        if (swap && outSol >= DUST_SOL) {
          out.swaps.push(info.mint);
          out.builds.push(swap); // the account gets closed on the next run, once it's empty
          continue;
        }
        ixs.push(burnIx(program, a.pubkey, new PublicKey(info.mint), bot, amount));
        out.burns++;
      }
      ixs.push(closeIx(program, a.pubkey, bot));
      out.closes++;
      out.rentBackSol += a.account.lamports / 1e9;
    }
  }
  for (let i = 0; i < ixs.length; i += 10) {
    const tx = new Transaction().add(...ixs.slice(i, i + 10));
    tx.feePayer = bot;
    tx.recentBlockhash = (await c.getLatestBlockhash()).blockhash;
    const guard = checkTransaction(tx, bot, null);
    out.builds.push({ what: "maintenance_close_accounts", tx, signers: [], guard, detail: { instructions: Math.min(10, ixs.length - i) } });
  }
  return out;
}
