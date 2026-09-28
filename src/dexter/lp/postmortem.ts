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
    logMessages?: string[];
    preTokenBalances?: { mint: string; owner?: string; uiTokenAmount: { uiAmount: number | null } }[];
    postTokenBalances?: { mint: string; owner?: string; uiTokenAmount: { uiAmount: number | null } }[];
  } | null;
}

export interface Subject { id: string; pool: string; mint: string; name: string; opened: number; closed: number; pnl: number; size: number; exitReason: string; holdersAtEntry?: string[] }

export async function poolFlows(pool: string, mint: string, from: number, to: number) {
  const slice = Math.max(60, Math.floor((to - from) / PAGES));
  const net = new Map<string, number>(); // token delta per owner (negative = sold)
  const pullers = new Map<string, number>(); // signer → remove-liquidity tx count
  const sigs = new Map<string, string[]>();
  let txs = 0;
  for (let a = from; a < to; a += slice) {
    const r = await rpc
      .call<{ data: RawTx[] }>("getTransactionsForAddress", [pool, { transactionDetails: "full", sortOrder: "asc", limit: 100, encoding: "json", maxSupportedTransactionVersion: 1, filters: { blockTime: { gte: a, lt: Math.min(to, a + slice) } } }])
      .catch(() => ({ data: [] as RawTx[] }));
    for (const tx of r.data) {
      if (!tx.meta || tx.meta.err) continue;
      txs++;
      const sig = tx.transaction?.signatures?.[0] ?? "";
      const signer = (() => {
        const k = tx.transaction?.message.accountKeys[0];
        return typeof k === "string" ? k : (k?.pubkey ?? "");
      })();
      if ((tx.meta.logMessages ?? []).some((l) => /Instruction: RemoveLiquidity|Instruction: RemoveAllLiquidity|Instruction: ClosePosition/.test(l))) pullers.set(signer, (pullers.get(signer) ?? 0) + 1);
      const delta = new Map<string, number>();
      for (const b of tx.meta.preTokenBalances ?? []) if (b.mint === mint && b.owner) delta.set(b.owner, (delta.get(b.owner) ?? 0) - (b.uiTokenAmount.uiAmount ?? 0));
      for (const b of tx.meta.postTokenBalances ?? []) if (b.mint === mint && b.owner) delta.set(b.owner, (delta.get(b.owner) ?? 0) + (b.uiTokenAmount.uiAmount ?? 0));
      for (const [o, d] of delta) {
        if (o === pool) continue;
        net.set(o, (net.get(o) ?? 0) + d);
        if (d < 0) sigs.set(o, [...(sigs.get(o) ?? []), sig].slice(0, 5));
      }
    }
  }
  return { net, pullers, sigs, txs };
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
