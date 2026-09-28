import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tokenInfo } from "../feeds/gmgn";
import { rpc } from "../rpc";
import { fundersOf } from "../lab/coordination";
import { add as blacklist } from "./blacklist";
import { ohlcv } from "./meteora";

/**
 * POST-MORTEM: when a position loses badly (or the treasury's daily stop / kill switch fires), Dexter works out
 * what happened and who did it, from the pool's own transactions. Output per investigation:
 * data/lp/postmortems/<id>.json (evidence) + a line in data/lp/postmortems.jsonl, and new blacklist entries.
 *
 *   timeline   5m candles from 6h before entry to 1h after exit; the crash = the worst 30 minutes in between
 *   sellers    every wallet's net token/SOL flow in the pool during [crash − 2h, crash + 30m] (sampled pages)
 *   pullers    liquidity removed from the pool in the same window (LPs leaving right before the dump)
 *   insiders   is the coin's creator among the sellers? did we see the sellers as top holders at entry?
 *   funders    SOL funders shared by ≥2 of the top sellers in the 72h before (a cluster, not a crowd)
 *   verdict    Jev: the cause (choice) and whether it was avoidable with what was known at entry (noul)
 */
const DIR = path.join(process.cwd(), "data", "lp", "postmortems");
const INDEX = path.join(process.cwd(), "data", "lp", "postmortems.jsonl");
const PAGES = 10;
const BIG_SELL_SHARE = 0.005; // a seller that dumped ≥0.5% of supply in the crash window

interface RawTx {
  blockTime: number | null;
  transaction?: { signatures?: string[]; message: { accountKeys: (string | { pubkey: string })[] } };
  meta: {
    err: unknown;
    fee?: number;
    preBalances?: number[];
    postBalances?: number[];
    loadedAddresses?: { writable: string[]; readonly: string[] };
    logMessages?: string[];
    preTokenBalances?: { mint: string; owner?: string; uiTokenAmount: { uiAmount: number | null } }[];
    postTokenBalances?: { mint: string; owner?: string; uiTokenAmount: { uiAmount: number | null } }[];
  } | null;
}

export interface Subject { id: string; pool: string; mint: string; name: string; opened: number; closed: number; pnl: number; size: number; exitReason: string; holdersAtEntry?: string[] }

/**
 * Real trading in a pool over [from, to): per wallet, net token delta and net SOL spent/received on SWAPS only.
 * (Pedro, 28 Sep) Liquidity transactions (add/remove/close/rebalance, ours included) are excluded from the flow:
 * an LP depositing tokens used to look like a "seller". They're counted separately (lpAdds / pullers).
 *   net      token delta per owner (negative = sold)
 *   solNet   SOL delta per owner on those swaps (negative = spent SOL buying; positive = received SOL selling)
 */
const LP_IX = /Instruction: (AddLiquidity\w*|RemoveLiquidity\w*|RemoveAllLiquidity|ClosePosition\w*|InitializePosition\w*|RebalanceLiquidity|ClaimFee\w*|ClaimReward\w*)/;
const WSOL_MINT = "So11111111111111111111111111111111111111112";
/**
 * `full`: read EVERY transaction in [from, to) (one slice, following pagination up to maxPages × 100 txs). Without
 * it the window is SAMPLED (the first 100 txs of each of PAGES slices): fine for 2h context, wrong for decisions:
 * a busy pool (FROINK ~120 txs/min) lost most of its trades that way (Pedro, 28 Sep: insider selling the watch saw
 * was missing from the exit check). `complete` says whether every page was read.
 */
/**
 * GeckoTerminal: the pool's last 300 swaps with maker wallet, side and amounts, free (30 calls/min, spaced here).
 * Same shape as the RPC read. `complete` = the 300 trades reach back to `from`. Swaps only: no LP events, so no
 * pullers. (Pedro, 28 Sep: "the bot has Helius, Solana, GMGN, Gecko": no single data source it can't do without.)
 */
let geckoNext = 0;
export async function geckoFlows(pool: string, mint: string, from: number, to: number) {
  const wait = geckoNext - Date.now();
  geckoNext = Math.max(Date.now(), geckoNext) + 2100;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/trades`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`gecko ${r.status}`);
  type T = { attributes: { block_timestamp: string; tx_hash: string; tx_from_address: string; kind: string; from_token_address: string; to_token_address: string; from_token_amount: string; to_token_amount: string } };
  const trades = ((await r.json()) as { data?: T[] }).data ?? [];
  const net = new Map<string, number>();
  const solNet = new Map<string, number>();
  const sigs = new Map<string, string[]>();
  let txs = 0;
  let oldest = Infinity;
  for (const { attributes: a } of trades) {
    const t = Date.parse(a.block_timestamp) / 1000;
    oldest = Math.min(oldest, t);
    if (t < from || t >= to) continue;
    txs++;
    const w = a.tx_from_address;
    if (a.to_token_address === mint) {
      net.set(w, (net.get(w) ?? 0) + Number(a.to_token_amount));
      solNet.set(w, (solNet.get(w) ?? 0) - Number(a.from_token_amount));
    } else if (a.from_token_address === mint) {
      net.set(w, (net.get(w) ?? 0) - Number(a.from_token_amount));
      solNet.set(w, (solNet.get(w) ?? 0) + Number(a.to_token_amount));
      sigs.set(w, [...(sigs.get(w) ?? []), a.tx_hash].slice(0, 5));
    }
  }
  return { net, solNet, pullers: new Map<string, number>(), sigs, txs, lpTxs: 0, complete: trades.length < 300 || oldest <= from, source: "gecko" as const };
}

export async function poolFlows(pool: string, mint: string, from: number, to: number, opts: { full?: boolean; maxPages?: number } = {}) {
  // Decision windows (≤ 30 min): Gecko first, free and exact when its 300 trades cover the window.
  let gecko: Awaited<ReturnType<typeof geckoFlows>> | null = null;
  if (to - from <= 1800) {
    gecko = await geckoFlows(pool, mint, from, to).catch(() => null);
    if (gecko?.complete) return gecko;
  }
  const rpcRead = await rpcFlows(pool, mint, from, to, opts);
  // RPC failed entirely (e.g. Helius credits exhausted, public RPC lacks this method): Gecko's partial view beats none.
  if (rpcRead.txs === 0 && !rpcRead.complete) return gecko ?? (await geckoFlows(pool, mint, from, to).catch(() => rpcRead));
  return rpcRead;
}

async function rpcFlows(pool: string, mint: string, from: number, to: number, opts: { full?: boolean; maxPages?: number } = {}) {
  const slice = opts.full ? to - from : Math.max(60, Math.floor((to - from) / PAGES));
  let complete = true;
  const net = new Map<string, number>(); // token delta per owner (negative = sold)
  const solNet = new Map<string, number>(); // SOL delta per owner on swaps
  const pullers = new Map<string, number>(); // signer → remove-liquidity tx count
  const sigs = new Map<string, string[]>();
  let txs = 0;
  let lpTxs = 0;
  const pageTxs: RawTx[][] = [];
  for (let a = from; a < to; a += slice) {
    let token: string | null | undefined = undefined;
    let pages = 0;
    do {
      const r: { data: RawTx[]; paginationToken?: string | null } = await rpc
        .call<{ data: RawTx[]; paginationToken?: string | null }>("getTransactionsForAddress", [pool, { transactionDetails: "full", sortOrder: "asc", limit: 100, encoding: "json", maxSupportedTransactionVersion: 1, filters: { blockTime: { gte: a, lt: Math.min(to, a + slice) } }, ...(token ? { paginationToken: token } : {}) }])
        .catch(() => ((complete = false), { data: [] as RawTx[], paginationToken: null })); // an RPC error is NOT an empty window
      pageTxs.push(r.data);
      token = r.paginationToken;
      pages++;
    } while (opts.full && token && pages < (opts.maxPages ?? 30));
    if (token) complete = false;
  }
  for (const data of pageTxs) {
    for (const tx of data) {
      if (!tx.meta || tx.meta.err) continue;
      txs++;
      const sig = tx.transaction?.signatures?.[0] ?? "";
      const keys = [...(tx.transaction?.message.accountKeys ?? []).map((k) => (typeof k === "string" ? k : k.pubkey)), ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
      const signer = keys[0] ?? "";
      const logs = tx.meta.logMessages ?? [];
      if (logs.some((l) => /Instruction: RemoveLiquidity|Instruction: RemoveAllLiquidity|Instruction: ClosePosition/.test(l))) pullers.set(signer, (pullers.get(signer) ?? 0) + 1);
      if (logs.some((l) => LP_IX.test(l))) {
        lpTxs++;
        continue; // liquidity management, not trading
      }
      const delta = new Map<string, number>();
      const sol = new Map<string, number>();
      for (const b of tx.meta.preTokenBalances ?? []) {
        if (!b.owner) continue;
        if (b.mint === mint) delta.set(b.owner, (delta.get(b.owner) ?? 0) - (b.uiTokenAmount.uiAmount ?? 0));
        if (b.mint === WSOL_MINT) sol.set(b.owner, (sol.get(b.owner) ?? 0) - (b.uiTokenAmount.uiAmount ?? 0));
      }
      for (const b of tx.meta.postTokenBalances ?? []) {
        if (!b.owner) continue;
        if (b.mint === mint) delta.set(b.owner, (delta.get(b.owner) ?? 0) + (b.uiTokenAmount.uiAmount ?? 0));
        if (b.mint === WSOL_MINT) sol.set(b.owner, (sol.get(b.owner) ?? 0) + (b.uiTokenAmount.uiAmount ?? 0));
      }
      for (const [o, d] of delta) {
        if (o === pool) continue;
        net.set(o, (net.get(o) ?? 0) + d);
        if (d < 0) sigs.set(o, [...(sigs.get(o) ?? []), sig].slice(0, 5));
        // Native SOL change of the trader's own account (+ fee back for the signer) plus wrapped SOL.
        const i = keys.indexOf(o);
        const nativeSol = i >= 0 && tx.meta.preBalances && tx.meta.postBalances ? (tx.meta.postBalances[i] - tx.meta.preBalances[i] + (i === 0 ? (tx.meta.fee ?? 0) : 0)) / 1e9 : 0;
        solNet.set(o, (solNet.get(o) ?? 0) + nativeSol + (sol.get(o) ?? 0));
      }
    }
  }
  return { net, solNet, pullers, sigs, txs, lpTxs, complete, source: "rpc" as const };
}

async function jevVerdict(summary: Record<string, unknown>) {
  if (!process.env.JEV_API_KEY) return null;
  const r = await fetch("https://openrouter.ai/api/alpha/decisions", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.JEV_API_KEY}`, "content-type": "application/json", "x-title": "Dexter post-mortem" },
    body: JSON.stringify({
      model: "typesafe/jev-1.13",
      state: { investigation: summary },
      questions: {
        cause: {
          type: "choice",
          instructions: "What most likely caused this LP position's loss?",
          criteria: {
            creator_dump: "The coin's creator/dev sold into the pool.",
            insider_cluster: "A group of related wallets (shared funders, top holders at entry) sold together.",
            lp_pull: "Liquidity providers pulled out right before the dump, then price collapsed.",
            whale_exit: "One large holder exited, not obviously connected to the team.",
            market_wide: "The whole market or SOL dropped; nothing specific to this coin.",
            organic_fade: "Attention faded and price bled out without a single culprit.",
          },
        },
        avoidable: { type: "noul", instructions: "Could this loss have been avoided with information available at the time the position was opened (holder concentration, creator behaviour, flow, chart)?" },
      },
    }),
    signal: AbortSignal.timeout(30_000),
  }).catch(() => null);
  if (!r?.ok) return null;
  const j = (await r.json()) as { answers: { cause?: { choice?: string; probabilities?: Record<string, number> }; avoidable?: { noul?: number } } };
  return { cause: j.answers.cause?.choice ?? null, cause_probs: j.answers.cause?.probabilities ?? null, avoidable: j.answers.avoidable?.noul ?? null };
}

export async function investigate(s: Subject, trigger: string) {
  mkdirSync(DIR, { recursive: true });
  const out = path.join(DIR, `${s.id.replace(/[:/]/g, "_")}.json`);
  if (existsSync(out)) return JSON.parse(readFileSync(out, "utf8"));
  // Timeline and the crash.
  const cs = await ohlcv(s.pool, "5m", s.opened - 6 * 3600, s.closed + 3600).catch(() => []);
  let crashT = s.closed;
  let worst = 1;
  for (let i = 6; i < cs.length; i++) {
    if (cs[i].timestamp < s.opened || cs[i].timestamp > s.closed) continue;
    const drop = cs[i].close / cs[i - 6].close;
    if (drop < worst) {
      worst = drop;
      crashT = cs[i].timestamp;
    }
  }
  const from = Math.max(s.opened - 3600, crashT - 2 * 3600);
  const to = crashT + 1800;
  const info = await tokenInfo(s.mint, "sol", 3600).catch(() => null);
  const supply = Number((info as { total_supply?: string } | null)?.total_supply ?? 1e9) || 1e9;
  const creator = ((info as { dev?: { creator_address?: string }; creator_address?: string } | null)?.dev?.creator_address ?? (info as { creator_address?: string } | null)?.creator_address ?? null) as string | null;
  const { net, pullers, sigs, txs } = await poolFlows(s.pool, s.mint, from, to);
  const sellers = [...net].filter(([, d]) => d < 0).sort((a, b) => a[1] - b[1]).slice(0, 15).map(([w, d]) => ({ wallet: w, sold_pct_supply: +((-d / supply) * 100).toFixed(3), sigs: sigs.get(w) ?? [] }));
  const big = sellers.filter((x) => x.sold_pct_supply >= BIG_SELL_SHARE * 100);
  // Shared funders among the top sellers in the 72h before the crash.
  const fundedBy = new Map<string, Set<string>>();
  for (const x of big.slice(0, 8)) {
    const fs = await fundersOf(x.wallet, crashT - 72 * 3600, crashT).catch(() => []);
    for (const f of fs) fundedBy.set(f.from, new Set([...(fundedBy.get(f.from) ?? []), x.wallet]));
  }
  const sharedFunders = [...fundedBy].filter(([f, ws]) => ws.size >= 2 && !big.some((b) => b.wallet === f)).map(([f, ws]) => ({ funder: f, sellers: [...ws] }));
  const heldAtEntry = new Set(s.holdersAtEntry ?? []);
  const summary = {
    trigger,
    position: { name: s.name, pnl_sol: s.pnl, size_sol: s.size, pnl_pct: +((s.pnl / s.size) * 100).toFixed(1), exit: s.exitReason, held_h: +((s.closed - s.opened) / 3600).toFixed(1) },
    crash: { at: crashT, worst_30m: +worst.toFixed(3), window: [from, to], pool_txs_read: txs },
    creator,
    creator_sold: !!creator && sellers.some((x) => x.wallet === creator),
    big_sellers: big.map((x) => ({ ...x, top_holder_at_entry: heldAtEntry.has(x.wallet) })),
    shared_funders: sharedFunders,
    lp_pullers: [...pullers].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([w, n]) => ({ wallet: w, removals: n })),
  };
  const verdict = await jevVerdict(summary);
  const pm = { id: s.id, pool: s.pool, mint: s.mint, t: Math.floor(Date.now() / 1000), ...summary, verdict };
  writeFileSync(out, JSON.stringify(pm, null, 1));
  appendFileSync(INDEX, JSON.stringify({ id: s.id, t: pm.t, name: s.name, pnl: s.pnl, trigger, cause: verdict?.cause ?? null, avoidable: verdict?.avoidable ?? null, big_sellers: big.length, shared_funders: sharedFunders.length }) + "\n");
  // Blacklist with evidence. Ban-level: creator dumping, sellers inside a funded cluster, LP pullers right before.
  const ev = `pm:${s.id}`;
  if (summary.creator_sold && creator) blacklist(creator, "creator_dump", ev, `${s.name}: creator sold into the crash`);
  for (const f of sharedFunders) {
    blacklist(f.funder, "shared_funder", ev, `${s.name}: funded ${f.sellers.length} sellers`);
    for (const w of f.sellers) blacklist(w, "cluster_seller", ev, `${s.name}: sold in a funded cluster`);
  }
  for (const x of big) blacklist(x.wallet, "big_seller", ev, `${s.name}: sold ${x.sold_pct_supply}% of supply in the crash window`);
  const crashPullers = summary.lp_pullers.filter((p) => p.removals >= 2).slice(0, 5);
  if (worst < 0.7) for (const p of crashPullers) blacklist(p.wallet, "lp_puller", ev, `${s.name}: pulled liquidity ${p.removals}x right before a ${((1 - worst) * 100).toFixed(0)}% crash`);
  return pm;
}

/** Owners of the coin's 20 largest token accounts (recorded at entry so a post-mortem can ask "were they holders?"). */
export async function topHolders(mint: string): Promise<string[]> {
  const r = await rpc.call<{ value: { address: string }[] }>("getTokenLargestAccounts", [mint]).catch(() => ({ value: [] }));
  const accts = r.value.map((v) => v.address);
  if (!accts.length) return [];
  const m = await rpc
    .call<{ value: ({ data: { parsed?: { info?: { owner?: string } } } } | null)[] }>("getMultipleAccounts", [accts, { encoding: "jsonParsed" }])
    .catch(() => ({ value: [] }));
  return m.value.map((a) => a?.data?.parsed?.info?.owner).filter((o): o is string => !!o);
}

/** Ban-level wallets that sold in this pool since `since` (the open-position guard, one page of recent txs). */
export async function blacklistedSellers(pool: string, mint: string, since: number, isBanned: (w: string) => boolean): Promise<string[]> {
  const { net } = await poolFlows(pool, mint, since, Math.floor(Date.now() / 1000));
  return [...net].filter(([w, d]) => d < 0 && isBanned(w)).map(([w]) => w);
}
