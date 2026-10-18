import type { KV } from "../cache";
import type { ScoringConfig } from "../scoring.config";
import type { EntryRead, HolderEntry } from "./holder-entry";
import { TRANSFER_TOPIC, blockAtTimestamp, blockscoutHolders, evmChain, getBlock, rpc, type EvmChain, type EvmHolder } from "./evm";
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

interface FirstIn {
  block: number;
  from: string;
}

async function firstTransferIn(chain: EvmChain, token: string, holder: string, fromBlock: number, cache: KV): Promise<FirstIn | null> {
  const key = `evmentry:${chain.id}:${token.toLowerCase()}:${holder.toLowerCase()}`;
  const hit = await cache.get<{ v: FirstIn | null }>(key);
  if (hit) return hit.v;
  const latest = await getBlock(chain, "latest");
  if (!latest) return null;
  // Oldest window first: the first one with a log holds the entry.
  for (let lo = fromBlock; lo <= latest.number; lo += MAX_SPAN_BLOCKS + 1) {
    const hi = Math.min(latest.number, lo + MAX_SPAN_BLOCKS);
    const logs = await rpc<Array<{ blockNumber: string; logIndex: string; topics: string[] }>>(chain, "eth_getLogs", [
      { address: token, topics: [TRANSFER_TOPIC, null, pad(holder)], fromBlock: "0x" + lo.toString(16), toBlock: "0x" + hi.toString(16) },
    ]);
    if (logs == null) return null; // unreadable, not "never received"
    if (logs.length) {
      const first = [...logs].sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex))[0];
      const v = { block: Number(first.blockNumber), from: topicAddr(first.topics[1]) };
      await cache.set(key, { v }); // a first acquisition never changes
      return v;
    }
  }
  return null;
}

/**
 * Entry read for an EVM coin's top wallets (infra already dropped by the caller). `launchMs` from pump.fun.
 * Mirrors readHolderEntries' cohort rules: sniper / launch window from cfg, routed = transfer from a wallet.
 */
export async function readEvmHolderEntries(
  chain: EvmChain,
  token: string,
  holders: Array<{ wallet: string; pct_supply: number }>,
  launchMs: number | null,
  cfg: ScoringConfig,
  cache: KV,
): Promise<EntryRead | null> {
  if (!holders.length) return null;
  const launchT = launchMs ? Math.floor(launchMs / 1000) : null;
  const fromBlock = launchT ? await blockAtTimestamp(chain, launchT - LAUNCH_SLACK_S) : null;
  if (fromBlock == null) return null;
  const top = holders.slice(0, cfg.coin.entryHolders);
  const firsts = await pool(top, PARALLEL, (h) => firstTransferIn(chain, token, h.wallet, fromBlock, cache).catch(() => null));
  const senders = await evmContracts(chain, [...new Set(firsts.filter((f): f is FirstIn => !!f).map((f) => f.from))], cache);
  const times = new Map<number, number>();
  await pool([...new Set(firsts.filter((f): f is FirstIn => !!f).map((f) => f.block))], PARALLEL, async (b) => {
    const blk = await getBlock(chain, "0x" + b.toString(16));
    if (blk) times.set(b, blk.timestamp);
  });

  const ZERO = "0x0000000000000000000000000000000000000000";
  const entries: HolderEntry[] = top.map((h, i) => {
    const f = firsts[i];
    const t = f ? (times.get(f.block) ?? null) : null;
    const bought = !!f && (senders.has(f.from) || f.from === ZERO);
    return {
      wallet: h.wallet,
      pct_supply: h.pct_supply,
      entry_t: t,
      via: !f ? "unknown" : bought ? "buy" : "transfer",
      from: f && !bought ? f.from : null,
      after_launch_s: t != null && launchT != null ? Math.max(0, t - launchT) : null,
      fresh_at_entry: false,
    };
  });

  const sum = (p: (e: HolderEntry) => boolean) => entries.filter(p).reduce((s, e) => s + e.pct_supply, 0);
  const routed = (e: HolderEntry) => e.via === "transfer" && !!e.from;
  const inWindow = (e: HolderEntry) => e.after_launch_s !== null && e.after_launch_s <= cfg.coin.entryLaunchWindowSeconds;
  const sniper = (e: HolderEntry) => e.after_launch_s !== null && e.after_launch_s <= cfg.coin.entrySniperSeconds;
  const byRouter = new Map<string, string[]>();
  for (const e of entries) if (routed(e)) byRouter.set(e.from!, [...(byRouter.get(e.from!) ?? []), e.wallet]);
  const pctOf = new Map(entries.map((e) => [e.wallet, e.pct_supply]));
  const cohort = entries.filter((e) => sniper(e) || routed(e));
  return {
    entries,
    launch_t: launchT,
    launch_window_pct: sum(inWindow),
    sniper_pct: sum(sniper),
    fresh_at_entry_pct: 0,
    routed_pct: sum(routed),
    routers: [...byRouter]
      .map(([from, members]) => ({ from, members, pct_total: members.reduce((s, w) => s + (pctOf.get(w) ?? 0), 0) }))
      .sort((a, b) => b.pct_total - a.pct_total),
    cohort_pct: cohort.reduce((s, e) => s + e.pct_supply, 0),
    cohort_count: cohort.length,
  };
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
