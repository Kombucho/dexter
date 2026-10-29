/**
 * LIVE fills for the degen trader (Pedro, 30 Sep: "close all 3, go live … live is degen mode"; 0.25 SOL a trade, 10
 * open). Real Jupiter swaps from the bot wallet through the LP bot's guarded path (executor.ts builds with the mint
 * and slippage caps, send.ts checks the program allowlist, signs and confirms, and refuses unless LIVE=1 and the arm
 * file holds a date >= today). Amounts come from the chain, not the quote: SOL and token balances are read before and
 * after each swap, so costs include fees, priority fees and ATA rent.
 */
import { swapSolToToken, swapTokenToSol } from "../lp/live/executor";
import { createRequire } from "node:module";
import { PROGRAMS } from "../lp/live/guard";
import { send as sendTx } from "../lp/live/send";
import { loadKeypair } from "../lp/live/wallet";
import { rpc as shared } from "../rpc";
const require = createRequire(import.meta.url);

export const LIVE = process.env.DEGEN_LIVE === "1";
const SLIPPAGE_BPS = 300; // executor's cap: a swap that can't clear 3% waits for the next mark instead of dumping
// Buys at 1% (Pedro, 29 Oct): a sandwich takes up to the slippage, and a buy that can't clear 1% just waits. Sells keep 3%: a stop has to land.
const BUY_SLIPPAGE_BPS = 100;

const RPCS = () => [process.env.SOLANA_RPC_URL || (process.env.HELIUS_API_KEY ? `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}` : ""), process.env.SOLANA_FALLBACK_RPC_URL || "https://api.mainnet-beta.solana.com"].filter(Boolean);
async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  let last: unknown;
  for (const url of RPCS()) {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) }).catch((e) => ((last = e), null));
    if (!r?.ok) continue;
    const j = (await r.json().catch(() => null)) as { result?: T; error?: unknown } | null;
    if (j && "result" in j && j.result !== undefined) return j.result;
    last = j?.error;
  }
  throw new Error(`rpc ${method} failed: ${JSON.stringify(last)?.slice(0, 160)}`);
}

/**
 * The signer's connection (executor.connection) uses Helius until the shared client has SEEN "max usage reached"; a
 * fresh process hasn't, so its first send dies on an exhausted plan. Probe once an hour and flag it up front.
 */
let probedAt = 0;
async function ensureRpc() {
  if (Date.now() - probedAt < 3600_000 || !process.env.HELIUS_API_KEY || process.env.SOLANA_RPC_URL) return;
  probedAt = Date.now();
  const r = await fetch(`https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [] }), signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const body = r ? await r.text().catch(() => "") : "";
  if (!r?.ok || /max usage/i.test(body)) shared.exhaustedUntil = Date.now() + 3600_000;
}

/** A send that dies on the exhausted Helius plan BEFORE anything is signed (fetching the blockhash) flips to the
 *  public RPC now and retries once; waiting for the hourly probe left baton past its stop for 30+ min (30 Sep). */
async function sendSafe(build: () => ReturnType<typeof swapTokenToSol>, kp: ReturnType<typeof bot>, mint: string) {
  try {
    return await sendTx(await build(), kp, null, [mint]);
  } catch (e) {
    const m = (e as Error).message;
    if (!/recent blockhash/i.test(m) || !/max usage|429/i.test(m)) throw e;
    shared.exhaustedUntil = Date.now() + 3600_000;
    return await sendTx(await build(), kp, null, [mint]);
  }
}

function bot() {
  const kp = loadKeypair();
  if (!kp) throw new Error("no bot keypair (DEXTER_BOT_KEY / DEXTER_BOT_KEYFILE)");
  return kp;
}
export const solBalance = async () => (await rpc<{ value: number }>("getBalance", [bot().publicKey.toBase58(), { commitment: "confirmed" }])).value / 1e9;
export async function tokenRaw(mint: string): Promise<bigint> {
  const r = await rpc<{ value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] }>("getTokenAccountsByOwner", [bot().publicKey.toBase58(), { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  return r.value.reduce((a, x) => a + BigInt(x.account.data.parsed.info.tokenAmount.amount), 0n);
}
const settle = () => new Promise((r) => setTimeout(r, 2_500)); // let "confirmed" balances catch up with the signature

/** Buy `lamports` of SOL worth of `mint`. Returns what the chain says we spent and received. */
export async function liveBuy(mint: string, lamports: bigint) {
  await ensureRpc();
  const kp = bot();
  const [sol0, tok0] = await Promise.all([solBalance(), tokenRaw(mint)]);
  const sig = await sendSafe(() => swapSolToToken(mint, lamports.toString(), kp.publicKey, BUY_SLIPPAGE_BPS), kp, mint);
  await settle();
  const [sol1, tok1] = await Promise.all([solBalance(), tokenRaw(mint)]);
  if (tok1 <= tok0) throw new Error(`buy ${sig} confirmed but no ${mint} arrived`);
  return { sig, tokenRaw: tok1 - tok0, solSpent: sol0 - sol1 };
}

/** Sell `raw` base units of `mint`. Returns the SOL the wallet actually gained (net of fees). */
export async function liveSell(mint: string, raw: bigint) {
  await ensureRpc();
  const kp = bot();
  const have = await tokenRaw(mint);
  const amount = raw > have ? have : raw; // never sell more than the wallet holds (transfer fees, rounding)
  if (amount <= 0n) return { sig: null, solGot: 0, sold: 0n };
  const sol0 = await solBalance();
  const sig = await sendSafe(() => swapTokenToSol(mint, amount.toString(), kp.publicKey, SLIPPAGE_BPS), kp, mint);
  await settle();
  return { sig, solGot: (await solBalance()) - sol0, sold: amount };
}

/**
 * RENT SWEEP (Pedro, 1 Oct: "claim the rent and set this up automatically"). Every token account the bot no longer
 * trades holds ~0.002 SOL of rent: empty ones are closed, dust worth less than `burnBelowSol` (less than the rent it
 * locks) is burned and closed, anything worth more is left alone. Mints in `keep` (open positions) are never touched.
 * Rent goes back to the bot; guard.ts re-checks every instruction (burn/close only, rent to the bot).
 */
export async function sweepAccounts(keep: Set<string>, value: (mint: string, raw: bigint) => Promise<number | null>, burnBelowSol = 0.002) {
  await ensureRpc();
  const kp = bot();
  const { Transaction, PublicKey } = require("@solana/web3.js") as typeof import("@solana/web3.js");
  const spl = require("@solana/spl-token") as typeof import("@solana/spl-token");
  type Acct = { pubkey: string; mint: string; amount: bigint; lamports: number; program: string };
  const accts: Acct[] = [];
  for (const program of [PROGRAMS.TOKEN, PROGRAMS.TOKEN_2022]) {
    const r = await rpc<{ value: { pubkey: string; account: { lamports: number; data: { parsed: { info: { mint: string; tokenAmount: { amount: string } } } } } }[] }>("getTokenAccountsByOwner", [kp.publicKey.toBase58(), { programId: program }, { encoding: "jsonParsed", commitment: "confirmed" }]);
    for (const a of r.value) accts.push({ pubkey: a.pubkey, mint: a.account.data.parsed.info.mint, amount: BigInt(a.account.data.parsed.info.tokenAmount.amount), lamports: a.account.lamports, program });
  }
  const todo: (Acct & { burn: boolean })[] = [];
  const kept: { mint: string; sol: number | null }[] = [];
  for (const a of accts.filter((x) => !keep.has(x.mint))) {
    if (a.amount === 0n) todo.push({ ...a, burn: false });
    else {
      const v = await value(a.mint, a.amount);
      if (v !== null && v < burnBelowSol) todo.push({ ...a, burn: true });
      else kept.push({ mint: a.mint, sol: v });
    }
  }
  const done: { sig: string; accounts: number; burned: number; rent: number }[] = [];
  const failed: string[] = [];
  const refunds: Record<string, number> = {}; // mint -> rent back (SOL), so the trader can credit the coin's trade
  const send1 = async (batch: typeof todo) => {
    const tx = new Transaction();
    for (const a of batch) {
      const acct = new PublicKey(a.pubkey), prog = new PublicKey(a.program);
      if (a.burn) tx.add(spl.createBurnInstruction(acct, new PublicKey(a.mint), kp.publicKey, a.amount, [], prog));
      tx.add(spl.createCloseAccountInstruction(acct, kp.publicKey, kp.publicKey, [], prog));
    }
    const sig = await sendTx({ what: `rent_sweep_${batch.length}`, tx, signers: [], guard: { instructions: tx.instructions.length, programs: [...new Set(batch.map((a) => a.program))] }, detail: { accounts: batch.map((a) => a.pubkey) } }, kp, null, batch.map((a) => a.mint));
    done.push({ sig, accounts: batch.length, burned: batch.filter((a) => a.burn).length, rent: batch.reduce((s, a) => s + a.lamports, 0) / 1e9 });
    for (const a of batch) refunds[a.mint] = (refunds[a.mint] ?? 0) + a.lamports / 1e9;
  };
  for (let i = 0; i < todo.length; i += 8) {
    const batch = todo.slice(i, i + 8);
    try {
      await send1(batch);
    } catch {
      // one bad account (e.g. Token-2022 with withheld fees) fails the batch: retry them one by one
      for (const a of batch) await send1([a]).catch((e: Error) => failed.push(`${a.mint.slice(0, 8)}: ${e.message.slice(0, 80)}`));
    }
  }
  return { closed: done.reduce((s, d) => s + d.accounts, 0), burned: done.reduce((s, d) => s + d.burned, 0), rentSol: +done.reduce((s, d) => s + d.rent, 0).toFixed(6), sigs: done.map((d) => d.sig), kept, failed, refunds };
}
