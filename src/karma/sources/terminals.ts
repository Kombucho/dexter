import { getBase58Encoder } from "@solana/kit";
import type { KV } from "../cache";
import type { SolanaRpc } from "./solana";

/**
 * Which trading terminal placed a swap. A terminal leaves fingerprints in the transaction itself:
 *   relayer:    it pays its users' gas, so it is the fee payer while the trader only signs (Fomo).
 *   fee_wallet: it skims a share of every trade with a System transfer to its own wallet, inside the swap.
 *   program:    it routes the swap through its own on-chain program.
 *   token_fee:  it skims a share of the trade in TOKENS (an aggregator's platform fee, e.g. Jupiter's platformFeeBps,
 *               lands in a fee token account), so the fingerprint is that token account's OWNER.
 * A buy with none of these that calls a venue (pump.fun, PumpSwap, an AMM) straight from the trader's own signed tx
 * is "direct": an own-built bot. Those are grouped by the structural shape of the tx (directShapeOf).
 * A fingerprint only counts when many unrelated traders share it (scripts/terminals-study.ts measures that);
 * a name is attached only with evidence anyone can check (on-chain metadata, or a public open-source attribution: see
 * NAMED), otherwise it stays null ("unnamed terminal").
 */

export interface Terminal {
  id: string;
  name: string | null;
  kind: "fee_wallet" | "relayer" | "program" | "token_fee";
  address: string;
  evidence: string;
  /** Distinct front-running traders seen using it in the study sample (scripts/terminals-study.ts). */
  traders_seen: number;
}

/** Jito's tip accounts: paying one buys block priority, it says nothing about the app that built the trade. */
export const JITO_TIP_ACCOUNTS = new Set([
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
]);

/** Programs every swap touches whoever built it: plumbing and public DEXes/aggregators, never a terminal. */
export const STANDARD_PROGRAMS: Record<string, string> = {
  "11111111111111111111111111111111": "System",
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "SPL Token",
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: "Token-2022",
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: "Associated Token Account",
  ComputeBudget111111111111111111111111111111: "Compute Budget",
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: "Memo",
  Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo: "Memo v1",
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "pump.fun",
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: "PumpSwap",
  pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ: "pump.fun fees",
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: "Jupiter v6",
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: "Meteora DLMM",
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: "Meteora pools",
  cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: "Meteora DAMM v2",
  dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN: "Meteora DBC",
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium AMM v4",
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "Raydium CLMM",
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: "Raydium CPMM", // security.txt: raydium-cp-swap
  LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj: "Raydium LaunchLab",
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "Orca Whirlpool",
  // Routers and venues named by their own on-chain metadata (read by scripts/terminals-study.ts, 2026-10-14):
  DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH: "swap_orchestrator router", // Anchor IDL name
  proVF4pMXVaYqmy4NjniPh4pqKNfMmsihgd4wdkCX3u: "OKX DEX Router", // Anchor IDL name
  REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2: "Byreal CLMM", // security.txt: byreal-clmm
  "9H6tua7jkLhdm3w8BvgpTn5LZNU7g4ZynDmCiNN3q6Rp": "HumidiFi", // security.txt: HumidiFi (temporal.xyz)
  MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms: "Manifest", // security.txt: manifest (manifest.trade)
  L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95: "Lighthouse", // security.txt: Lighthouse Protocol (tx assertion guard, not a terminal)
  FqGg2Y1FNxMiGd51Q6UETixQWkF5fB92MysbYogRJb3P: "Hawksight", // security.txt: Hawksight Index Yield Farming
};

/** Program accounts that can gain lamports in passing (rent, sysvars): never a fee wallet. */
const NEVER_RECIPIENT = new Set([
  "SysvarRent111111111111111111111111111111111",
  "SysvarC1ock11111111111111111111111111111111",
  "So11111111111111111111111111111111111111112",
]);

/** A fee is a skim, not the trade: 0.0001–0.5 SOL. */
export const FEE_MIN_LAMPORTS = 100_000;
export const FEE_MAX_LAMPORTS = 500_000_000;

/**
 * One swap boiled down to what fingerprints a terminal. Raw on purpose (no judgement about which programs are
 * standard), so a better program list never needs a re-fetch. Cached forever: a finalized tx never changes.
 */
export interface TxFacts {
  fee_payer: string;
  signers: string[];
  /** System transfers inside the tx (top-level and inner). */
  transfers: Array<{ from: string; to: string; lamports: number }>;
  /** Every account whose SOL balance changed, with the change. */
  deltas: Array<{ account: string; lamports: number }>;
  top_programs: string[];
  inner_programs: string[];
  /** Accounts handed to each program's instructions (top-level and inner). */
  program_accounts: Record<string, string[]>;
  memos: string[];
  /** Token balance changes (post − pre, UI units) per token account, with the account's owner and mint. */
  token_deltas: Array<{ account: string; owner: string; mint: string; delta: number }>;
  /** ComputeBudget settings: unit limit, and unit price in micro-lamports per CU. Null when not set. */
  cu_limit: number | null;
  cu_price: number | null;
  /** "Program log:" lines, prefixed with the first 6 chars of the program that logged them (max 30). */
  logs: string[];
  failed: boolean;
}

interface ParsedIx {
  programId: string;
  program?: string;
  parsed?: unknown;
  accounts?: string[];
  data?: string;
}

interface TokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string; decimals: number };
}

interface ParsedTx {
  blockTime: number | null;
  meta: {
    err: unknown;
    preBalances: number[];
    postBalances: number[];
    innerInstructions?: Array<{ index: number; instructions: ParsedIx[] }>;
    logMessages?: string[] | null;
    preTokenBalances?: TokenBalance[] | null;
    postTokenBalances?: TokenBalance[] | null;
  } | null;
  transaction: {
    message: {
      accountKeys: Array<{ pubkey: string; signer: boolean; writable: boolean }>;
      instructions: ParsedIx[];
    };
  };
}

/** Aggregators route a swap through the venues; their own accounts include a terminal's commission account. */
const ROUTERS = new Set(["JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH", "proVF4pMXVaYqmy4NjniPh4pqKNfMmsihgd4wdkCX3u"]);
const PLUMBING = new Set(["System", "SPL Token", "Token-2022", "Associated Token Account", "Compute Budget", "Memo", "Memo v1"]);
/** Venue programs (curves, AMMs) whose instruction accounts are pools, protocol fee and creator vaults, not people. */
const DEX = new Set(Object.keys(STANDARD_PROGRAMS).filter((p) => !PLUMBING.has(STANDARD_PROGRAMS[p]) && !ROUTERS.has(p)));

export function factsOf(tx: ParsedTx): TxFacts {
  const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey);
  const all: ParsedIx[] = [...tx.transaction.message.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap((g) => g.instructions)];
  const transfers: TxFacts["transfers"] = [];
  const programAccounts = new Map<string, Set<string>>();
  const memos: string[] = [];
  for (const ix of all) {
    if (ix.program === "system" && ix.parsed && typeof ix.parsed === "object") {
      const p = ix.parsed as { type?: string; info?: { source?: string; destination?: string; lamports?: number } };
      if ((p.type === "transfer" || p.type === "transferWithSeed") && p.info?.source && p.info.destination)
        transfers.push({ from: p.info.source, to: p.info.destination, lamports: Number(p.info.lamports ?? 0) });
    }
    if (ix.program === "spl-memo" && typeof ix.parsed === "string") memos.push(ix.parsed.slice(0, 200));
    if (ix.accounts?.length) {
      const set = programAccounts.get(ix.programId) ?? new Set<string>();
      ix.accounts.forEach((a) => set.add(a));
      programAccounts.set(ix.programId, set);
    }
  }
  const pre = tx.meta?.preBalances ?? [];
  const post = tx.meta?.postBalances ?? [];
  const deltas = keys.map((account, i) => ({ account, lamports: (post[i] ?? 0) - (pre[i] ?? 0) })).filter((d) => d.lamports !== 0);
  const uniq = (xs: string[]) => [...new Set(xs)];
  // Token balance changes: an account missing on one side had 0 there (created or closed in this tx).
  const tok = new Map<number, { mint: string; owner: string; decimals: number; pre: bigint; post: bigint }>();
  for (const [side, list] of [["pre", tx.meta?.preTokenBalances], ["post", tx.meta?.postTokenBalances]] as const)
    for (const b of list ?? []) {
      const e = tok.get(b.accountIndex) ?? { mint: b.mint, owner: b.owner ?? "", decimals: b.uiTokenAmount.decimals, pre: 0n, post: 0n };
      e[side] = BigInt(b.uiTokenAmount.amount);
      if (!e.owner && b.owner) e.owner = b.owner;
      tok.set(b.accountIndex, e);
    }
  const token_deltas = [...tok]
    .filter(([, e]) => e.post !== e.pre)
    .map(([i, e]) => ({ account: keys[i], owner: e.owner, mint: e.mint, delta: Number(e.post - e.pre) / 10 ** e.decimals }));
  // ComputeBudget instructions come back unparsed: byte 0 is the instruction (2 = unit limit u32, 3 = unit price u64).
  let cu_limit: number | null = null;
  let cu_price: number | null = null;
  for (const ix of tx.transaction.message.instructions) {
    if (ix.programId !== "ComputeBudget111111111111111111111111111111" || !ix.data) continue;
    try {
      const b = Buffer.from(getBase58Encoder().encode(ix.data));
      if (b[0] === 2 && b.length >= 5) cu_limit = b.readUInt32LE(1);
      if (b[0] === 3 && b.length >= 9) cu_price = Number(b.readBigUInt64LE(1));
    } catch {}
  }
  // Log lines between "Program X invoke" and its end belong to X.
  const logs: string[] = [];
  const stack: string[] = [];
  for (const line of tx.meta?.logMessages ?? []) {
    const inv = /^Program (\w+) invoke/.exec(line);
    if (inv) stack.push(inv[1]);
    else if (/^Program \w+ (success|failed)/.test(line)) stack.pop();
    else if (line.startsWith("Program log:") && stack.length && logs.length < 30) logs.push(`${stack[stack.length - 1].slice(0, 6)}: ${line.slice(13, 140)}`);
  }
  return {
    fee_payer: keys[0],
    signers: tx.transaction.message.accountKeys.filter((k) => k.signer).map((k) => k.pubkey),
    transfers,
    deltas,
    top_programs: uniq(tx.transaction.message.instructions.map((i) => i.programId)),
    inner_programs: uniq((tx.meta?.innerInstructions ?? []).flatMap((g) => g.instructions.map((i) => i.programId))),
    program_accounts: Object.fromEntries([...programAccounts].map(([k, v]) => [k, [...v]])),
    memos,
    token_deltas,
    cu_limit,
    cu_price,
    logs,
    failed: !!tx.meta?.err,
  };
}

/** Accounts handed to a venue (curve/AMM) instruction: pool vaults, protocol fee and creator vaults. */
export function poolAccountsOf(f: TxFacts): Set<string> {
  const out = new Set<string>();
  for (const [p, accts] of Object.entries(f.program_accounts)) if (DEX.has(p)) accts.forEach((a) => out.add(a));
  return out;
}

/** Top-level programs that are neither plumbing nor a public venue/router: the candidates for a terminal's own program. */
export function customProgramsOf(f: TxFacts): string[] {
  return f.top_programs.filter((p) => !(p in STANDARD_PROGRAMS));
}

/** v3 added token balance changes and ComputeBudget settings. */
export const txFactsKey = (sig: string) => `txterm:v3:${sig}`;

const inflight = new Map<string, Promise<TxFacts | null>>();

/** One cached jsonParsed getTransaction per signature. Null when the RPC can't produce it (a miss isn't cached). */
export function txFacts(rpc: SolanaRpc, sig: string, cache: KV): Promise<TxFacts | null> {
  const key = txFactsKey(sig);
  const running = inflight.get(key);
  if (running) return running;
  const p = (async () => {
    const hit = await cache.get<TxFacts>(key);
    if (hit) return hit;
    for (let attempt = 0; attempt < 2; attempt++) {
      const tx = await rpc
        .call<ParsedTx | null>("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "finalized" }])
        .catch(() => null);
      if (tx?.meta) {
        const f = factsOf(tx);
        await cache.set(key, f);
        return f;
      }
    }
    return null;
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Fee-sized System transfers out of the trader (or whoever paid for the tx) to someone else: the skim candidates. */
export function feeTransfersOf(f: TxFacts, trader: string): Array<{ to: string; lamports: number }> {
  const payers = new Set([trader, f.fee_payer, ...f.signers]);
  const pool = poolAccountsOf(f);
  const by = new Map<string, number>();
  for (const t of f.transfers)
    if (payers.has(t.from) && !payers.has(t.to) && !JITO_TIP_ACCOUNTS.has(t.to) && !TIP_SERVICES[t.to] && !pool.has(t.to) && !NEVER_RECIPIENT.has(t.to) && !(t.to in STANDARD_PROGRAMS))
      by.set(t.to, (by.get(t.to) ?? 0) + t.lamports);
  return [...by].filter(([, l]) => l >= FEE_MIN_LAMPORTS && l <= FEE_MAX_LAMPORTS).map(([to, lamports]) => ({ to, lamports }));
}

export const WSOL = "So11111111111111111111111111111111111111112";

/** SOL the trader put into the swap: lamports that left the wallet plus wrapped SOL spent from an existing balance. */
export function solSpentOf(f: TxFacts, trader: string): number {
  const lamports = f.deltas.find((d) => d.account === trader)?.lamports ?? 0;
  const wsol = (f.token_deltas ?? []).filter((t) => t.owner === trader && t.mint === WSOL).reduce((a, t) => a + t.delta, 0);
  return Math.max(0, -lamports) / 1e9 + Math.max(0, -wsol);
}

/** Token amount of `mint` the trader received in this tx. */
function receivedOf(f: TxFacts, trader: string, mint: string): number {
  return (f.token_deltas ?? []).filter((t) => t.owner === trader && t.mint === mint && t.delta > 0).reduce((a, t) => a + t.delta, 0);
}

/**
 * Token-denominated skim candidates: a token account whose balance grew, owned by someone who is not the trader,
 * the fee payer, a signer, a venue's pool/vault/fee account, a known program or a Jito tip account. `share` is the
 * amount over what the trader got of the same token (fee taken from the output), or over the SOL spent when the
 * fee is wrapped SOL (taken from the input). Shares above 5% aren't a skim (a transfer, a split order).
 */
export function tokenFeesOf(f: TxFacts, trader: string, solSpent?: number): Array<{ owner: string; account: string; mint: string; amount: number; share: number; base: "output" | "input_sol" }> {
  const payers = new Set([trader, f.fee_payer, ...f.signers]);
  const pool = poolAccountsOf(f);
  const programs = new Set([...f.top_programs, ...f.inner_programs]);
  const out: ReturnType<typeof tokenFeesOf> = [];
  for (const t of f.token_deltas ?? []) {
    if (t.delta <= 0 || !t.owner || payers.has(t.owner) || pool.has(t.account) || pool.has(t.owner)) continue;
    if (t.owner in STANDARD_PROGRAMS || programs.has(t.owner) || JITO_TIP_ACCOUNTS.has(t.owner) || TIP_SERVICES[t.owner] || NEVER_RECIPIENT.has(t.owner)) continue;
    const isSol = t.mint === WSOL;
    const base = isSol ? (solSpent ?? solSpentOf(f, trader)) : receivedOf(f, trader, t.mint);
    if (!(base > 0)) continue;
    const share = t.delta / base;
    if (share > 0.05) continue;
    out.push({ owner: t.owner, account: t.account, mint: t.mint, amount: t.delta, share, base: isSol ? "input_sol" : "output" });
  }
  return out;
}

/**
 * Non-Jito landing services, by tip account: their tips are fixed-size SOL transfers, not a terminal's skim.
 * Lists copied from each service's own docs (2026-10-14): Helius Sender (helius.dev/docs/sending-transactions/sender),
 * Astralane (astralane.gitbook.io/docs/low-latency/endpoints-and-configs). Nozomi's list couldn't be fetched: left out.
 */
export const TIP_SERVICES: Record<string, string> = Object.fromEntries([
  ...[
    "4ACfpUFoaSD9bfPdeu6DBt89gB6ENTeHBXCAi87NhDEE", "D2L6yPZ2FmmmTKPgzaMKdhu6EWZcTpLy1Vhx8uvZe7NZ", "9bnz4RShgq1hAnLnZbP8kbgBg1kEmcJBYQq3gQbmnSta",
    "5VY91ws6B2hMmBFRsXkoAAdsPHBJwRfBht4DXox3xkwn", "2nyhqdwKcJZR2vcqCyrYsaPVdAnFoJjiksCXJ7hfEYgD", "2q5pghRs6arqVjRvT5gfgWfWcHWmw1ZuCzphgd5KfWGJ",
    "wyvPkWjVZz1M8fHQnMMCDTQDbkManefNNhweYk5WkcF", "3KCKozbAaF75qEU33jtzozcJ29yJuaLJTy2jFdzUY8bT", "4vieeGHPYPG2MmyPRcYjdiDmmhN3ww7hsFNap8pVN3Ey",
    "4TQLFNWK8AovT1gFvda5jfw2oJeRMKEmw7aH6MGBJ3or",
  ].map((a) => [a, "helius"]),
  ...[
    "astrazznxsGUhWShqgNtAdfrzP2G83DzcWVJDxwV9bF", "astra4uejePWneqNaJKuFFA8oonqCE1sqF6b45kDMZm", "astra9xWY93QyfG6yM8zwsKsRodscjQ2uU2HKNL5prk",
    "astraRVUuTHjpwEVvNBeQEgwYx9w9CFyfxjYoobCZhL", "astraEJ2fEj8Xmy6KLG7B3VfbKfsHXhHrNdCQx7iGJK", "astraubkDw81n4LuutzSQ8uzHCv4BhPVhfvTcYv8SKC",
    "astraZW5GLFefxNPAatceHhYjfA1ciq9gvfEg2S47xk", "astrawVNP4xDBKT7rAdxrLYiTSTdqtUr63fSMduivXK", "AstrA1ejL4UeXC2SBP4cpeEmtcFPZVLxx3XGKXyCW6to",
    "AsTra79FET4aCKWspPqeSFvjJNyp96SvAnrmyAxqg5b7", "AstrABAu8CBTyuPXpV4eSCJ5fePEPnxN8NqBaPKQ9fHR", "AsTRADtvb6tTmrsqULQ9Wji9PigDMjhfEMza6zkynEvV",
    "AsTRAEoyMofR3vUPpf9k68Gsfb6ymTZttEtsAbv8Bk4d", "AStrAJv2RN2hKCHxwUMtqmSxgdcNZbihCwc1mCSnG83W", "Astran35aiQUF57XZsmkWMtNCtXGLzs8upfiqXxth2bz",
    "AStRAnpi6kFrKypragExgeRoJ1QnKH7pbSjLAKQVWUum", "ASTRaoF93eYt73TYvwtsv6fMWHWbGmMUZfVZPo3CRU9C",
  ].map((a) => [a, "astralane"]),
]);

/** Where the trader's priority tip went: "jito", another tip service's family, or "none". */
export function tipFamilyOf(f: TxFacts, trader: string): string {
  const payers = new Set([trader, f.fee_payer, ...f.signers]);
  const fams = new Set<string>();
  for (const t of f.transfers) {
    if (!payers.has(t.from)) continue;
    if (JITO_TIP_ACCOUNTS.has(t.to)) fams.add("jito");
    else if (TIP_SERVICES[t.to]) fams.add(TIP_SERVICES[t.to]);
  }
  return fams.size ? [...fams].sort().join("+") : "none";
}

/** Venue programs (curves and AMMs), callable straight from a wallet. */
export const VENUES = DEX;
const SHORT: Record<string, string> = {
  System: "sys", "SPL Token": "tok", "Token-2022": "tok22", "Associated Token Account": "ata", Memo: "memo", "Memo v1": "memo",
  "pump.fun": "pump", PumpSwap: "pswap", "pump.fun fees": "pfee", "Jupiter v6": "jup", "swap_orchestrator router": "orch", "OKX DEX Router": "okx",
};
const decade = (x: number) => `1e${Math.floor(Math.log10(x))}`;
/** Two significant figures, in k: 123456 → "120k". */
const sig2k = (x: number) => {
  const m = 10 ** Math.max(0, Math.floor(Math.log10(x)) - 1);
  const r = Math.round(x / m) * m;
  return r >= 1000 ? `${r / 1000}k` : String(r);
};

/**
 * An own-built bot's buy: the trader's own signed tx calls a venue (curve/AMM) top-level, no relayer, no program
 * of a terminal, no proportional fee in SOL or tokens. A public aggregator (Jupiter, OKX, the swap_orchestrator
 * router) called top-level with no fee at all counts too (an API script, shape prefixed by the router), since no
 * platform sits in between. Returns its structural shape, so the same bot (or the same open-source bot) groups:
 * the top-level programs, the tip family, the CU price decade and CU limit. Null when the tx isn't direct.
 */
export function directShapeOf(f: TxFacts, trader: string): string | null {
  if (!f.signers.includes(trader)) return null;
  if (BY_ADDRESS.get(f.fee_payer)?.kind === "relayer") return null;
  if (!f.top_programs.some((p) => VENUES.has(p) || ROUTERS.has(p))) return null;
  if (f.top_programs.some((p) => !(p in STANDARD_PROGRAMS))) return null;
  const spent = solSpentOf(f, trader);
  // A third party taking a proportional-looking cut (0.2–2% of the SOL in) means an unknown terminal, not a bot.
  if (spent > 0 && feeTransfersOf(f, trader).some((t) => t.lamports / 1e9 / spent >= 0.002 && t.lamports / 1e9 / spent <= 0.02)) return null;
  if (tokenFeesOf(f, trader, spent).some((t) => t.share >= 0.0005)) return null;
  const progs = [...new Set(f.top_programs.filter((p) => p !== "ComputeBudget111111111111111111111111111111").map((p) => SHORT[STANDARD_PROGRAMS[p]] ?? STANDARD_PROGRAMS[p].toLowerCase().replace(/[^a-z0-9]+/g, "")))].sort();
  const price = f.cu_price ? `p${decade(f.cu_price)}` : "p0";
  const limit = f.cu_limit ? `l${sig2k(f.cu_limit)}` : "l-";
  const payer = f.fee_payer === trader ? "" : "|gas:other";
  return `${progs.join("+")}|${tipFamilyOf(f, trader)}|${price}|${limit}${payer}`;
}

export const FOMO_RELAYER = "AgmLJBMDCqWynYnQiPCuj9ewsNNsBJXyzoUhD9LJzN51";

const STUDY = "terminals-study 2026-10-14: 800 front-run buys, 758 traders, 41 callers";
const VANITY = (prefix: string) => `vanity prefix "${prefix}" (grindable, so not proof of who runs it)`;

/**
 * Fingerprints measured by scripts/terminals-study.ts on front-run buys around the side-wallet hunt's calls.
 * Entries sharing an id are one terminal: the addresses co-occur in the same transactions (union of relayer,
 * proportional fee wallet, token-fee owner and top-level program). Order matters only within classify(): relayer,
 * then fee wallet, then token fee, then program. `name` is set only where the tx or the program's own on-chain metadata says it.
 */
export const TERMINALS: Terminal[] = [
  {
    id: "fomo",
    name: "Fomo",
    kind: "relayer",
    address: FOMO_RELAYER,
    evidence: `Fomo's gas relayer: fee payer of every in-app trade (src/lib/karma/callouts.ts, measured 2026-10-13). ${STUDY}: fee payer of 107 buys by 107 traders, 33 callers.`,
    traders_seen: 107,
  },
  // Unnamed terminal "6Vo3": one top-level swap program (instructions BondingCurveV3 / PumpSwapV3 / PumpSwapJupiter),
  // 40 of its users are gasless (relayer FHpc… pays). No SOL skim seen: it may be a shared router rather than an app.
  {
    id: "term-6Vo3",
    name: null,
    kind: "relayer",
    address: "FHpcNSe6tb2n15bAdq4BkeYWGyZKFD7yLYrH92ng7wCT",
    evidence: `${STUDY}: fee payer (gas relayer) of 41 buys by 40 traders, 24 callers; every one routed through program 6Vo3245e…. No on-chain name.`,
    traders_seen: 40,
  },
  {
    id: "term-6Vo3",
    name: null,
    kind: "program",
    address: "6Vo3245eszAb5wuqEMw8mGdbfRUdKbHhDHP5LcaGuTAB",
    evidence: `${STUDY}: top-level program of 163 buys by 162 traders, 35 callers; no security.txt, no Anchor IDL; no SOL fee transfer seen.`,
    traders_seen: 162,
  },
  // Unnamed terminal "FLASH": own program + a 1.02% skim rotated over (at least) 8 fee wallets.
  { id: "term-FLASH", name: null, kind: "program", address: "FLASHX8DrLbgeR8FcfNV1F5krxYcYMUdBkrP1EPBtxB9", evidence: `${STUDY}: top-level program of 143 buys by 142 traders, 36 callers; every buy pays a 1.02% fee to one of the fee wallets below. ${VANITY("FLASH")}. No security.txt / IDL.`, traders_seen: 142 },
  ...(
    [
      ["3PvqoztjnRxaAiFmLuEfqZkU4GSbjUareks8S2xCZaTa", 23],
      ["ECDrSz47nXihe5kyK4oWEePPsPi9qz6u5d6Fa2sDj3uM", 23],
      ["BfFX9rUm8qTZiZjmeq9BktWVTNuG3YWMc5AvkrCKJike", 18],
      ["EqGzowSp6cKAsMSRyyrFTaBxnZEVeNY81LC18YFy8Cx9", 17],
      ["5vPNE6VFyXmCmzmWotdxmRk57LEWiXxuAfZL3hKbi2LH", 17],
      ["HkJYryz2BNeMQfuuSWDYktWt5fZLV26eK6nqu7EJycoG", 16],
      ["2ApLdwLrGayEmxgpLX9BTR47Q2QprfMg5SpjrLeaK8s7", 14],
      ["3Tu1Y9aNveLFN4WTAwnAwXL6tbUp5MMe3RxyybG4jTAS", 9],
    ] as const
  ).map(([address, n]): Terminal => ({ id: "term-FLASH", name: null, kind: "fee_wallet", address, evidence: `${STUDY}: receives a 1.02% (p25–p75 1.02–1.02%) SOL skim from ${n} distinct traders, always alongside program FLASHX8D….`, traders_seen: n })),
  // Unnamed terminal "GMGN-vanity": two programs (GMgnVFR8… Buy on the curve, GMGNreQc… Swap on AMMs) and a 1.01%
  // skim to rotating fee wallets, also taken on direct PumpSwap buys that skip its programs.
  { id: "term-GMGN", name: null, kind: "program", address: "GMgnVFR8Jb39LoXsEVzb3DvBy3ywCmdmJquHUy1Lrkqb", evidence: `${STUDY}: top-level program (log "Instruction: Buy") of 11 buys by 11 traders, paying the 1.01% fee wallets below. ${VANITY("GMgn")}. No security.txt / IDL.`, traders_seen: 11 },
  { id: "term-GMGN", name: null, kind: "program", address: "GMGNreQcJFufBiCTLDBgKhYEfEe9B454UjpDr5CaSLA1", evidence: `${STUDY}: top-level program (log "Instruction: Swap") of 10 buys by 10 traders, paying the same 1.01% fee wallets. ${VANITY("GMGN")}. No security.txt / IDL.`, traders_seen: 10 },
  ...(
    [
      ["dBhdrmwBkRa66XxBuAK4WZeZnsZ6bHeHCCLXa3a8bTJ", 12],
      ["DXfkEGoo6WFsdL7x6gLZ7r6Hw2S6HrtrAQVPWYx2A1s9", 7],
      ["3t9EKmRiAUcQUYzTZpNojzeGP1KBAVEEbDNmy6wECQpK", 7],
      ["ByRRgnZenY6W2sddo1VJzX9o4sMU4gPDUkcmgrpGBxRy", 6],
      ["6TxjC5wJzuuZgTtnTMipwwULEbMPx5JPW3QwWkdTGnrn", 5],
      ["HeZVpHj9jLwTVtMMbzQRf6mLtFPkWNSg11o68qrbUBa3", 4],
      ["DymeoWc5WLNiQBaoLuxrxDnDRvLgGZ1QGsEoCAM7Jsrx", 4],
    ] as const
  ).map(([address, n]): Terminal => ({ id: "term-GMGN", name: null, kind: "fee_wallet", address, evidence: `${STUDY}: receives a 1.01% SOL skim from ${n} distinct traders; co-occurs with programs GMgnVFR8… / GMGNreQc….`, traders_seen: n })),
  // Unnamed terminal "term9": nonce-validated router + one 1.02% fee wallet.
  { id: "term-term9", name: null, kind: "program", address: "term9YPb9mzAsABaqN71A4xdbxHmpBNZavpBiQKZzN3", evidence: `${STUDY}: top-level program (ValidateNonce, RouteOpen, Route, RouteClose) of 20 buys by 20 traders, 18 callers. ${VANITY("term")}. No security.txt / IDL.`, traders_seen: 20 },
  { id: "term-term9", name: null, kind: "fee_wallet", address: "J5XGHmzrRmnYWbmw45DbYkdZAU2bwERFZ11qCDXPvFB5", evidence: `${STUDY}: receives a 1.02% SOL skim from 19 distinct traders, always with program term9YPb….`, traders_seen: 19 },
  // Small clusters (3–4 traders each): kept because they pair a program with a proportional fee wallet.
  { id: "term-b1oom", name: null, kind: "program", address: "b1oomGGqPKGD6errbyfbVMBuzSC8WtAAYo8MwNafWW1", evidence: `${STUDY}: top-level program of 4 buys by 4 traders, each paying 1.01% to 7HeD6s…. ${VANITY("b1oom")}.`, traders_seen: 4 },
  { id: "term-b1oom", name: null, kind: "fee_wallet", address: "7HeD6sLLqAnKVRuSfc1Ko3BSPMNKWgGTiWLKXJF31vKM", evidence: `${STUDY}: 1.01% SOL skim from 4 distinct traders, with program b1oomGGq….`, traders_seen: 4 },
  { id: "term-troy", name: null, kind: "program", address: "troyXT7Ty3s2rjJe4bqWaroUrS4Fjd8rbHHNHxcACF4", evidence: `${STUDY}: top-level program (FeeTransfer / FeeTransferWithTip) of 4 buys by 4 traders, ~1% fee. ${VANITY("troy")}.`, traders_seen: 4 },
  { id: "term-Maestro", name: null, kind: "program", address: "MaestroAAe9ge5HTc64VbBQZ6fP77pwvrhM8i1XWSAx", evidence: `${STUDY}: top-level program of 3 buys by 3 traders, each paying 1.01% to MaestroUL88…. ${VANITY("Maestro")} on both program and fee wallet.`, traders_seen: 3 },
  { id: "term-Maestro", name: null, kind: "fee_wallet", address: "MaestroUL88UBnZr3wfoN7hqmNWFi3ZYCGqZoJJHE36", evidence: `${STUDY}: 1.01% SOL skim from 3 distinct traders, with program MaestroAAe9….`, traders_seen: 3 },
  { id: "debot", name: "debot_router", kind: "program", address: "G7MVcM9YzGxrmLtmobUgyt8A6WhQ2dgQX3aSJcPejdEp", evidence: `${STUDY}: top-level program of 3 buys by 3 traders (logs commission_rate: 100). Name from its on-chain Anchor IDL: "debot_router".`, traders_seen: 3 },
  { id: "debot", name: "debot_router", kind: "token_fee", address: "D6q3gbhZEoL3GM6p4ReHWgfKMgMAyrDXNbLMbayYouUc", evidence: `${STUDY}: owner of a wrapped-SOL fee account taking 1.02% of the SOL in from 2 distinct traders, inside debot_router (G7MVcM9Y…) buys.`, traders_seen: 2 },
  // Lone proportional fee wallets: a stable share across unrelated traders, no program or relayer to pair with.
  { id: "term-Af35", name: null, kind: "fee_wallet", address: "Af35pWcCUZkXYpTGpEbakhrhtV1q86LTDF9hNmHiccph", evidence: `${STUDY}: 0.51% (p25–p75 0.50–0.51%) SOL skim from 4 distinct traders, 4 callers; direct venue calls.`, traders_seen: 4 },
  { id: "term-GMGN", name: null, kind: "fee_wallet", address: "7sHXjs1j7sDJGVSMSPjD1b4v3FD6uRSvRWfhRdfv5BiA", evidence: `${STUDY}: 1.01% SOL skim from 4 distinct traders on direct PumpSwap buys (same rate and tip accounts as term-GMGN, but never seen with its programs).`, traders_seen: 4 },
  // Token-fee terminals: a platform fee paid in wrapped SOL to a fee token account, clustered by that account's OWNER.
  // Unnamed terminal "3LoA": one app routing through three public aggregators (Jupiter RouteV2, OKX SwapTob, the
  // swap_orchestrator router), charging 0.1% or 0.5% of the SOL in (two tiers, both seen on the same fee wallet),
  // with simulated, non-round CU limits. Fee owners are plain system wallets (no Jupiter referral account, no name).
  ...(
    [
      ["3LoAYHuSd7Gh8d7RTFnhvYtiTiefdZ5ByamU42vkzd76", 7, "linked by shared traders"],
      ["7iWnBRRhBCiNXXPhqiGzvvBkKrvFSWqqmxRyu9VyYBxE", 6, "linked by shared traders"],
      ["HU23r7UoZbqTUuh3vA7emAGztFtqwTeVips789vqxxBw", 2, "linked by shared traders"],
      ["DSN3j1ykL3obAVNv7ZX49VsFCPe4LqzxHnmtLiPwY6xg", 3, "joined by shape: same 0.1%/0.5% tiers, same Jupiter+OKX routing, simulated CU limits"],
      ["HFqp6ErWHY6Uzhj8rFyjYuDya2mXUpYEk8VW75K9PSiY", 3, "joined by shape: same 0.1%/0.5% tiers, same Jupiter+swap_orchestrator routing, simulated CU limits"],
      ["6Gfahmxqn1VfJE1rZ3JsDZdztUKMc4F8bjR9pfu1XhWZ", 2, "joined by shape: same 0.5% tier on Jupiter, simulated CU limits"],
    ] as const
  ).map(([address, n, how]): Terminal => ({ id: "term-3LoA", name: null, kind: "token_fee", address, evidence: `${STUDY}: owner of a wrapped-SOL fee account taking 0.1% or 0.5% of the SOL in from ${n} distinct traders, via Jupiter / OKX / swap_orchestrator; ${how}. Plain system wallet, no on-chain name.`, traders_seen: n })),
  // Unnamed terminal "9yj3": 0.86% (p25–p75 0.86–0.87%) of the SOL in, through Jupiter.
  { id: "term-9yj3", name: null, kind: "token_fee", address: "9yj3zvLS3fDMqi1F8zhkaWfq8TZpZWHe6cz1Sgt7djXf", evidence: `${STUDY}: owner of a wrapped-SOL fee account taking 0.86% (p25–p75 0.86–0.87%) of the SOL in from 5 distinct traders, 6 buys, via Jupiter SharedAccountsRoute/RouteV2. Plain system wallet, no on-chain name.`, traders_seen: 5 },
  // Unnamed terminal "3Cgv": 0.1% of the SOL in through Jupiter, every buy carrying a random 40-char memo.
  ...(
    [
      ["3CgvbiM3op4vjrrjH2zcrQUwsqh5veNVRjFCB9N6sRoD", 3],
      ["GP8StUXNYSZjPikyRsvkTbvRV1GBxMErb59cpeCJnDf1", 2],
    ] as const
  ).map(([address, n]): Terminal => ({ id: "term-3LoA", name: null, kind: "token_fee", address, evidence: `${STUDY}: owner of a wrapped-SOL fee account taking 0.10% of the SOL in from ${n} distinct traders via Jupiter RouteV2; the two owners share a random 40-character memo per buy. No on-chain name.`, traders_seen: n })),
  // Unnamed terminal "Avea": own top-level program + a 0.6–0.8% wrapped-SOL fee to rotating owners.
  { id: "term-Avea", name: null, kind: "program", address: "AveaiuA1emN71q9mS2QQ9BEWNAAHmp8sHSvwLFHQjufM", evidence: `${STUDY}: top-level program of 5 buys by 4 traders, paying a wrapped-SOL fee (0.61–0.82% of the SOL in) to the owners below. No security.txt / IDL.`, traders_seen: 4 },
  { id: "term-Avea", name: null, kind: "token_fee", address: "2416yFoX5ep69Ae8u4EoWN2b1jRMC8diygQDf4zqNAQG", evidence: `${STUDY}: 0.82% wrapped-SOL fee from 2 distinct traders, always with program AveaiuA1….`, traders_seen: 2 },
  { id: "term-Avea", name: null, kind: "token_fee", address: "7kRfYgbpichh83KfYGubHrNrzNukesSzgD4xvf6CcB5D", evidence: `${STUDY}: 0.61% wrapped-SOL fee from 2 distinct traders, always with program AveaiuA1….`, traders_seen: 2 },
];

/**
 * Names from public, checkable attribution (looked up 2026-10-15). Each source is open source and names the
 * address itself, so the label can be verified without trusting us; a vanity prefix alone never names anything.
 *   DefiLlama  github.com/DefiLlama/dimension-adapters (the fee adapters that compute each app's revenue)
 *   Jupiter    github.com/jup-ag/platform-list (Jupiter's own registry of apps and their programs)
 *   Dune       github.com/duneanalytics/spellbook (dbt models: per-bot fee receivers)
 */
const DL = "github.com/DefiLlama/dimension-adapters";
const NAMED: Record<string, { name: string; source: string }> = {
  "term-6Vo3": { name: "pump.fun app", source: `${DL} fees/pumpfun-app.ts: APP_PROGRAM = 6Vo3245e…; the relayer FHpc… pays gas only on its trades (also tagged pumpfun in opendex-ws/ombra)` },
  "term-FLASH": { name: "Axiom", source: `${DL} fees/axiom.ts: "Axiom's own router" FLASHX8D…; jup-ag/platform-list axiom.ts: Axiom › Trade` },
  "term-GMGN": { name: "GMGN", source: `${DL} fees/gmgnai.ts: Solana fee wallets ByRR…, HeZV…, DXfk…, 3t9E…, 7sHX…; programs GMgnVFR8… tagged gmgn in opendex-ws/ombra` },
  "term-term9": { name: "Padre", source: "duneanalytics/spellbook padre_solana_bot_trades.sql: fee_receiver_1 = J5XGHmzr…" },
  "term-b1oom": { name: "Bloom", source: "duneanalytics/spellbook bloom_solana_bot_trades.sql: fee_receiver_1 = 7HeD6sLL…" },
  "term-Maestro": { name: "Maestro", source: "duneanalytics/spellbook maestro_solana_bot_trades.sql: fee_receiver_2 = MaestroUL88…" },
  "term-troy": { name: "Trojan", source: "jup-ag/platform-list trojan.ts: Trojan › Trade = troyXT7T…" },
  "term-Avea": { name: "Ave.ai", source: `${DL} fees/aveai: program AveaiuA1…, fee wallet 2416yFoX…` },
  "term-9yj3": { name: "Phantom swap", source: "duneanalytics/spellbook phantom_swapper_solana_fee_addresses.sql lists 9yj3zvLS…; 0.86% matches Phantom's 0.85% swap fee" },
  "term-3LoA": { name: "Jupiter swap fee", source: `${DL} fees/jupiter.ts JUPITER_FEE_AUTHORITIES ("Jupiter program authorities that accumulate Swap V2 fees") lists 3LoAYHuS…, 7iWnBRRh…, HU23r7Uo…, DSN3j1yk…, HFqp6ErW…, 3CgvbiM3…, GP8StUXN…` },
};
for (const t of TERMINALS) {
  const n = NAMED[t.id];
  if (n && !t.name) {
    t.name = n.name;
    t.evidence += ` Named: ${n.source}.`;
  }
}

const BY_ADDRESS = new Map(TERMINALS.map((t) => [t.address, t]));

/** Ids merged into one platform once it was named; memory written before then still carries the old id. */
const MERGED: Record<string, string> = { "term-7sHX": "term-GMGN", "term-3Cgv": "term-3LoA" };
const NAME_BY_ID = new Map(TERMINALS.filter((t) => t.name).map((t) => [t.id, t.name!]));
/** A platform's current name by id, so memory recorded before it was named reads with its name now. */
export const terminalName = (id: string): string | null => NAME_BY_ID.get(MERGED[id] ?? id) ?? null;

const traderOf = (f: TxFacts, trader?: string) => trader ?? f.signers.find((s) => !BY_ADDRESS.has(s)) ?? f.fee_payer;

/** Which known terminal (if any) placed this transaction. `trader` defaults to the first signer that isn't a relayer. */
export function classify(f: TxFacts, trader?: string): Terminal | null {
  const relayer = BY_ADDRESS.get(f.fee_payer);
  if (relayer?.kind === "relayer") return relayer;
  const who = traderOf(f, trader);
  for (const t of feeTransfersOf(f, who)) {
    const hit = BY_ADDRESS.get(t.to);
    if (hit?.kind === "fee_wallet") return hit;
  }
  for (const t of tokenFeesOf(f, who)) {
    const hit = BY_ADDRESS.get(t.owner);
    if (hit?.kind === "token_fee") return hit;
  }
  for (const p of f.top_programs) {
    const hit = BY_ADDRESS.get(p);
    if (hit?.kind === "program") return hit;
  }
  return null;
}

/**
 * The terminal behind one swap. A known terminal → its id/name; an own-built bot calling a venue directly →
 * { id: "direct", name: null, group: <structural shape> }; null when it's an unknown terminal or the tx couldn't
 * be read. One cached RPC call.
 */
export async function terminalOf(rpc: SolanaRpc, sig: string, cache: KV, trader?: string): Promise<{ id: string; name: string | null; group?: string } | null> {
  const f = await txFacts(rpc, sig, cache);
  if (!f) return null;
  const t = classify(f, trader);
  if (t) return { id: t.id, name: t.name };
  const group = directShapeOf(f, traderOf(f, trader));
  return group ? { id: "direct", name: null, group } : null;
}
