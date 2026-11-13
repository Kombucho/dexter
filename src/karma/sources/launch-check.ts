import type { KV } from "../cache";
import { bundleCount, getSightings, recordSightings } from "../wallet-memory";
import { db } from "../db";
import { trackPlatforms } from "../platform-memory";
import { INFRA_OWNERS } from "../constants";
import { LAUNCHPAD_PROGRAMS, findCreationAnywhere } from "./creation";
import type { SolanaRpc } from "./solana";
import { MemoryCache } from "../cache";
import { gmgnTokenInfo } from "./gmgn";
import { pumpFrontFetch } from "./pump-http";
import { pumpCurveOnChain, pumpFunCurveAddress } from "./pumpfun";
import { JITO_TIP_ACCOUNTS } from "./terminals";

/**
 * The launch check: what happened in the block a coin was born in. Ported from Kombucho/check-skills
 * (bundle-detection + creation-tx + metadata, read-only), adapted to pump.fun, where the dev's first buy is
 * its own transaction right after the create.
 *
 * Path, ~20 RPC calls, a few seconds: pump.fun's record gives the creator and launch second → the creator's
 * signature page finds the create transaction → getBlock on that slot (and the next two) lists every
 * transaction touching the mint → end-of-slot balances give the block-0 share → each block-0 buyer's token
 * account history says whether they were out within two minutes.
 *
 * Findings are signals, never accusations: "these wallets bought in the creation slot and were out in 40s"
 * is a receipt, not a verdict on who they are. A launch is immutable, so a finished check is stored forever.
 */

/** Programs and system accounts that are never "a wallet" in a launch read. */
const KNOWN_PROGRAMS: Record<string, string> = {
  "11111111111111111111111111111111": "System Program",
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "SPL Token",
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: "Token-2022",
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: "Associated Token Account",
  ComputeBudget111111111111111111111111111111: "Compute Budget",
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "pump.fun",
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: "PumpSwap",
  metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s: "Metaplex",
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: "Memo",
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: "Jupiter",
};

/** Two minutes: the skill's fast-exit window. */
const FAST_EXIT_S = 120;
/** Block-0 buyers whose exit we trace (biggest first); the rest are reported as not traced. */
const TRACE_WALLETS = 8;
const VERSION = "launch-v2"; // v2: curve vault found by balance, not by pump.fun's bonding_curve field

export interface SlotBuyer {
  wallet: string;
  /** Spendable balance at the end of the creation slot, % of total supply. */
  pct: number;
  is_dev: boolean;
  /** Seconds from launch to an empty balance; null = still held past the window or not traced. */
  exited_in_s: number | null;
  traced: boolean;
  paid_jito_tip: boolean;
  /** The creation-block transaction that left them holding (Solscan proof). Absent on checks stored before memory. */
  buy_sig?: string;
  /** Other launches wallet memory has seen this wallet bundle (filled at read time, never stored). */
  seen_launches?: number;
}

export interface ScoreRow {
  label: string;
  points: number;
  fired: boolean;
  evaluated: boolean;
}

export interface LaunchCheck {
  version: string;
  mint: string;
  checked_at: number;
  creation: { signature: string; slot: number; block_time: number; fee_payer: string; third_party_sol: { to: string; sol: number }[] } | null;
  /** Read with pass-through SOL left out and the dev's exit traced (26 Oct 2026); older stored reads are redone. */
  creation_v3?: boolean;
  /** Where the coin launched (pump.fun, Meteora bonding curve…), and whether `creation` is the launch itself or,
   *  when the launch couldn't be traced, the coin's first pool. */
  launchpad?: string | null;
  creation_kind?: "launch" | "first_pool";
  /** Wallets holding the coin at the end of the creation slot (dev included, curve/pool excluded). */
  slot_buyers: SlotBuyer[];
  /** Everything bought in the creation slot by wallets other than the dev, % of supply. */
  others_pct: number;
  dev_pct: number;
  /** Buyers in the two slots after creation (snipers), with their combined end-of-slot share. */
  next_slots: { wallets: number; pct: number } | null;
  /** Transactions in the creation slot signed by two or more of its buyers together. */
  cosigned: { signers: string[]; signature: string }[];
  jito_tips: number;
  fast_exits: number;
  /** Bought out inside its creation block: the curve finished and the coin moved to its pool before the slot ended. */
  bought_out?: boolean;
  score: { points: number; evaluated_max: number; defined_max: number; band: string; rows: ScoreRow[] };
  metadata: { uri_host: string | null; image_host: string | null; twitter: string | null; website: string | null; telegram: string | null; fingerprint: string | null };
  not_evaluated: string[];
  /** Plain-English receipts, one per line, worst first. */
  lines: string[];
}

interface ParsedKey { pubkey: string; signer?: boolean }
interface TokenBal { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } }
interface BlockTx {
  meta: { err: unknown; preBalances: number[]; postBalances: number[]; preTokenBalances?: TokenBal[]; postTokenBalances?: TokenBal[] } | null;
  transaction: { accountKeys: ParsedKey[]; signatures: string[] };
}

const host = (u: unknown): string | null => {
  if (typeof u !== "string") return null;
  try {
    return new URL(u).host || null;
  } catch {
    return null;
  }
};

const band = (p: number) =>
  p >= 75 ? "creation-slot cluster and a fast exit" : p >= 50 ? "many launch signals" : p >= 25 ? "some launch signals" : "few launch signals";

/** The launchpad a transaction ran through, from the programs it touched. */
function launchpadOf(keys: string[]): string | null {
  for (const k of keys) if (LAUNCHPAD_PROGRAMS[k]) return LAUNCHPAD_PROGRAMS[k];
  if (keys.includes("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG")) return "Meteora DAMM v2";
  return null;
}

async function pumpCoinRecord(mint: string): Promise<Record<string, unknown> | null> {
  const res = await pumpFrontFetch(`https://frontend-api-v3.pump.fun/coins-v2/${mint}`, 8000).catch(() => null);
  if (res?.ok) return ((await res.json().catch(() => null)) as Record<string, unknown> | null) ?? null;
  if (res?.status !== 403) return null;
  // Refused (Cloudflare since 22 Oct 2026): the same fields from the chain (creator, curve) and GMGN's record
  // (launch time, pool, image and links). No metadata URI there, so the metadata host check goes unread.
  const [chain, info] = await Promise.all([pumpCurveOnChain(mint).catch(() => null), gmgnTokenInfo(mint, new MemoryCache()).catch(() => null)]);
  if (!chain) return null;
  const link = info?.link ?? {};
  return {
    creator: chain.creator ?? info?.dev?.creator_address ?? null,
    created_timestamp: info?.creation_timestamp ? Number(info.creation_timestamp) * 1000 : null,
    bonding_curve: await pumpFunCurveAddress(mint),
    pool_address: info?.migrated_pool || info?.biggest_pool_address || null,
    image_uri: info?.logo || null,
    twitter: link.twitter_username ? `https://x.com/${link.twitter_username}` : null,
    website: link.website || null,
    telegram: link.telegram || null,
  };
}

/** The create transaction: the creator's signature in the launch second whose receipt touches the mint. */
async function findCreation(rpc: SolanaRpc, creator: string, mint: string, created: number) {
  let before: string | undefined;
  for (let page = 0; page < 4; page++) {
    const sigs = await rpc.call<Array<{ signature: string; blockTime: number | null; err: unknown }>>("getSignaturesForAddress", [
      creator,
      { limit: 1000, ...(before ? { before } : {}) },
    ]);
    const near = sigs.filter((s) => !s.err && s.blockTime !== null && Math.abs(s.blockTime - created) <= 10);
    for (const s of near.reverse()) {
      const tx = await rpc.call<{ slot: number; blockTime: number; meta: { logMessages?: string[] }; transaction: { message: { accountKeys: ParsedKey[]; instructions: unknown[] } } } | null>(
        "getTransaction",
        [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 }],
      );
      if (!tx) continue;
      const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey);
      if (keys.includes(mint) && (tx.meta.logMessages ?? []).some((l) => /Instruction: Create/.test(l))) return { signature: s.signature, tx };
    }
    const oldest = sigs.at(-1);
    if (sigs.length < 1000 || !oldest?.blockTime || oldest.blockTime < created - 60) return null;
    before = oldest.signature;
  }
  return null;
}

/** SOL the create transaction sends to anyone but the fee payer (launch-tool fees, prefunded wallets). */
function thirdPartySol(tx: { meta: unknown; transaction: { message: { instructions: unknown[] } } }, feePayer: string): { to: string; sol: number }[] {
  const out: { to: string; sol: number }[] = [];
  const meta = tx.meta as { innerInstructions?: { instructions: unknown[] }[] };
  const all = [...tx.transaction.message.instructions, ...(meta.innerInstructions ?? []).flatMap((i) => i.instructions)];
  for (const ix of all as Array<{ program?: string; parsed?: { type?: string; info?: { source?: string; destination?: string; lamports?: number } } }>) {
    if (ix.program !== "system" || ix.parsed?.type !== "transfer") continue;
    const info = ix.parsed.info ?? {};
    if (info.source === feePayer && info.destination && info.destination !== feePayer && (info.lamports ?? 0) > 0) {
      out.push({ to: info.destination, sol: (info.lamports ?? 0) / 1e9 });
    }
  }
  return out;
}

/** End-of-slot balances of this mint per owner, in raw units, from every successful tx in the slot that touches it. */
function slotBalances(txs: BlockTx[], mint: string) {
  const balance = new Map<string, bigint>();
  const peak = new Map<string, bigint>();
  const tips = new Set<string>();
  const firstSig = new Map<string, string>();
  const cosigned: { signers: string[]; signature: string }[] = [];
  // An account emptied straight into a wallet that didn't sign: a migration (the curve hands what's left to its pool).
  const handoffs: { from: string; to: string }[] = [];
  for (const t of txs) {
    if (!t.meta || t.meta.err) continue;
    const keys = t.transaction.accountKeys;
    if (!keys.some((k) => k.pubkey === mint)) continue;
    const signers = keys.filter((k) => k.signer).map((k) => k.pubkey);
    const pre = new Map((t.meta.preTokenBalances ?? []).filter((b) => b.mint === mint && b.owner).map((b) => [b.accountIndex, { owner: b.owner!, raw: BigInt(b.uiTokenAmount.amount || "0") }]));
    const post = (t.meta.postTokenBalances ?? []).filter((b) => b.mint === mint && b.owner).map((b) => ({ owner: b.owner!, raw: BigInt(b.uiTokenAmount.amount || "0"), before: pre.get(b.accountIndex)?.raw ?? 0n }));
    for (const from of post) {
      if (from.before === 0n || from.raw !== 0n) continue;
      const to = post.find((x) => x.owner !== from.owner && !signers.includes(x.owner) && x.raw - x.before === from.before);
      if (to) handoffs.push({ from: from.owner, to: to.owner });
    }
    for (const b of t.meta.postTokenBalances ?? []) {
      if (b.mint !== mint || !b.owner) continue;
      const raw = BigInt(b.uiTokenAmount.amount || "0");
      balance.set(b.owner, raw);
      if (raw > (peak.get(b.owner) ?? 0n)) peak.set(b.owner, raw);
      if (raw > 0n && !firstSig.has(b.owner)) firstSig.set(b.owner, t.transaction.signatures[0]);
    }
    keys.forEach((k, i) => {
      if (JITO_TIP_ACCOUNTS.has(k.pubkey) && (t.meta!.postBalances[i] ?? 0) > (t.meta!.preBalances[i] ?? 0)) signers.forEach((s) => tips.add(s));
    });
    if (signers.length >= 2) cosigned.push({ signers, signature: t.transaction.signatures[0] });
  }
  return { balance, peak, tips, cosigned, firstSig, handoffs };
}

async function getBlockTxs(rpc: SolanaRpc, slot: number): Promise<BlockTx[] | null> {
  try {
    const b = await rpc.call<{ transactions?: BlockTx[] } | null>("getBlock", [
      slot,
      { encoding: "json", transactionDetails: "accounts", maxSupportedTransactionVersion: 1, rewards: false },
    ]);
    return b?.transactions ?? [];
  } catch (e) {
    // A skipped slot has no block: an empty slot, not a failure.
    if (/skipped|not available|was skipped/i.test(String(e))) return [];
    return null;
  }
}

/** Seconds from launch until this wallet's balance of the mint hit zero, within the window; null if it didn't. */
async function timeToEmpty(rpc: SolanaRpc, tokenAccount: string, launch: number): Promise<number | null> {
  const sigs = await rpc.call<Array<{ signature: string; blockTime: number | null; err: unknown }>>("getSignaturesForAddress", [tokenAccount, { limit: 1000 }]);
  const early = sigs.filter((s) => !s.err && s.blockTime !== null && s.blockTime <= launch + FAST_EXIT_S).reverse();
  for (const s of early.slice(0, 6)) {
    const tx = await rpc.call<{ blockTime: number; meta: { postTokenBalances?: TokenBal[] }; transaction: { message: { accountKeys: ParsedKey[] } } } | null>(
      "getTransaction",
      [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 }],
    );
    if (!tx) continue;
    const idx = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey === tokenAccount);
    const post = (tx.meta.postTokenBalances ?? []).find((b) => b.accountIndex === idx);
    if (!post || post.uiTokenAmount.amount === "0") return Math.max(0, tx.blockTime - launch);
  }
  return null;
}

export async function runLaunchCheck(rpc: SolanaRpc, mint: string, now: number): Promise<LaunchCheck | null> {
  const coin = await pumpCoinRecord(mint);
  const creator = typeof coin?.creator === "string" ? coin.creator : null;
  const createdMs = typeof coin?.created_timestamp === "number" ? coin.created_timestamp : null;

  const notEvaluated: string[] = [];
  const curve = typeof coin?.bonding_curve === "string" ? coin.bonding_curve : null;
  const pool = typeof coin?.pump_swap_pool === "string" ? coin.pump_swap_pool : typeof coin?.pool_address === "string" ? coin.pool_address : null;
  const infra = new Set([curve, pool, ...Object.keys(KNOWN_PROGRAMS), ...INFRA_OWNERS].filter(Boolean) as string[]);

  const metadataUri = typeof coin?.metadata_uri === "string" ? coin.metadata_uri : null;
  const metadata: LaunchCheck["metadata"] = {
    uri_host: host(metadataUri),
    image_host: host(coin?.image_uri),
    twitter: typeof coin?.twitter === "string" && coin.twitter ? coin.twitter : null,
    website: typeof coin?.website === "string" && coin.website ? coin.website : null,
    telegram: typeof coin?.telegram === "string" && coin.telegram ? coin.telegram : null,
    fingerprint: null,
  };

  // pump.fun launches are found through the dev's history; anything else (or a pump.fun record whose create
  // transaction isn't a pump.fun create, as for coins it lists from other launchpads) through its first pool.
  let found: { signature: string; tx: Awaited<ReturnType<typeof findCreation>> extends infer F ? F extends { tx: infer T } ? T : never : never } | null =
    coin && creator && createdMs ? await findCreation(rpc, creator, mint, Math.floor(createdMs / 1000)) : null;
  let launchpad: string | null = found ? "pump.fun" : null;
  let creationKind: "launch" | "first_pool" = "launch";
  if (!found) {
    const any = await findCreationAnywhere(rpc, mint).catch(() => null);
    if (any) {
      found = { signature: any.signature, tx: any.tx as never };
      launchpad = any.launchpad ?? launchpadOf(any.tx.transaction.message.accountKeys.map((k) => k.pubkey));
      creationKind = any.kind;
      if (any.pool) infra.add(any.pool);
    }
  }
  if (!coin && !found) return null; // not a coin we can place in time

  const supplyRaw = coin?.total_supply ?? (await rpc.call<{ value: { amount: string } }>("getTokenSupply", [mint]).then((r) => r.value.amount, () => null));
  const supply = BigInt(String(supplyRaw ?? "1000000000000000"));
  // Shares of the supply at launch: burns since then shrink today's (CA8q2m…: 985.9M now, 1B minted).
  let atLaunch = supply;
  const pctOf = (raw: bigint) => (atLaunch > 0n ? Number((raw * 1_000_000n) / atLaunch) / 10_000 : 0);

  const base: Omit<LaunchCheck, "score" | "lines"> = {
    version: VERSION, mint, checked_at: now, creation: null, launchpad, creation_kind: creationKind, slot_buyers: [], others_pct: 0, dev_pct: 0,
    next_slots: null, cosigned: [], jito_tips: 0, fast_exits: 0, metadata, not_evaluated: notEvaluated,
  };
  if (!found) {
    notEvaluated.push("creation transaction not found (neither in the dev's history nor through the coin's first pool)");
    return finish(base, []);
  }
  if (creationKind === "first_pool") notEvaluated.push("the launch itself (traced back to the coin's first pool, not its launch)");

  const { tx } = found;
  const feePayer = tx.transaction.message.accountKeys[0].pubkey;
  // Under 0.005 SOL is account rent (the mint, the curve's token account), not a fee or a prefund.
  // SOL into a token account inside the create transaction is wrapped SOL funding a pool's liquidity (a launch
  // straight into an AMM deposits it), not a payment to anyone.
  const txMeta = (tx as unknown as { meta: { preTokenBalances?: TokenBal[]; postTokenBalances?: TokenBal[] } }).meta;
  const txKeys = tx.transaction.message.accountKeys.map((k) => k.pubkey);
  const tokenAccts = new Set([...(txMeta.preTokenBalances ?? []), ...(txMeta.postTokenBalances ?? [])].map((b) => txKeys[b.accountIndex]));
  // SOL that only passes through is a swap, not a payment: on 26 Oct a PUMP-quoted launch (Ep1Ejf…) sent 6.7 SOL
  // to a wrapped-SOL account opened and closed inside the create transaction to buy PUMP, and the read said "paid
  // 6.700 SOL to BcoL…4Mxp". A payee keeps what it's sent; a pass-through ends the transaction no richer.
  const lam = (tx as unknown as { meta: { preBalances?: number[]; postBalances?: number[] } }).meta;
  const kept = new Map(txKeys.map((k, i) => [k, ((lam.postBalances?.[i] ?? 0) - (lam.preBalances?.[i] ?? 0)) / 1e9]));
  const sol = thirdPartySol(tx as never, feePayer).filter((t) => !infra.has(t.to) && !tokenAccts.has(t.to) && t.to !== mint && t.sol >= 0.005 && (kept.get(t.to) ?? t.sol) >= t.sol / 2);
  base.creation = { signature: found.signature, slot: tx.slot, block_time: tx.blockTime, fee_payer: feePayer, third_party_sol: sol };
  base.creation_v3 = true;

  // Launch-tool fingerprint (heuristic): the metadata host shares a distinctive prefix with a fee recipient.
  const h = metadata.uri_host?.toLowerCase().replace(/^www\./, "").split(".")[0] ?? "";
  if (h.length >= 4) {
    const hit = sol.find((t) => t.to.toLowerCase().startsWith(h.slice(0, 5)));
    if (hit) metadata.fingerprint = `metadata host ${metadata.uri_host} and fee recipient ${hit.to.slice(0, 8)}… share a prefix`;
  }

  const [slotTxs, next1, next2] = await Promise.all([getBlockTxs(rpc, tx.slot), getBlockTxs(rpc, tx.slot + 1), getBlockTxs(rpc, tx.slot + 2)]);
  if (!slotTxs) {
    notEvaluated.push("the creation block could not be read");
    return finish(base, []);
  }

  const s0 = slotBalances(slotTxs, mint);
  // The curve's vault: the whole supply is minted into it, so any owner that held ≥ half the supply at some point
  // in the slot is the vault (pump.fun's reported bonding_curve isn't always the token account's owner).
  for (const [w, peak] of s0.peak) if (peak * 2n >= supply) infra.add(w);
  // A coin bought out in its creation block migrates there too: the curve's remainder moves to the new pool, which
  // then sells to later buyers. On 27 Oct (CA8q2m…) that pool was read as a 12% buyer and the block summed to 101.4%.
  for (const h of s0.handoffs) if (infra.has(h.from)) { infra.add(h.to); base.bought_out = true; }
  for (const w of infra) if ((s0.peak.get(w) ?? 0n) > atLaunch) atLaunch = s0.peak.get(w)!;
  const holders = [...s0.balance.entries()].filter(([w, raw]) => raw > 0n && !infra.has(w));
  const dev = holders.find(([w]) => w === feePayer || w === creator);
  base.dev_pct = dev ? pctOf(dev[1]) : 0;
  const others = holders.filter(([w]) => w !== feePayer && w !== creator).sort((a, b) => (b[1] > a[1] ? 1 : -1));
  base.others_pct = pctOf(others.reduce((a, [, r]) => a + r, 0n));
  base.jito_tips = s0.tips.size;
  const buyerSet = new Set(holders.map(([w]) => w));
  base.cosigned = s0.cosigned.filter((c) => c.signers.filter((s) => buyerSet.has(s) || s === feePayer).length >= 2).slice(0, 5);

  // Fast exits: trace the biggest block-0 buyers' token accounts through the first two minutes.
  const ataOf = new Map<string, string>();
  for (const t of slotTxs) {
    for (const b of t.meta?.postTokenBalances ?? []) {
      if (b.mint === mint && b.owner && !ataOf.has(b.owner)) ataOf.set(b.owner, t.transaction.accountKeys[b.accountIndex]?.pubkey);
    }
  }
  const traced = others.slice(0, TRACE_WALLETS);
  const exitOf = (w: string) => (ataOf.get(w) ? timeToEmpty(rpc, ataOf.get(w)!, tx.blockTime).catch(() => null) : Promise.resolve(null));
  // The dev too: on 26 Oct a dev bought 17.5% in the create transaction and sold all of it within 9 s (Ep1Ejf…),
  // and the read only said "the dev's own first buy: 18.3%".
  const [devExit, ...exits] = await Promise.all([dev ? exitOf(dev[0]) : Promise.resolve(null), ...traced.map(([w]) => exitOf(w))]);
  base.fast_exits = exits.filter((e) => e !== null).length;
  if (others.length > TRACE_WALLETS) notEvaluated.push(`exit timing for ${others.length - TRACE_WALLETS} smaller block-0 buyers`);

  base.slot_buyers = [
    ...(dev ? [{ wallet: dev[0], pct: base.dev_pct, is_dev: true, exited_in_s: devExit, traced: !!ataOf.get(dev[0]), paid_jito_tip: s0.tips.has(dev[0]), buy_sig: s0.firstSig.get(dev[0]) }] : []),
    ...others.map(([w, raw], i) => ({
      wallet: w, pct: pctOf(raw), is_dev: false,
      exited_in_s: i < TRACE_WALLETS ? exits[i] : null, traced: i < TRACE_WALLETS, paid_jito_tip: s0.tips.has(w), buy_sig: s0.firstSig.get(w),
    })),
  ];

  if (next1 && next2) {
    const later = new Map<string, bigint>();
    for (const blk of [next1, next2]) {
      const sb = slotBalances(blk, mint);
      for (const [w, p] of sb.peak) if (p * 2n >= supply) infra.add(w);
      for (const [w, raw] of sb.balance) later.set(w, raw);
    }
    const snipers = [...later.entries()].filter(([w, raw]) => raw > 0n && !infra.has(w) && !buyerSet.has(w) && w !== feePayer && w !== creator);
    base.next_slots = { wallets: snipers.length, pct: pctOf(snipers.reduce((a, [, r]) => a + r, 0n)) };
  } else {
    notEvaluated.push("the two slots after creation");
  }

  return finish(base, others.map(([w]) => w));
}

function finish(base: Omit<LaunchCheck, "score" | "lines">, others: string[]): LaunchCheck {
  const c = base.creation;
  const ok = c !== null && !base.not_evaluated.includes("the creation block could not be read");
  const traced = base.slot_buyers.filter((b) => b.traced && !b.is_dev);
  const devOut = base.slot_buyers.find((b) => b.is_dev)?.exited_in_s ?? null;
  const blockShare = base.dev_pct + base.others_pct;
  const cosignWithDev = c ? base.cosigned.some((g) => g.signers.includes(c.fee_payer)) : false;
  const fundsBuyers = c ? c.third_party_sol.some((t) => others.includes(t.to)) : false;

  // check-skills bundle-detection table, adapted: pump.fun's dev buy is a separate tx, so "the creation
  // transaction funds those wallets" reads the create receipt's SOL transfers to block-0 buyers.
  const rows: ScoreRow[] = [
    { label: "Other wallets bought in the creation slot", points: 25, fired: ok && others.length > 0, evaluated: ok },
    { label: "A creation-slot transaction co-signed by the dev and a buyer", points: 25, fired: ok && cosignWithDev, evaluated: ok },
    { label: "The create transaction sent SOL to those buyers", points: 15, fired: ok && fundsBuyers, evaluated: ok },
    { label: "Dev + creation-slot buyers held ≥ 20% at the end of the slot", points: 15, fired: ok && blockShare >= 20, evaluated: ok },
    { label: "That share is ≥ 30%", points: 10, fired: ok && blockShare >= 30, evaluated: ok },
    {
      label: "Every traced block-0 buyer was out within 2 minutes",
      points: 10,
      fired: ok && traced.length > 0 && traced.every((b) => b.exited_in_s !== null),
      evaluated: ok && traced.length > 0,
    },
    { label: "The same wallets or amounts on another launch", points: 10, fired: false, evaluated: false },
  ];
  if (!base.not_evaluated.includes("the same wallets or amounts on another launch")) base.not_evaluated.push("the same wallets or amounts on another launch");
  const points = rows.filter((r) => r.fired).reduce((a, r) => a + r.points, 0);
  const evaluatedMax = rows.filter((r) => r.evaluated).reduce((a, r) => a + r.points, 0);

  const lines: string[] = [];
  if (ok) {
    if (others.length) {
      lines.push(`${others.length} wallet${others.length === 1 ? "" : "s"} besides the dev bought in the creation block, ending it with ${base.others_pct.toFixed(1)}% of supply.`);
    } else {
      lines.push("Nobody but the dev bought in the creation block.");
    }
    if (base.bought_out) lines.push("They bought out the whole pump.fun curve inside that block: the coin moved to its trading pool before its first second was over.");
    if (base.dev_pct > 0) lines.push(`The dev's own first buy: ${base.dev_pct.toFixed(1)}% of supply${devOut !== null ? `, all of it sold ${devOut <= 5 ? "within seconds" : `within ${devOut}s`}` : ""}.`);
    if (traced.length) {
      const fast = traced.filter((b) => b.exited_in_s !== null);
      if (fast.length) {
        const sec = Math.max(...fast.map((b) => b.exited_in_s!));
        lines.push(`${fast.length} of the ${traced.length} biggest block-0 buyers had sold out ${sec <= 5 ? "within seconds" : `within ${sec}s`} of launch.`);
      } else {
        lines.push(`None of the ${traced.length} biggest block-0 buyers sold out in the first 2 minutes.`);
      }
    }
    if (base.cosigned.length) lines.push(`${base.cosigned.length} creation-block transaction${base.cosigned.length === 1 ? " was" : "s were"} signed by several of these wallets together.`);
    if (base.jito_tips) lines.push(`${base.jito_tips} creation-block buyer${base.jito_tips === 1 ? "" : "s"} paid a Jito tip (a bundled transaction).`);
    if (base.next_slots && base.next_slots.wallets) lines.push(`${base.next_slots.wallets} more wallets bought in the next two blocks (${base.next_slots.pct.toFixed(1)}%).`);
    if (c && c.third_party_sol.length) lines.push(`The create transaction paid ${c.third_party_sol.map((t) => `${t.sol.toFixed(3)} SOL to ${t.to.slice(0, 4)}…${t.to.slice(-4)}`).join(", ")}.`);
  }
  if (base.metadata.fingerprint) lines.push(`Launch-tool fingerprint: ${base.metadata.fingerprint}.`);
  return { ...base, score: { points, evaluated_max: evaluatedMax, defined_max: 110, band: band(points), rows }, lines };
}

// ── persistence: a launch never changes, so a finished check is kept for good ──────────────────────

const KEY = (mint: string) => `launch:${mint}`;

/**
 * The wallet that launched the coin and made the dev buy, from a stored launch read, when it isn't the curve's
 * creator. pump.fun can name someone else as creator (the fee recipient): on 26 Oct (Ep1Ejf…) the curve named a
 * wallet that didn't exist yet while the signer bought 17.5% and sold it within 9 s, so the scan's dev held "0%".
 * Null without a stored read, without a dev buy, or when the two agree. Database only.
 */
export async function storedDeployer(mint: string, creator: string | null): Promise<string | null> {
  const c = db();
  if (!c) return null;
  const { data } = await c.from("wallet_facts").select("v").eq("key", KEY(mint)).maybeSingle();
  const v = data?.v as LaunchCheck | undefined;
  const payer = v?.creation?.fee_payer ?? null;
  if (!payer || payer === creator || !v?.slot_buyers.some((b) => b.is_dev && b.wallet === payer && b.pct > 0)) return null;
  return payer;
}

export async function getLaunchCheck(rpc: SolanaRpc, mint: string, cache: KV): Promise<LaunchCheck | null> {
  const memKey = `launchcheck:${mint}`;
  const mem = await cache.get<LaunchCheck>(memKey);
  if (mem) return mem;
  const c = db();
  if (c) {
    const { data } = await c.from("wallet_facts").select("v").eq("key", KEY(mint)).maybeSingle();
    const stored = data?.v as LaunchCheck | undefined;
    // Reads stored before 26 Oct are redone once: they named swaps' pass-through SOL as payments and never traced
    // the dev's own exit (see runLaunchCheck).
    // A block that sums to (nearly) the whole supply counted the coin's new pool as a buyer (bought out in its
    // creation block, CA8q2m… on 27 Oct): redone once with the pool set aside.
    const poolCounted = stored && stored.dev_pct + stored.others_pct >= 95 && !stored.bought_out;
    if (stored?.version === VERSION && (stored.creation_v3 || !stored.creation) && !poolCounted) {
      await cache.set(memKey, stored, 3600);
      return stored;
    }
  }
  const now = Math.floor(Date.now() / 1000);
  const check = await runLaunchCheck(rpc, mint, now);
  if (!check) return null;
  // Settled once the fast-exit window has closed and the block was read: keep it for good. Younger, cache briefly.
  const settled = check.creation !== null && now - check.creation.block_time > FAST_EXIT_S + 60 && !check.not_evaluated.includes("the creation block could not be read");
  await cache.set(memKey, check, settled ? 3600 : 60);
  if (settled && c) {
    await c.from("wallet_facts").upsert({ key: KEY(mint), v: check, exp: null, updated_at: new Date().toISOString() }, { onConflict: "key" });
    await rememberLaunch(check);
    // Which platforms the creation-block buyers trade through: snipers and bundlers have their tools too.
    await trackPlatforms(
      rpc,
      cache,
      check.slot_buyers.filter((b) => !b.is_dev && b.buy_sig).map((b) => ({ wallet: b.wallet, sig: b.buy_sig, at: check.creation!.block_time, context: "launch" as const })),
    ).catch(() => 0);
  }
  return check;
}

/** Write a settled launch's creation-block buyers into wallet memory (the dev's own buy excluded). */
export async function rememberLaunch(check: LaunchCheck): Promise<number> {
  if (!check.creation) return 0;
  const dev = check.creation.fee_payer;
  return recordSightings(
    check.slot_buyers
      .filter((b) => !b.is_dev)
      .map((b) => ({
        wallet: b.wallet,
        s: {
          kind: b.exited_in_s !== null ? ("fast_exit" as const) : ("bundle" as const),
          mint: check.mint,
          at: check.creation!.block_time,
          with: dev,
          pct: b.pct,
          exited_s: b.exited_in_s,
          sig: b.buy_sig ?? null,
          slot: check.creation!.slot,
        },
      })),
  );
}

/**
 * Attach what memory knows about each creation-block buyer. One wallet turning up in many creation blocks may be
 * a public sniper bot; several of THIS launch's buyers turning up TOGETHER in another launch's creation block is
 * a crew that travels: the same bundle wallets recycled. `crew` lists those other launches.
 */
export async function withMemory(check: LaunchCheck): Promise<LaunchCheck & { crew: Array<{ mint: string; shared: string[]; at: number; sig: string | null }> }> {
  const buyers = check.slot_buyers.filter((b) => !b.is_dev);
  if (!buyers.length) return { ...check, crew: [] };
  const seen = await getSightings(buyers.map((b) => b.wallet));
  const slot_buyers = check.slot_buyers.map((b) => (b.is_dev ? b : { ...b, seen_launches: bundleCount(seen.get(b.wallet), check.mint) }));
  const together = new Map<string, { shared: Set<string>; at: number; sig: string | null }>();
  for (const b of buyers) {
    for (const x of seen.get(b.wallet) ?? []) {
      if ((x.kind !== "bundle" && x.kind !== "fast_exit") || x.mint === check.mint) continue;
      const t = together.get(x.mint) ?? { shared: new Set<string>(), at: x.at, sig: x.sig ?? null };
      t.shared.add(b.wallet);
      together.set(x.mint, t);
    }
  }
  const crew = [...together]
    .filter(([, t]) => t.shared.size >= 2)
    .map(([mint, t]) => ({ mint, shared: [...t.shared], at: t.at, sig: t.sig }))
    .sort((a, b) => b.shared.length - a.shared.length || b.at - a.at);
  const repeat = slot_buyers.filter((b) => (b.seen_launches ?? 0) > 0);
  const lines = [...check.lines];
  if (crew.length) {
    const top = crew[0];
    lines.push(
      `${top.shared.length} of these block-0 buyers also bundled ${top.mint.slice(0, 4)}… together${crew.length > 1 ? `, and ${crew.length - 1} other launch${crew.length === 2 ? "" : "es"}` : ""}: the same wallets, recycled.`,
    );
  } else if (repeat.length) {
    lines.push(`${repeat.length} block-0 buyer${repeat.length === 1 ? " has" : "s have"} bought other launches' creation blocks too (snipers, or a crew we haven't seen together yet).`);
  }
  return { ...check, slot_buyers, lines, crew };
}
