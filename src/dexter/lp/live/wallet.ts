import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Keypair as KeypairT, PublicKey as PublicKeyT } from "@solana/web3.js";

/**
 * The bot's wallet. Its key lives only where the bot runs (Fly), never in the repo or on Pedro's laptop:
 *   DEXTER_BOT_KEY       base58 secret key (Fly secret), or
 *   DEXTER_BOT_KEYFILE   path to a solana-keygen style JSON array, written 0600 by `generate`
 *   DEXTER_BOT_PUBKEY    public key only: enough to build and SIMULATE transactions with no secret on the box
 * Pedro's payout address (DEXTER_OWNER_ADDRESS) has no default: payouts refuse to build without it.
 */
const require = createRequire(import.meta.url);
const { Keypair, PublicKey } = require("@solana/web3.js") as typeof import("@solana/web3.js");
const bs58 = require("bs58") as { default?: { decode(s: string): Uint8Array }; decode?(s: string): Uint8Array };
const b58decode = (s: string) => (bs58.default ?? (bs58 as { decode(s: string): Uint8Array })).decode(s);

export function loadKeypair(): KeypairT | null {
  if (process.env.DEXTER_BOT_KEY) return Keypair.fromSecretKey(b58decode(process.env.DEXTER_BOT_KEY));
  const f = process.env.DEXTER_BOT_KEYFILE;
  if (f && existsSync(f)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(f, "utf8"))));
  return null;
}

/** The bot's public key: from the secret if present, else DEXTER_BOT_PUBKEY (simulate-only boxes). */
export function botPubkey(): PublicKeyT {
  const kp = loadKeypair();
  if (kp) return kp.publicKey;
  if (process.env.DEXTER_BOT_PUBKEY) return new PublicKey(process.env.DEXTER_BOT_PUBKEY);
  throw new Error("no bot wallet: set DEXTER_BOT_KEY, DEXTER_BOT_KEYFILE or DEXTER_BOT_PUBKEY (run `npm run lp:live -- generate-wallet <path>`)");
}

export function ownerAddress(): PublicKeyT {
  const a = process.env.DEXTER_OWNER_ADDRESS;
  if (!a) throw new Error("DEXTER_OWNER_ADDRESS is not set: payouts to Pedro can't be built without it");
  return new PublicKey(a);
}

/** Creates a new keypair file (0600) and prints ONLY the public address. Refuses to overwrite. */
export function generate(path: string) {
  if (existsSync(path)) throw new Error(`${path} exists; refusing to overwrite a wallet`);
  const kp = Keypair.generate();
  writeFileSync(path, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  chmodSync(path, 0o600);
  console.log(kp.publicKey.toBase58());
}
