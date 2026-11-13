import { address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import type { KV } from "./cache";
import { db } from "./db";
import type { WalletTrade } from "./engine/exit";
import { budgetUntil, withBudget } from "./http";
import { swapOf } from "./sources/onchain-trades";
import { extractWalletDelta, type RpcTransaction, type SignatureInfo, type SolanaRpc } from "./sources/solana";

/**
 * Linked wallets: the caller's other hands, by money rather than by pattern. A caller who keeps their main wallet
 * clean and sells into their own call from a second wallet still has to fund that wallet, and a SOL transfer is on
 * the chain for good. So a call counts as sold into you when the caller sold into it, or when a wallet the caller
 * sent SOL to bought before the call and sold into its buyers.
 *
 * Linked: the caller signed a plain transfer (no coin moved) that paid the wallet MIN_SEND_SOL or more, read from the
 * caller's own history (`wsends:<wallet>`, durable, walked like the trade log), or Karma's stored funding facts say
 * the caller first funded it. Then, per linked wallet and called coin, the wallet's token account for that coin
 * (derived, so a closed account still has its history) says what it did there (`lcoin:<wallet>`, durable).
 */

const MIN_SEND_SOL = 0.1;
/** The linked wallets read per caller, most SOL sent first. */
const MAX_LINKED = 6;
const PAGE = 1000;
/** Transactions read between clock checks: small, so a throttled RPC can't hold the walk far past its deadline. */
const SLICE = 25;
const SYSTEM = "11111111111111111111111111111111";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9ss623VQ5DA";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

export interface LinkedWallet {
  wallet: string;
  /** "sent": the caller paid it (tx is the first payment); "funded": stored facts say the caller first funded it. */
  how: "sent" | "funded";
  sol: number;
  tx: string | null;
  at: number | null;
}

interface SendLog {
  v: 1;
  sends: Record<string, { sol: number; at: number; tx: string }>;
  newest_sig: string | null;
  oldest_sig: string | null;
  reach: number;
  done: boolean;
}

let rpcP: Promise<SolanaRpc> | null = null;
const rpc = () => (rpcP ??= import("./registry").then((m) => m.serverRpc));

const getTx = (r: SolanaRpc, sig: string) =>
  r.call<RpcTransaction | null>("getTransaction", [sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "finalized" }]).catch(() => null);

/** Who a plain transfer signed by `wallet` paid: every other account that gained MIN_SEND_SOL or more. */
export function sendsOf(tx: RpcTransaction, wallet: string): Array<{ to: string; sol: number }> {
  const d = extractWalletDelta(tx, wallet);
  if (!d?.signer || d.solDelta > -MIN_SEND_SOL || Object.values(d.tokenDeltas).some((q) => q !== 0)) return [];
  const meta = tx.meta!;
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  if (meta.loadedAddresses && keys.length < meta.preBalances.length) keys.push(...meta.loadedAddresses.writable, ...meta.loadedAddresses.readonly);
  const out: Array<{ to: string; sol: number }> = [];
  for (const [i, k] of keys.entries()) {
    const sol = (meta.postBalances[i] - meta.preBalances[i]) / 1e9;
    if (k !== wallet && k !== SYSTEM && sol >= MIN_SEND_SOL) out.push({ to: k, sol });
  }
  return out;
}

/** The caller's sends since `since`, newest first, walked back until `deadline` and resumed on the next look. */
async function sendLog(wallet: string, since: number, cache: KV, deadline: number): Promise<SendLog> {
  const r = await rpc();
  const key = `wsends:${wallet}`;
  let log = (await cache.get<SendLog>(key)) ?? null;
  if (log?.v !== 1) log = null;
  // Transactions the trade log already read are swaps, never plain transfers: skip them.
  const trades = new Set(((await cache.get<{ trades?: Array<{ tx: string }> }>(`wtrades:${wallet}`))?.trades ?? []).map((t) => t.tx));
  const read = async (sigs: SignatureInfo[]): Promise<number> => {
    const todo = sigs.filter((s) => !s.err && !trades.has(s.signature));
    const txs = await Promise.all(todo.map((s) => getTx(r, s.signature)));
    if (txs.some((t) => t === null)) return -1;
    for (const tx of txs) {
      for (const s of sendsOf(tx!, wallet)) {
        const prev = log!.sends[s.to];
        log!.sends[s.to] = prev ? { ...prev, sol: prev.sol + s.sol, ...(tx!.blockTime! < prev.at ? { at: tx!.blockTime!, tx: tx!.transaction.signatures[0] } : {}) } : { sol: s.sol, at: tx!.blockTime ?? 0, tx: tx!.transaction.signatures[0] };
      }
    }
    return todo.length;
  };

  if (log?.newest_sig) {
    const fresh = await r.call<SignatureInfo[]>("getSignaturesForAddress", [wallet, { until: log.newest_sig, limit: PAGE }]).catch(() => null);
    if (fresh && fresh.length < PAGE && (await read(fresh)) >= 0) log.newest_sig = fresh[0]?.signature ?? log.newest_sig;
    else if (fresh) log = null;
  }
  if (!log) {
    const top = await r.call<SignatureInfo[]>("getSignaturesForAddress", [wallet, { limit: 1 }]);
    log = { v: 1, sends: {}, newest_sig: top[0]?.signature ?? null, oldest_sig: null, reach: Math.floor(Date.now() / 1000), done: !top.length };
  }
  walk: while (!log.done && log.reach >= since && Date.now() < deadline) {
    const page = await r.call<SignatureInfo[]>("getSignaturesForAddress", [wallet, { limit: PAGE, ...(log.oldest_sig ? { before: log.oldest_sig } : {}) }]).catch(() => null);
    if (!page) break;
    if (!page.length) { log.done = true; break; }
    for (let i = 0; i < page.length; i += SLICE) {
      if (Date.now() >= deadline) break walk;
      const slice = page.slice(i, i + SLICE);
      if ((await read(slice)) < 0) break walk; // a read failed: resume from here next time
      log.oldest_sig = slice.at(-1)!.signature;
      log.reach = slice.at(-1)!.blockTime ?? log.reach;
      await cache.set(key, log); // kept as it goes: a walk cut off by the hard stop loses nothing it read
      if (log.reach < since) break walk;
    }
    if (page.length < PAGE) log.done = true;
  }
  await cache.set(key, log);
  return log;
}

/** Wallets the stored funding facts say the caller first funded (any wallet Karma has looked at). */
async function fundedByStore(wallet: string): Promise<string[]> {
  const c = db();
  if (!c) return [];
  const { data } = await c.from("wallet_facts").select("key").like("key", "funder:%").eq("v->>funder", wallet).limit(50);
  return (data ?? []).map((x) => String(x.key).slice(7));
}

export async function linkedWallets(wallet: string, since: number, cache: KV, deadline: number): Promise<LinkedWallet[]> {
  const [log, funded] = await Promise.all([sendLog(wallet, since, cache, deadline), fundedByStore(wallet).catch(() => [])]);
  const out = new Map<string, LinkedWallet>();
  for (const w of funded) if (w !== wallet) out.set(w, { wallet: w, how: "funded", sol: 0, tx: null, at: null });
  for (const [w, s] of Object.entries(log.sends)) out.set(w, { wallet: w, how: out.has(w) ? "funded" : "sent", sol: s.sol, tx: s.tx, at: s.at });
  // First funded by the caller is the strongest link (the wallet exists because of them): those first, then most SOL.
  return [...out.values()].sort((a, b) => Number(b.how === "funded") - Number(a.how === "funded") || b.sol - a.sol).slice(0, MAX_LINKED);
}

type LoggedTrade = NonNullable<ReturnType<typeof swapOf>>;
interface CoinLog { v: 1; coins: Record<string, { read_at: number; trades: LoggedTrade[] }> }

const ataOf = async (owner: string, mint: string, program: string) =>
  (await getProgramDerivedAddress({ programAddress: address(ATA_PROGRAM), seeds: [getAddressEncoder().encode(address(owner)), getAddressEncoder().encode(address(program)), getAddressEncoder().encode(address(mint))] }))[0];

async function tokenPrograms(r: SolanaRpc, mints: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < mints.length; i += 100) {
    const chunk = mints.slice(i, i + 100);
    const got = await r.call<{ value: Array<{ owner: string } | null> }>("getMultipleAccounts", [chunk, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]).catch(() => null);
    got?.value.forEach((a, j) => a && out.set(chunk[j], a.owner));
  }
  return out;
}

/**
 * Each linked wallet's trades on each called coin, as WalletTrade (the caller's own trades' shape, so the same exit
 * read applies). A coin is read again until a day past its call has gone by; then it is settled for good. A pair the
 * deadline cut off is absent from the result: unknown, not clean.
 */
export async function linkedTrades(
  linked: LinkedWallet[],
  calls: Array<{ mint: string; at: number }>,
  cache: KV,
  deadline: number,
  solUsd: number | null,
): Promise<Map<string, Map<string, WalletTrade[]>>> {
  const out = new Map<string, Map<string, WalletTrade[]>>();
  if (!linked.length || !calls.length) return out;
  const r = await rpc();
  const now = Math.floor(Date.now() / 1000);
  const callAt = new Map<string, number>();
  for (const c of calls) callAt.set(c.mint, Math.max(callAt.get(c.mint) ?? 0, c.at));
  const programs = await tokenPrograms(r, [...callAt.keys()]);
  for (const l of linked) {
    const key = `lcoin:${l.wallet}`;
    const log = (await cache.get<CoinLog>(key)) ?? { v: 1, coins: {} };
    const mine = new Map<string, WalletTrade[]>();
    for (const [mint, at] of callAt) {
      const kept = log.coins[mint];
      if (!kept || kept.read_at < at + 86400) {
        if (Date.now() >= deadline) continue;
        const program = programs.get(mint);
        if (program !== TOKEN && program !== TOKEN_2022) continue;
        const ata = await ataOf(l.wallet, mint, program);
        // A side wallet's account for one coin holds a handful of trades; a bot's would hold hundreds (not one we want).
        const sigs = await r.call<SignatureInfo[]>("getSignaturesForAddress", [ata, { limit: 30 }]).catch(() => null);
        if (!sigs) continue;
        const txs = await Promise.all(sigs.filter((s) => !s.err).map((s) => getTx(r, s.signature)));
        if (txs.some((t) => t === null)) continue;
        const trades: LoggedTrade[] = [];
        for (const tx of txs) {
          const d = extractWalletDelta(tx!, l.wallet);
          const t = d && swapOf(d);
          if (t && t.m === mint) trades.push(t);
        }
        log.coins[mint] = { read_at: now, trades };
        await cache.set(key, log);
      }
      mine.set(mint, log.coins[mint].trades.map((t) => ({ mint, isBuy: t.b, timestamp: new Date(t.t * 1000).toISOString(), baseAmount: t.q, amountUsd: t.u ?? (t.s !== undefined && solUsd ? t.s * solUsd : undefined) })));
    }
    out.set(l.wallet, mine);
  }
  return out;
}

/** Both reads for one caller inside one time budget: linked wallets, then their trades on the calls. */
export async function linkedFor(
  wallet: string,
  since: number,
  calls: Array<{ mint: string; at: number }>,
  cache: KV,
  ms: number,
  solUsd: number | null,
): Promise<{ linked: LinkedWallet[]; trades: Map<string, Map<string, WalletTrade[]>> }> {
  const deadline = Math.min(Date.now() + ms, budgetUntil() - 20_000);
  const ttl = Math.max(0, deadline - Date.now());
  // The reads check the clock between slices, and backoffs inside the budget give up rather than sleep past it; the
  // hard stop is for an RPC call that hangs anyway (27 Oct: Helius spent, QuickNode capped, one caller's step took
  // 1,900 s on a 60 s budget). Whatever was read is already kept in the logs.
  let partial: { linked: LinkedWallet[]; trades: Map<string, Map<string, WalletTrade[]>> } = { linked: [], trades: new Map() };
  const run = withBudget(ttl, async () => {
    partial = { linked: await linkedWallets(wallet, since, cache, Date.now() + ttl / 2), trades: partial.trades };
    partial.trades = await linkedTrades(partial.linked, calls, cache, deadline, solUsd);
    return partial;
  }).then((r) => r.value);
  const stop = new Promise<typeof partial>((res) => setTimeout(() => res(partial), ttl + 10_000).unref?.());
  return Promise.race([run, stop]);
}
