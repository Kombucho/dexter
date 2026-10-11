import { cache } from "../rpc";
import { labelFunder, type Funder } from "./funders";
import { solscanLabel } from "./solscan";

/**
 * WHERE THE DEV'S MONEY GOES (Pedro, 11 Oct, on HIGGS: "where they're directing fees, it's really useful as info").
 * HIGGS's dev DAR7by… collected creator fees (pump.fun claims, PumpSwap) and every day or two sent the pile in one
 * round lump (464, 280, 138, 59 SOL) to 3HxGDd…, which passed it straight to a Coinbase hot wallet: ~940 SOL out in 6
 * days while the chart looked fine. That is a dev farming the coin, not building it.
 *
 * One parsed-history call on the dev (Helius: last 100 transactions; public RPC fallback: last 40), then one more on each of the top HOPS plain-wallet
 * destinations to see where they pass it on. Destinations are labelled with labelFunder (exchange-sized or bot-speed =
 * "service"; executable = "program"; GMGN names when we have them). Cached 30 minutes. Helius credits: at most
 * 1 + HOPS enhanced calls per coin, deep dives only (28 Sep: per-minute pagination emptied the monthly quota).
 */
const HOPS = 2;
const MIN_SOL = 0.5; // smaller outflows are rent and fees
const WINDOW_D = 7;

type Tx = { timestamp: number; type: string; source: string; nativeTransfers?: { fromUserAccount: string; toUserAccount: string; amount: number }[] };

/** Helius parsed history first; when Helius is out (11 Oct: "max usage reached", the key is shared with Karma and the
 *  lab), the public RPC rebuilds the same shape from parsed transactions, fewer of them (one call each, paced). */
async function history(address: string, depth = process.env.ALCHEMY_API_KEY ? 100 : 40): Promise<Tx[] | null> {
  const ck = `devflow:history:${address}`;
  const hit = await cache.get<Tx[]>(ck);
  if (hit) return hit;
  const j = (await heliusHistory(address)) ?? (await rpcHistory(address, depth));
  if (j) await cache.set(ck, j, 1800);
  return j;
}

async function heliusHistory(address: string): Promise<Tx[] | null> {
  const key = process.env.HELIUS_API_KEY;
  if (!key) return null;
  const r = await fetch(`https://api.helius.xyz/v0/addresses/${address}/transactions?api-key=${key}&limit=100`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!r?.ok) return null;
  const j = (await r.json().catch(() => null)) as Tx[] | null;
  return Array.isArray(j) ? j : null;
}

// Alchemy when its key is set (11 Oct: Helius at its cap, the public endpoint slow and rate-limited), else public
const RPC = process.env.ALCHEMY_API_KEY ? `https://solana-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}` : "https://api.mainnet-beta.solana.com";
const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", PUMP_AMM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpMSwMn52FMfXEA";
let nextRpc = 0;
async function rpc<T>(method: string, params: unknown[]): Promise<T | null> {
  for (let a = 0; a < 3; a++) {
    const wait = nextRpc - Date.now();
    nextRpc = Math.max(nextRpc, Date.now()) + (process.env.ALCHEMY_API_KEY ? 60 : 250);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (r?.ok) return (((await r.json().catch(() => null)) as { result?: T } | null)?.result ?? null);
    nextRpc = Math.max(nextRpc, Date.now() + 3_000 * (a + 1));
  }
  return null;
}

type Ix = { programId?: string; program?: string; parsed?: { type?: string; info?: Record<string, unknown> } };
type ParsedTx = { blockTime: number | null; meta: { err: unknown; preBalances: number[]; postBalances: number[]; fee: number; preTokenBalances?: unknown[]; postTokenBalances?: unknown[]; innerInstructions?: { instructions: Ix[] }[] } | null; transaction: { message: { accountKeys: { pubkey: string }[]; instructions: Ix[] } } };

/** Parsed transactions -> the Helius shape the flow code reads: system transfers and wSOL closes as native transfers;
 *  type SWAP when a pump program moved tokens, CLOSE_ACCOUNT for a close, TRANSFER for plain system transfers. */
export function fromParsed(tx: ParsedTx, address: string): Tx | null {
  if (!tx.meta || tx.meta.err || !tx.blockTime) return null;
  const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey);
  const all = [...tx.transaction.message.instructions, ...(tx.meta.innerInstructions ?? []).flatMap((i) => i.instructions)];
  const programs = new Set(all.map((i) => i.programId));
  // tokens moved for THIS wallet (a claim also touches the program's token accounts; only our own balances make a trade)
  type TB = { owner?: string; mint?: string; uiTokenAmount?: { amount?: string } };
  const mine = (l: unknown[] | undefined) => new Map(((l ?? []) as TB[]).filter((b) => b.owner === address).map((b) => [b.mint, b.uiTokenAmount?.amount ?? "0"]));
  const pre = mine(tx.meta.preTokenBalances), post = mine(tx.meta.postTokenBalances);
  const movedTokens = [...new Set([...pre.keys(), ...post.keys()])].some((m) => (pre.get(m) ?? "0") !== (post.get(m) ?? "0") && m !== "So11111111111111111111111111111111111111112");
  const nativeTransfers: NonNullable<Tx["nativeTransfers"]> = [];
  let closed = false;
  for (const i of all) {
    const info = i.parsed?.info ?? {};
    if (i.program === "system" && (i.parsed?.type === "transfer" || i.parsed?.type === "transferWithSeed"))
      nativeTransfers.push({ fromUserAccount: String(info.source), toUserAccount: String(info.destination), amount: Number(info.lamports) });
    if (i.program === "spl-token" && i.parsed?.type === "closeAccount") {
      closed = true;
      const idx = keys.indexOf(String(info.account));
      if (idx >= 0) nativeTransfers.push({ fromUserAccount: programs.has(PUMP_AMM) ? PUMP_AMM : String(info.account), toUserAccount: String(info.destination), amount: tx.meta.preBalances[idx] ?? 0 });
    }
  }
  const pumpish = programs.has(PUMP) || programs.has(PUMP_AMM);
  // a creator-fee claim: the program pays the creator out of its vault with no system transfer to parse, so the claim is
  // the creator's own balance change (the network fee added back when the creator paid it)
  const me = keys.indexOf(address);
  if (pumpish && !movedTokens && me >= 0 && !nativeTransfers.some((n) => n.toUserAccount === address)) {
    const delta = tx.meta.postBalances[me] - tx.meta.preBalances[me] + (me === 0 ? tx.meta.fee : 0);
    if (delta > 0) nativeTransfers.push({ fromUserAccount: programs.has(PUMP) ? PUMP : PUMP_AMM, toUserAccount: address, amount: delta });
  }
  const type = pumpish && movedTokens ? "SWAP" : closed ? "CLOSE_ACCOUNT" : pumpish ? "UNKNOWN" : nativeTransfers.length ? "TRANSFER" : "UNKNOWN";
  return { timestamp: tx.blockTime, type, source: programs.has(PUMP) ? "PUMP_FUN" : programs.has(PUMP_AMM) ? "PUMP_AMM" : "SYSTEM_PROGRAM", nativeTransfers };
}

async function rpcHistory(address: string, depth: number): Promise<Tx[] | null> {
  const sigs = await rpc<{ signature: string; err: unknown }[]>("getSignaturesForAddress", [address, { limit: depth }]);
  if (!sigs) return null;
  const out: Tx[] = [];
  for (const s of sigs) {
    if (s.err) continue;
    const tx = await rpc<ParsedTx>("getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]);
    const t = tx ? fromParsed(tx, address) : null;
    if (t) out.push(t);
  }
  return out;
}

/** SOL in and out of `address` over the window, by counterparty (swaps aside: those are trades, not transfers). */
export function flows(txs: Tx[], address: string, since: number) {
  const inBy = new Map<string, number>(), outBy = new Map<string, number>();
  for (const t of txs) {
    if (t.timestamp < since) continue;
    for (const n of t.nativeTransfers ?? []) {
      const sol = n.amount / 1e9;
      if (n.toUserAccount === address && n.fromUserAccount !== address) {
        // where it came from: pump.fun program calls are creator-fee claims; PumpSwap pays creator fees as wSOL closes
        const src = t.type === "SWAP" ? "swap" : t.source === "PUMP_FUN" ? "pump.fun creator fees" : t.type === "CLOSE_ACCOUNT" ? "PumpSwap wSOL closes (creator fees or sells)" : "transfers in";
        inBy.set(src, (inBy.get(src) ?? 0) + sol);
      } else if (n.fromUserAccount === address && n.toUserAccount !== address && t.type === "TRANSFER" && sol >= MIN_SOL) {
        outBy.set(n.toUserAccount, (outBy.get(n.toUserAccount) ?? 0) + sol);
      }
    }
  }
  return { inBy, outBy };
}

const r1 = (x: number) => +x.toFixed(1);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const isCashOut = (f: Funder) => f.kind === "exchange" || f.kind === "service";
/** Solscan's public name ("Coinbase Hot Wallet 4", "Binance 2"…) for an exchange-sized destination, read off the rendered
 *  page through Browserbase (solscan.ts; cached forever). Only cash-out destinations get one: a page per lookup. */
async function named(addr: string, f: Funder): Promise<string | null> {
  if (f.label || !isCashOut(f) || !process.env.BROWSERBASE_API_KEY) return f.label;
  return (await solscanLabel(addr).catch(() => null))?.name ?? null;
}

export async function devCashflow(dev: string | null | undefined, names: Map<string, string> = new Map()) {
  if (!dev) return null;
  const txs = await history(dev);
  if (!txs) return null;
  const since = Math.floor(Date.now() / 1000) - WINDOW_D * 86400;
  const { inBy, outBy } = flows(txs, dev, since);
  const oldest = txs.length ? Math.min(...txs.map((t) => t.timestamp)) : null;
  const dests = [...outBy].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const destinations = [];
  let toCashOut = 0;
  for (const [i, [addr, sol]] of dests.entries()) {
    const f = await labelFunder(addr, names.get(addr) ?? null);
    const d: Record<string, unknown> = { to: short(addr), address: addr, sol: r1(sol), kind: f.kind, label: await named(addr, f) };
    if (isCashOut(f)) toCashOut += sol;
    else if (f.kind === "wallet" && i < HOPS) {
      // one hop on: does the middle wallet pass it to an exchange?
      const next = await history(addr, 25);
      if (next) {
        const on = [...flows(next, addr, since).outBy].sort((a, b) => b[1] - a[1]).slice(0, 3);
        const then = [];
        for (const [a2, s2] of on) {
          const f2 = await labelFunder(a2, names.get(a2) ?? null);
          then.push({ to: short(a2), address: a2, sol: r1(s2), kind: f2.kind, label: await named(a2, f2) });
          if (isCashOut(f2)) toCashOut += Math.min(s2, sol);
        }
        d.then = then;
      }
    }
    destinations.push(d);
  }
  const inSol = [...inBy].filter(([k]) => k !== "swap").reduce((a, [, v]) => a + v, 0);
  const outSol = [...outBy.values()].reduce((a, v) => a + v, 0);
  return {
    dev, window_days: WINDOW_D,
    // fewer than 100 transactions inside the window means the window is complete; otherwise it starts at `history_from`
    history_from: oldest ? new Date(oldest * 1000).toISOString() : null,
    sol_in: Object.fromEntries([...inBy].map(([k, v]) => [k, r1(v)])),
    sol_in_excluding_swaps: r1(inSol), sol_out_transfers: r1(outSol), transfers_out: outBy.size,
    destinations,
    // SOL that reached an exchange or exchange-sized service, directly or one hop on
    to_exchange_or_service_sol: r1(toCashOut),
  };
}
