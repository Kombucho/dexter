import type { KV } from "../cache";
import { isSafeProxy } from "./project-wallets";
import type { ScoringConfig } from "../scoring.config";
import { entryCohort, type EntryRead, type HolderEntry } from "./holder-entry";
import type { HolderCluster } from "./holder-clusters";
import { TRANSFER_TOPIC, blockAtTimestamp, blockscoutGet, blockscoutHolders, evmChain, getBlock, rpc, type EvmChain, type EvmHolder } from "./evm";
import { pumpFunEvmCoin } from "./pumpfun";

/**
 * The Solana holder tools, on an EVM coin. Two reads the Solana engine gets from its account model:
 *
 *  - infra: which top "holders" are contracts (pools, the v4 PoolManager, routers, the launchpad). Solana drops any
 *    owner that isn't a plain wallet; here that's any address with code. EMPIREX (Robinhood, 17 Oct 2026): the top
 *    three "holders" at 8.2%, 6.8% and 4.5% were all contracts.
 *  - entry: each top wallet's first incoming Transfer of the coin: when, and from whom. From a contract (a pool or
 *    the curve) = a buy; from another wallet = routed in by transfer. One getLogs per holder, filtered by the
 *    recipient topic, from just before launch (the RPC caps a query at 10M blocks, ~11 days of Robinhood).
 *
 * The result is the same EntryRead the Solana lens builds, so the insider-shaped, first-hour and entry-cap tools
 * run unchanged. Fresh-at-entry stays false: the free RPC keeps no historical nonce to tell a throwaway wallet.
 */

const pad = (addr: string) => "0x" + addr.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const topicAddr = (t: string) => "0x" + t.slice(-40).toLowerCase();
/** Query from this many seconds before the estimated launch block: the estimate can land a few blocks late. */
const LAUNCH_SLACK_S = 600;
/** A getLogs range the RPC accepts in one go (Robinhood: 10M blocks). */
const MAX_SPAN_BLOCKS = 9_900_000;
const PARALLEL = 4;

async function pool<T, R>(items: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await f(items[k]);
      }
    }),
  );
  return out;
}

/**
 * Code this small is a wallet, not infra: EIP-7702 delegated accounts (0xef0100 + address, 23 bytes) and
 * minimal-proxy smart accounts (EIP-1167 style, 45-82 bytes). On EMPIREX they held 14% of supply in identical
 * 0.87% and 1.00% bags; the pools and routers above them run 2-24 KB.
 */
const WALLET_CODE_MAX_BYTES = 200;

/** Infra among `addrs`: addresses with real contract code (pools, PoolManager, routers, launchpad). Cached forever. */
export async function evmContracts(chain: EvmChain, addrs: string[], cache: KV): Promise<Set<string>> {
  const out = new Set<string>();
  await pool(addrs, PARALLEL, async (a) => {
    const key = `evmcodelen:${chain.id}:${a.toLowerCase()}`;
    const hit = await cache.get<{ n: number }>(key);
    const n = hit ? hit.n : await rpc<string>(chain, "eth_getCode", [a, "latest"]).then((code) => (code == null ? null : (code.length - 2) / 2));
    if (n == null) return;
    if (!hit) await cache.set(key, { n });
    if (n > WALLET_CODE_MAX_BYTES) out.add(a.toLowerCase());
  });
  return out;
}

/** Gnosis Safe proxies among `addrs` (team or DAO multisigs). Code is read once per address and cached forever. */
export async function evmSafes(chain: EvmChain, addrs: string[], cache: KV): Promise<Set<string>> {
  const out = new Set<string>();
  await pool(addrs, PARALLEL, async (a) => {
    const key = `evmsafe1:${chain.id}:${a.toLowerCase()}`;
    const hit = await cache.get<{ safe: boolean }>(key);
    const safe = hit ? hit.safe : await rpc<string>(chain, "eth_getCode", [a, "latest"]).then((code) => (code == null ? null : isSafeProxy(code)));
    if (safe == null) return;
    if (!hit) await cache.set(key, { safe });
    if (safe) out.add(a.toLowerCase());
  });
  return out;
}

interface FirstIn {
  block: number;
  from: string;
  tx: string;
}

async function firstTransferIn(chain: EvmChain, token: string, holder: string, fromBlock: number, cache: KV): Promise<FirstIn | null> {
  // v2: v1 started at pump's launch time, so a bag sent before it (PORKU's pre-launch spray) was never found, and a
  // later transfer was cached as the "first". v2 starts at the token's creation block and records the tx.
  const key = `evmentry2:${chain.id}:${token.toLowerCase()}:${holder.toLowerCase()}`;
  const hit = await cache.get<{ v: FirstIn | null }>(key);
  if (hit) return hit.v;
  // Blockscout's token-transfer index first: the wallet's oldest transfer of this coin in one call (its first can only
  // be incoming). The log sweep below is 9+ getLogs per wallet on an 80M-block coin and the RPC 429s most of them.
  if (chain.blockscout) {
    type Tt = { from: string; to: string; hash: string; blockNumber: string };
    const res = await blockscoutGet<{ status?: string; result?: Tt[] | null }>(
      chain.blockscout,
      `/api?module=account&action=tokentx&address=${holder}&contractaddress=${token}&sort=asc&page=1&offset=1`,
    );
    const first = res?.status === "1" ? res.result?.[0] : undefined;
    if (first && first.to?.toLowerCase() === holder.toLowerCase()) {
      const v = { block: Number(first.blockNumber), from: first.from.toLowerCase(), tx: first.hash.toLowerCase() };
      await cache.set(key, { v });
      return v;
    }
  }
  const latest = await getBlock(chain, "latest");
  if (!latest) return null;
  // Oldest window first: the first one with a log holds the entry.
  for (let lo = fromBlock; lo <= latest.number; lo += MAX_SPAN_BLOCKS + 1) {
    const hi = Math.min(latest.number, lo + MAX_SPAN_BLOCKS);
    const logs = await rpc<Array<{ blockNumber: string; logIndex: string; transactionHash: string; topics: string[] }>>(chain, "eth_getLogs", [
      { address: token, topics: [TRANSFER_TOPIC, null, pad(holder)], fromBlock: "0x" + lo.toString(16), toBlock: "0x" + hi.toString(16) },
    ]);
    if (logs == null) return null; // unreadable, not "never received"
    if (logs.length) {
      const first = [...logs].sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex))[0];
      const v = { block: Number(first.blockNumber), from: topicAddr(first.topics[1]), tx: first.transactionHash.toLowerCase() };
      await cache.set(key, { v }); // a first acquisition never changes
      return v;
    }
  }
  return null;
}

/** The token contract's creation: block and deployer (Blockscout). Null off Blockscout chains. Cached forever. */
export async function evmContractCreation(chain: EvmChain, token: string, cache: KV): Promise<{ block: number; creator: string } | null> {
  if (!chain.blockscout) return null;
  const key = `evmcreation:${chain.id}:${token.toLowerCase()}`;
  const hit = await cache.get<{ v: { block: number; creator: string } }>(key);
  if (hit) return hit.v;
  const res = await blockscoutGet<{ result?: Array<{ blockNumber?: string; contractCreator?: string }> | null }>(
    chain.blockscout,
    `/api?module=contract&action=getcontractcreation&contractaddresses=${token}`,
  );
  const r = res?.result?.[0];
  if (!r?.blockNumber || !r.contractCreator) return null;
  const v = { block: Number(r.blockNumber), creator: r.contractCreator.toLowerCase() };
  await cache.set(key, { v });
  return v;
}

/**
 * A wallet's birth, the EVM side of Solana's first-signature read: when it first did anything, and who first sent
 * it native gas (the "funded by"). `funder_nonce` is the funder's own nonce at that send, a free throughput gauge: an
 * exchange or bridge hot wallet is tens of thousands deep, an insider purse is not. `quiet` = the wallet has never
 * sent or received a transaction of its own (token transfers don't count): it exists only to hold what it was sent.
 */
export interface WalletBirth {
  first_t: number | null;
  funder: string | null;
  funder_nonce: number | null;
  quiet: boolean;
}

/** A funder or sender this deep in its own history is a service (exchange, bridge, relayer), never an insider purse. */
const SERVICE_FUNDER_NONCE = 1000;

/** A wallet's nonce now; 0 when unreadable (reads as not-a-service, the old behaviour). A day's cache. */
async function evmNonce(chain: EvmChain, addr: string, cache: KV): Promise<number> {
  const key = `evmnonce:${chain.id}:${addr.toLowerCase()}`;
  const hit = await cache.get<{ n: number }>(key);
  if (hit) return hit.n;
  const hex = await rpc<string>(chain, "eth_getTransactionCount", [addr, "latest"]).catch(() => null);
  if (hex == null) return 0;
  const n = Number(hex);
  await cache.set(key, { n }, 86400);
  return n;
}
const BIRTH_PAGE = 25;

export async function evmWalletBirth(chain: EvmChain, wallet: string, cache: KV): Promise<WalletBirth | null> {
  if (!chain.blockscout) return null;
  const key = `evmbirth:${chain.id}:${wallet.toLowerCase()}`;
  const hit = await cache.get<{ v: WalletBirth }>(key);
  if (hit) return hit.v;
  type Tx = { from: string; to: string; value: string; timeStamp: string; nonce: string };
  const res = await blockscoutGet<{ status?: string; message?: string; result?: Tx[] | null }>(
    chain.blockscout,
    `/api?module=account&action=txlist&address=${wallet}&sort=asc&page=1&offset=${BIRTH_PAGE}`,
  );
  if (!res || (res.status !== "1" && !/no transactions/i.test(res.message ?? ""))) return null;
  const txs = res.result ?? [];
  const w = wallet.toLowerCase();
  const fund = txs.find((t) => t.to?.toLowerCase() === w && t.from?.toLowerCase() !== w && BigInt(t.value || "0") > 0n);
  const v: WalletBirth = {
    first_t: txs.length ? Number(txs[0].timeStamp) : null,
    funder: fund ? fund.from.toLowerCase() : null,
    funder_nonce: fund ? Number(fund.nonce) : null,
    quiet: txs.length === 0,
  };
  // A birth never changes once the wallet has one; a quiet wallet may still wake, so it's re-read after a day.
  await cache.set(key, { v }, v.quiet ? 86400 : undefined);
  return v;
}

export async function evmWalletBirths(chain: EvmChain, wallets: string[], cache: KV): Promise<Map<string, WalletBirth>> {
  const out = new Map<string, WalletBirth>();
  await pool(wallets, PARALLEL, async (w) => {
    const b = await evmWalletBirth(chain, w, cache).catch(() => null);
    if (b) out.set(w.toLowerCase(), b);
  });
  return out;
}

/**
 * Holder clusters on EVM: top wallets whose first gas came from one purse, of any age, the same bubble-map read the
 * Solana lens makes. Service funders (deep nonce) are dropped, so a shared exchange withdrawal never clusters.
 */
export function evmHolderClusters(holders: Array<{ wallet: string; pct_supply: number }>, births: Map<string, WalletBirth>): HolderCluster[] {
  const by = new Map<string, Array<{ wallet: string; pct_supply: number }>>();
  for (const h of holders) {
    const b = births.get(h.wallet.toLowerCase());
    if (!b?.funder || b.funder_nonce == null || b.funder_nonce >= SERVICE_FUNDER_NONCE) continue;
    by.set(b.funder, [...(by.get(b.funder) ?? []), h]);
  }
  return [...by]
    .filter(([, m]) => m.length >= 2)
    .map(([funder, m]) => ({
      funder,
      members: m.map((h) => h.wallet),
      member_count: m.length,
      pct_total: m.reduce((s, h) => s + h.pct_supply, 0),
      funder_balance_sol: null,
    }))
    .sort((a, b) => b.pct_total - a.pct_total);
}

/** Top wallets that received in ONE transaction this many at a time were sent their bags by a script, not buying. */
const SAME_TX_MIN = 3;
/** A transaction moving the coin to this many distinct wallets is a spray (a swap touches 1-3). */
const SPRAY_MIN = 5;

/** Who ran a transaction and how many distinct wallets it sent this coin to. Cached forever. */
async function txSpread(chain: EvmChain, token: string, tx: string, cache: KV): Promise<{ from: string; recipients: number } | null> {
  const key = `evmspread:${chain.id}:${tx}`;
  const hit = await cache.get<{ v: { from: string; recipients: number } }>(key);
  if (hit) return hit.v;
  const r = await rpc<{ from: string; logs: Array<{ address: string; topics: string[] }> }>(chain, "eth_getTransactionReceipt", [tx]);
  if (!r?.from) return null;
  const t = token.toLowerCase();
  const to = new Set(r.logs.filter((l) => l.address.toLowerCase() === t && l.topics[0] === TRANSFER_TOPIC && l.topics[2]).map((l) => topicAddr(l.topics[2])));
  const v = { from: r.from.toLowerCase(), recipients: to.size };
  await cache.set(key, { v });
  return v;
}

export interface EvmEntryRead {
  read: EntryRead;
  /** Groups of top wallets that bought in the same block (≥ SAME_TX_MIN): a bundled buy. */
  same_block_buys: string[][];
}

/**
 * Entry read for an EVM coin's top wallets (infra already dropped by the caller). `launchMs` from pump.fun; the log
 * sweep starts at `fromBlock` when given (the token's creation), else just before the launch. A bag counts as bought
 * only when a contract sent it AND that transaction didn't hand the same coin to ≥3 top wallets at once: a disperse
 * contract is code too, and PORKU's deployer sprayed 100 wallets through one. Those are routed in from the
 * transaction's sender. `births` (optional) mark wallets born to buy.
 */
export async function readEvmHolderEntries(
  chain: EvmChain,
  token: string,
  holders: Array<{ wallet: string; pct_supply: number }>,
  launchMs: number | null,
  cfg: ScoringConfig,
  cache: KV,
  opts: { fromBlock?: number | null; births?: Map<string, WalletBirth> } = {},
): Promise<EvmEntryRead | null> {
  if (!holders.length) return null;
  const launchT = launchMs ? Math.floor(launchMs / 1000) : null;
  const fromBlock = opts.fromBlock ?? (launchT ? await blockAtTimestamp(chain, launchT - LAUNCH_SLACK_S) : null);
  if (fromBlock == null) return null;
  const top = holders.slice(0, cfg.coin.entryHolders);
  const firsts = await pool(top, PARALLEL, (h) => firstTransferIn(chain, token, h.wallet, fromBlock, cache).catch(() => null));
  const found = firsts.filter((f): f is FirstIn => !!f);
  const senders = await evmContracts(chain, [...new Set(found.map((f) => f.from))], cache);
  const times = new Map<number, number>();
  await pool([...new Set(found.map((f) => f.block))], PARALLEL, async (b) => {
    const blk = await getBlock(chain, "0x" + b.toString(16));
    if (blk) times.set(b, blk.timestamp);
  });
  // One transaction handing the coin to many wallets is a distribution, whoever the token sender: a disperse contract
  // has code like a pool does. Every contract-sent entry's receipt is read (cached forever): ≥ SPRAY_MIN recipients of
  // this coin in it, or ≥ SAME_TX_MIN of the top wallets, and the EOA that ran it is the router.
  const perTx = new Map<string, number>();
  for (const f of found) perTx.set(f.tx, (perTx.get(f.tx) ?? 0) + 1);
  const sprayer = new Map<string, string>();
  const viaContract = [...new Set(found.filter((f) => senders.has(f.from) || (perTx.get(f.tx) ?? 0) >= SAME_TX_MIN).map((f) => f.tx))];
  await pool(viaContract, PARALLEL, async (tx) => {
    const r = await txSpread(chain, token, tx, cache).catch(() => null);
    if (r && (r.recipients >= SPRAY_MIN || (perTx.get(tx) ?? 0) >= SAME_TX_MIN)) sprayer.set(tx, r.from);
  });

  // A token transfer out of an exchange or bridge is a withdrawal, not routing: the Solana gate, by throughput. A wallet
  // sender this deep in its own nonce is a service (CASHCAT's routers at 1,063-22,748).
  // Same for a spray: an exchange batches withdrawals through a disperse contract (WALLET: a 1,965-nonce wallet).
  const walletSenders = [
    ...new Set([...found.filter((f) => !senders.has(f.from) && !sprayer.has(f.tx)).map((f) => f.from), ...sprayer.values()]),
  ];
  const service = new Set<string>();
  await pool(walletSenders, PARALLEL, async (a) => {
    if ((await evmNonce(chain, a, cache)) >= SERVICE_FUNDER_NONCE) service.add(a);
  });
  for (const [tx, from] of sprayer) if (service.has(from)) sprayer.delete(tx);

  const ZERO = "0x0000000000000000000000000000000000000000";
  const entries: HolderEntry[] = top.map((h, i) => {
    const f = firsts[i];
    const t = f ? (times.get(f.block) ?? null) : null;
    const sprayedBy = f ? sprayer.get(f.tx) : undefined;
    const bought = !!f && !sprayedBy && (senders.has(f.from) || f.from === ZERO || service.has(f.from));
    const b = opts.births?.get(h.wallet.toLowerCase());
    // Born to buy: first activity within the fresh window before entry, or no activity of its own at all.
    const fresh = !!b && t != null && (b.quiet || (b.first_t != null && t - b.first_t <= cfg.coin.entryFreshSeconds));
    return {
      wallet: h.wallet,
      pct_supply: h.pct_supply,
      entry_t: t,
      via: !f ? "unknown" : bought ? "buy" : "transfer",
      from: !f || bought ? null : (sprayedBy ?? f.from),
      after_launch_s: t != null && launchT != null ? Math.max(0, t - launchT) : null,
      fresh_at_entry: fresh,
    };
  });

  const sum = (p: (e: HolderEntry) => boolean) => entries.filter(p).reduce((s, e) => s + e.pct_supply, 0);
  const routed = (e: HolderEntry) => e.via === "transfer" && !!e.from;
  const inWindow = (e: HolderEntry) => e.after_launch_s !== null && e.after_launch_s <= cfg.coin.entryLaunchWindowSeconds;
  // A sniper bought: a bag handed over before trading opened is routed, not sniped.
  const sniper = (e: HolderEntry) => e.via === "buy" && e.after_launch_s !== null && e.after_launch_s <= cfg.coin.entrySniperSeconds;
  const byRouter = new Map<string, string[]>();
  for (const e of entries) if (routed(e)) byRouter.set(e.from!, [...(byRouter.get(e.from!) ?? []), e.wallet]);
  const pctOf = new Map(entries.map((e) => [e.wallet, e.pct_supply]));
  const read: EntryRead = {
    entries,
    launch_t: launchT,
    launch_window_pct: sum(inWindow),
    sniper_pct: sum(sniper),
    fresh_at_entry_pct: sum((e) => e.fresh_at_entry),
    routed_pct: sum(routed),
    routers: [...byRouter]
      .map(([from, members]) => ({ from, members, pct_total: members.reduce((s, w) => s + (pctOf.get(w) ?? 0), 0) }))
      .sort((a, b) => b.pct_total - a.pct_total),
    cohort_pct: 0,
    cohort_count: 0,
  };
  const c = entryCohort(read, cfg.coin);
  read.cohort_pct = c.cohort_pct;
  read.cohort_count = c.cohort_count;

  const byBlock = new Map<number, string[]>();
  top.forEach((h, i) => {
    const f = firsts[i];
    if (f && entries[i].via === "buy") byBlock.set(f.block, [...(byBlock.get(f.block) ?? []), h.wallet]);
  });
  return { read, same_block_buys: [...byBlock.values()].filter((g) => g.length >= SAME_TX_MIN) };
}

/** The EVM book as the Solana holder list: contracts become infra, everyone else a wallet. */
export function evmCoinHolders(book: EvmHolder[], contracts: Set<string>) {
  return book.map((h) => ({
    wallet: h.address.toLowerCase(),
    pct_supply: h.pct,
    kind: contracts.has(h.address.toLowerCase()) ? ("lp_or_infra" as const) : ("wallet" as const),
    handle: null,
    verified: false,
    source_url: null,
    grade: null,
    title: null,
    wallet_age_days: null,
    funder: null,
    funded_sol: null,
    bundle_id: null,
  }));
}

/**
 * A light EVM holder snapshot for the hourly cron: the chain's indexed book (Blockscout, a couple of calls, no log
 * sweep), contracts dropped, top 30 wallets as [wallet, pct]. Plus the holder count and launch time pump.fun
 * gives, for the timeline. Null on a chain with no index or an unreadable book.
 */
export async function evmBookSnapshot(
  mint: string,
  cache: KV,
): Promise<{ pairs: Array<[string, number]>; n: number | null; launch_t: number | null } | null> {
  const coin = await pumpFunEvmCoin(mint, cache).catch(() => null);
  if (!coin?.chain_id) return null;
  const chain = evmChain(coin.chain_id);
  const book = await blockscoutHolders(chain, mint, { poolAddress: coin.pool_address }).catch(() => null);
  if (!book?.holders.length) return null;
  const head = book.holders.slice(0, 50);
  const contracts = await evmContracts(chain, head.map((h) => h.address), cache);
  const pairs = head
    .filter((h) => !contracts.has(h.address.toLowerCase()))
    .slice(0, 30)
    .map((h) => [h.address.toLowerCase(), Math.round(h.pct * 100) / 100] as [string, number]);
  return { pairs, n: book.holder_count, launch_t: coin.created_ms ? Math.floor(coin.created_ms / 1000) : null };
}
