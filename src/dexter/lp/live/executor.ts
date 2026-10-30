import { rpc } from "../../rpc";
import { createRequire } from "node:module";
import type { Connection as ConnectionT, Keypair as KeypairT, PublicKey as PublicKeyT, Transaction as TransactionT, VersionedTransaction as VersionedTransactionT } from "@solana/web3.js";
import { checkSize, checkTransaction, GuardError, WSOL_MINT } from "./guard";

/**
 * LIVE EXECUTOR (build + simulate only). Opens and closes SOL-sided Spot positions on Meteora DLMM and swaps the
 * leftover token back to SOL through Jupiter. Every function returns an UNSIGNED transaction that has already
 * passed the guard, plus a mainnet simulation. Nothing here signs or sends: going live is a separate, explicit step
 * Pedro approves.
 *
 * SDK loading: @meteora-ag/dlmm's ESM build breaks under node/tsx (`import { BN } from "@coral-xyz/anchor"`, a CJS
 * package without that named export), but its CJS build ends with `module.exports = exports.default`, so
 * require("@meteora-ag/dlmm") IS the DLMM class (statics like StrategyType copied onto it). createRequire from this
 * ESM file loads that CJS build directly: no patching, no child process, same web3.js instance as the SDK.
 */
const require = createRequire(import.meta.url);
const DLMM = require("@meteora-ag/dlmm");
const BN = require("bn.js");
const { Connection, Keypair, PublicKey, VersionedTransaction } = require("@solana/web3.js") as typeof import("@solana/web3.js");

const JUP = "https://lite-api.jup.ag/swap/v1";
export const MAX_SLIPPAGE_BPS = 300; // 3%: a swap that can't clear this waits instead of dumping into a thin book

let conn: ConnectionT | null = null;
let fallbackConn: ConnectionT | null = null;
export function connection(): ConnectionT {
  // Helius first; while its plan is exhausted (the shared rpc client saw "max usage reached"), the public RPC.
  // Back to Helius by itself once it answers again (Pedro, 28 Sep: "we'll wait for it to reset and use it again").
  if (rpc.exhaustedUntil > Date.now()) return (fallbackConn ??= new Connection(process.env.SOLANA_FALLBACK_RPC_URL || "https://api.mainnet-beta.solana.com", "confirmed"));
  // DLMM_RPC_URL (30 Oct): the Meteora SDK batches getMultipleAccounts past what free plans allow (QuickNode discover:
  // 5 accounts), so the young hunter's LP path points this at an RPC that serves them
  conn ??= new Connection(process.env.DLMM_RPC_URL || process.env.SOLANA_RPC_URL || `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`, "confirmed");
  return conn;
}

export interface Built {
  what: string;
  tx: TransactionT | VersionedTransactionT;
  signers: string[]; // extra signers besides the bot (e.g. the new position keypair), public keys only
  signerKeys?: KeypairT[]; // their secrets, in memory only (never logged or persisted): send.ts signs with them
  guard: { instructions: number; programs: string[] };
  simulation?: { err: unknown; logs: string[]; unitsConsumed?: number };
  detail: Record<string, unknown>;
}

async function finalizeLegacy(tx: TransactionT, feePayer: PublicKeyT) {
  tx.feePayer = feePayer;
  tx.recentBlockhash ??= (await connection().getLatestBlockhash()).blockhash;
  return tx;
}

/** Mainnet dry run with signature checks off and a fresh blockhash. Insufficient-funds errors are expected. */
export async function simulate(b: Built): Promise<Built> {
  const vtx = b.tx instanceof VersionedTransaction ? b.tx : new VersionedTransaction((b.tx as TransactionT).compileMessage());
  const r = await connection().simulateTransaction(vtx, { sigVerify: false, replaceRecentBlockhash: true });
  b.simulation = { err: r.value.err, logs: (r.value.logs ?? []).slice(-12), unitsConsumed: r.value.unitsConsumed };
  return b;
}

/**
 * SOL-sided Spot: `sizeSol` spread evenly over `bins` bins from the active bin downward (Eys / Evil Panda default).
 * If a pool lists SOL as token X, SOL-sided means the bins ABOVE the active one instead.
 */
export async function openSolSidedSpot(poolAddr: string, sizeSol: number, bot: PublicKeyT, ctx: { equitySol: number; openCount: number; test?: boolean }, bins = 69): Promise<Built> {
  checkSize(sizeSol, ctx.equitySol, ctx.openCount, { test: ctx.test });
  const pool = await DLMM.create(connection(), new PublicKey(poolAddr));
  const solIsY = pool.tokenY.publicKey.toBase58() === WSOL_MINT;
  const solIsX = pool.tokenX.publicKey.toBase58() === WSOL_MINT;
  if (!solIsX && !solIsY) throw new GuardError(`pool ${poolAddr} is not SOL-quoted`);
  const active = await pool.getActiveBin();
  const lamports = new BN(Math.floor(sizeSol * 1e9));
  const [minBinId, maxBinId] = solIsY ? [active.binId - bins + 1, active.binId] : [active.binId, active.binId + bins - 1];
  const position = Keypair.generate();
  const tx: TransactionT = await pool.initializePositionAndAddLiquidityByStrategy({
    positionPubKey: position.publicKey,
    totalXAmount: solIsY ? new BN(0) : lamports,
    totalYAmount: solIsY ? lamports : new BN(0),
    strategy: { minBinId, maxBinId, strategyType: DLMM.StrategyType.Spot, ...(solIsX ? { singleSidedX: true } : {}) },
    user: bot,
    slippage: 1,
  });
  await finalizeLegacy(tx, bot);
  const tokenMint = (solIsY ? pool.tokenX : pool.tokenY).publicKey.toBase58();
  const guard = checkTransaction(tx, bot, null, [tokenMint]);
  return {
    what: "open_sol_sided_spot",
    tx,
    signers: [position.publicKey.toBase58()],
    signerKeys: [position],
    guard,
    detail: { pool: poolAddr, position: position.publicKey.toBase58(), sizeSol, bins, minBinId, maxBinId, activeBin: active.binId, price: active.pricePerToken, binStep: pool.lbPair.binStep, tokenMint },
  };
}

/**
 * WIDE SOL-sided Spot (> 69 bins; the backtest's winner was 180, the best real LPs run ~116). A standard position
 * can't grow past ~70 bins ("InvalidRealloc"), so this is two phases:
 *   create       an extended EMPTY position over the whole range (bot + new position keypair sign)
 *   addLiquidity after `create` confirms: the SDK's chunked add-liquidity transactions (it reads the position
 *                account, so they can't be built before it exists)
 * Every transaction passes the guard like any other.
 */
// Chunked adds span several transactions while meme pools move fast: 1% failed mid-way twice on 28 Sep (bin and
// amount slippage). 5% still bounds a bad fill; a failure after create is rolled back by the runner.
const ADD_SLIPPAGE_PCT = 5;

export async function openWide(poolAddr: string, sizeSol: number, bot: PublicKeyT, ctx: { equitySol: number; openCount: number; test?: boolean }, bins: number) {
  checkSize(sizeSol, ctx.equitySol, ctx.openCount, { test: ctx.test });
  const pool = await DLMM.create(connection(), new PublicKey(poolAddr));
  const solIsY = pool.tokenY.publicKey.toBase58() === WSOL_MINT;
  if (!solIsY) throw new GuardError(`pool ${poolAddr}: wide positions only for SOL-as-Y pools (all busy pools)`);
  const active = await pool.getActiveBin();
  const [minBinId, maxBinId] = [active.binId - bins + 1, active.binId];
  const position = Keypair.generate();
  const tokenMint = pool.tokenX.publicKey.toBase58();
  const createTx: TransactionT = await pool.createExtendedEmptyPosition(minBinId, maxBinId, position.publicKey, bot);
  await finalizeLegacy(createTx, bot);
  const detail = { pool: poolAddr, position: position.publicKey.toBase58(), sizeSol, bins, minBinId, maxBinId, activeBin: active.binId, price: active.pricePerToken, binStep: pool.lbPair.binStep, tokenMint };
  const create: Built = { what: "open_wide_create", tx: createTx, signers: [position.publicKey.toBase58()], signerKeys: [position], guard: checkTransaction(createTx, bot, null, [tokenMint]), detail };
  const addLiquidity = async (): Promise<Built[]> => {
    const fresh = await DLMM.create(connection(), new PublicKey(poolAddr));
    const txs: TransactionT[] = await fresh.addLiquidityByStrategyChunkable({
      positionPubKey: position.publicKey,
      totalXAmount: new BN(0),
      totalYAmount: new BN(Math.floor(sizeSol * 1e9)),
      strategy: { minBinId, maxBinId, strategyType: DLMM.StrategyType.Spot },
      user: bot,
      slippage: ADD_SLIPPAGE_PCT,
    });
    const out: Built[] = [];
    for (const [i, tx] of txs.entries()) {
      await finalizeLegacy(tx, bot);
      out.push({ what: `open_wide_add_${i + 1}_of_${txs.length}`, tx, signers: [], guard: checkTransaction(tx, bot, null, [tokenMint]), detail });
    }
    return out;
  };
  return { create, addLiquidity, detail };
}

/** SOL → token through Jupiter (the token half of a two-sided position). Same caps and mint checks as the sell side. */
export async function swapSolToToken(mint: string, lamports: string, bot: PublicKeyT, slippageBps = 100): Promise<Built> {
  if (slippageBps > MAX_SLIPPAGE_BPS) throw new GuardError(`slippage ${slippageBps} bps > cap ${MAX_SLIPPAGE_BPS}`);
  const q = await (await fetch(`${JUP}/quote?inputMint=${WSOL_MINT}&outputMint=${mint}&amount=${lamports}&slippageBps=${slippageBps}`, { signal: AbortSignal.timeout(20_000) })).json();
  if (q.error || !q.outAmount) throw new Error(`jupiter quote: ${JSON.stringify(q).slice(0, 200)}`);
  if (q.inputMint !== WSOL_MINT || q.outputMint !== mint) throw new GuardError(`jupiter quote mints ${q.inputMint}→${q.outputMint} don't match SOL→${mint}`);
  const s = await (
    await fetch(`${JUP}/swap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ quoteResponse: q, userPublicKey: bot.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }),
      signal: AbortSignal.timeout(20_000),
    })
  ).json();
  if (!s.swapTransaction) throw new Error(`jupiter swap: ${JSON.stringify(s).slice(0, 200)}`);
  const tx = VersionedTransaction.deserialize(Buffer.from(s.swapTransaction, "base64"));
  return { what: "swap_sol_to_token", tx, signers: [], guard: checkTransaction(tx, bot, null, [mint]), detail: { mint, lamports, outRaw: q.outAmount, priceImpactPct: q.priceImpactPct } };
}

/**
 * TWO-SIDED SPOT (Pedro, 28 Sep: "the model was built to open spot positions, not SOL only: pick if the price comes
 * up or down and close on profit"). The loading model predicts pumps; a SOL-only range below price earns nothing on
 * the way up. Here half the size is swapped to the token, and a `bins`-wide range is centred on the active bin: the
 * token half sells into a pump (fees + profit), the SOL half buys a dip. Three phases, each confirmed before the next:
 *   swap    SOL → token for half the size
 *   create  extended empty position centred on the (fresh) active bin
 *   add     chunked add-liquidity with the token actually received + the SOL half
 */
export async function planWideSpot(poolAddr: string, sizeSol: number, bot: PublicKeyT, ctx: { equitySol: number; openCount: number; test?: boolean }, bins: number, tokenShare = 0.5) {
  checkSize(sizeSol, ctx.equitySol, ctx.openCount, { test: ctx.test });
  const pool = await DLMM.create(connection(), new PublicKey(poolAddr));
  if (pool.tokenY.publicKey.toBase58() !== WSOL_MINT) throw new GuardError(`pool ${poolAddr}: two-sided spot only for SOL-as-Y pools`);
  const tokenMint = pool.tokenX.publicKey.toBase58();
  // Token-light (Pedro, 28 Sep, option A): only `tokenShare` of the size is swapped to the token and gets that share
  // of the bins ABOVE the price; the rest stays SOL in the bins below. A pump still sells tokens high; a dump costs
  // far less than a 50/50 split (swordcat: −11% in 21 min at 50/50).
  const half = Math.floor(sizeSol * 1e9 * (1 - tokenShare)); // SOL side
  const tokenLamports = Math.floor(sizeSol * 1e9 * tokenShare);
  const binsAbove = Math.max(1, Math.round(bins * tokenShare));
  const binsBelow = bins - binsAbove;
  const swap = await swapSolToToken(tokenMint, String(tokenLamports), bot, 300); // meme pools move: 1% failed on-chain (28 Sep)
  const finish = async (tokenRaw: bigint) => {
    const fresh = await DLMM.create(connection(), new PublicKey(poolAddr));
    const active = await fresh.getActiveBin();
    const [minBinId, maxBinId] = [active.binId - binsBelow, active.binId + binsAbove - 1];
    const position = Keypair.generate();
    const createTx: TransactionT = await fresh.createExtendedEmptyPosition(minBinId, maxBinId, position.publicKey, bot);
    await finalizeLegacy(createTx, bot);
    const detail = { pool: poolAddr, position: position.publicKey.toBase58(), sizeSol, bins, binsAbove, tokenShare, shape: "spot_two_sided", minBinId, maxBinId, activeBin: active.binId, price: active.pricePerToken, binStep: fresh.lbPair.binStep, tokenMint, tokenRaw: tokenRaw.toString(), solLamports: half };
    const create: Built = { what: "open_spot_create", tx: createTx, signers: [position.publicKey.toBase58()], signerKeys: [position], guard: checkTransaction(createTx, bot, null, [tokenMint]), detail };
    const addLiquidity = async (): Promise<Built[]> => {
      const again = await DLMM.create(connection(), new PublicKey(poolAddr));
      const txs: TransactionT[] = await again.addLiquidityByStrategyChunkable({
        positionPubKey: position.publicKey,
        totalXAmount: new BN(tokenRaw.toString()),
        totalYAmount: new BN(half),
        strategy: { minBinId, maxBinId, strategyType: DLMM.StrategyType.Spot },
        user: bot,
        slippage: ADD_SLIPPAGE_PCT,
      });
      const out: Built[] = [];
      for (const [i, tx] of txs.entries()) {
        await finalizeLegacy(tx, bot);
        out.push({ what: `open_spot_add_${i + 1}_of_${txs.length}`, tx, signers: [], guard: checkTransaction(tx, bot, null, [tokenMint]), detail });
      }
      return out;
    };
    return { create, addLiquidity, detail };
  };
  return { swap, finish, tokenMint };
}

/**
 * ONE PLANNER FOR EVERY SETUP (lp/setups.ts): strategy shape (Spot | Curve | BidAsk) × token share × bins.
 *   tokenShare 0   SOL-only: no swap, `bins` bins from the active bin downward (as openWide)
 *   tokenShare 1   token-only: swap the whole size, `bins` bins strictly ABOVE the active bin (active+1 ..)
 *   in between     two-sided: that share swapped, round(bins × share) bins above, the rest below (as planWideSpot)
 * Phases, each confirmed before the next: swap (if any) → create extended empty position → chunked add. The add
 * can't be built (let alone simulated) before the position exists: the SDK reads the position account.
 */
export type ShapeStrategy = "spot" | "curve" | "bidask";
const STRATEGY_TYPE = (s: ShapeStrategy) => (s === "curve" ? DLMM.StrategyType.Curve : s === "bidask" ? DLMM.StrategyType.BidAsk : DLMM.StrategyType.Spot);

export async function planPosition(poolAddr: string, sizeSol: number, bot: PublicKeyT, ctx: { equitySol: number; openCount: number; test?: boolean }, shape: { strategy: ShapeStrategy; tokenShare: number; bins: number; range?: { minBinId: number; maxBinId: number }; gapBins?: number }) {
  // range (copy mode, 29 Sep): the copied wallet's exact bins; tokenShare = the share of those bins above the active
  // bin when the plan is made (the caller measures it), so the token swap matches the range's token side.
  checkSize(sizeSol, ctx.equitySol, ctx.openCount, { test: ctx.test });
  const pool = await DLMM.create(connection(), new PublicKey(poolAddr));
  if (pool.tokenY.publicKey.toBase58() !== WSOL_MINT) throw new GuardError(`pool ${poolAddr}: only SOL-as-Y pools`);
  const tokenMint = pool.tokenX.publicKey.toBase58();
  const ts = Math.min(1, Math.max(0, shape.tokenShare));
  const solLamports = Math.floor(sizeSol * 1e9 * (1 - ts));
  const tokenLamports = Math.floor(sizeSol * 1e9 * ts);
  const binsAbove = ts === 0 ? 0 : ts === 1 ? shape.bins : Math.max(1, Math.round(shape.bins * ts));
  const binsBelow = shape.bins - binsAbove;
  const swap = tokenLamports > 0 ? await swapSolToToken(tokenMint, String(tokenLamports), bot, 300) : null;
  const finish = async (tokenRaw: bigint) => {
    const fresh = await DLMM.create(connection(), new PublicKey(poolAddr));
    const active = await fresh.getActiveBin();
    // gapBins (30 Oct, NIO): a SOL-only range that starts AT the active bin breaks when price ticks down between the
    // chunked adds (its top bins end up above the price, where only the token can sit); a gap under the price absorbs that
    const [minBinId, maxBinId] = shape.range
      ? [shape.range.minBinId, shape.range.maxBinId]
      : ts === 0 ? [active.binId - (shape.gapBins ?? 0) - shape.bins + 1, active.binId - (shape.gapBins ?? 0)] : ts === 1 ? [active.binId + 1, active.binId + shape.bins] : [active.binId - binsBelow, active.binId + binsAbove - 1];
    const position = Keypair.generate();
    const createTx: TransactionT = await fresh.createExtendedEmptyPosition(minBinId, maxBinId, position.publicKey, bot);
    await finalizeLegacy(createTx, bot);
    const detail = { pool: poolAddr, position: position.publicKey.toBase58(), sizeSol, bins: shape.bins, binsAbove, tokenShare: ts, strategy: shape.strategy, minBinId, maxBinId, activeBin: active.binId, price: active.pricePerToken, binStep: fresh.lbPair.binStep, tokenMint, tokenRaw: tokenRaw.toString(), solLamports };
    const create: Built = { what: `open_${shape.strategy}_create`, tx: createTx, signers: [position.publicKey.toBase58()], signerKeys: [position], guard: checkTransaction(createTx, bot, null, [tokenMint]), detail };
    const addLiquidity = async (): Promise<Built[]> => {
      const again = await DLMM.create(connection(), new PublicKey(poolAddr));
      const txs: TransactionT[] = await again.addLiquidityByStrategyChunkable({
        positionPubKey: position.publicKey,
        totalXAmount: new BN(tokenRaw.toString()),
        totalYAmount: new BN(solLamports),
        strategy: { minBinId, maxBinId, strategyType: STRATEGY_TYPE(shape.strategy), ...(ts === 1 ? { singleSidedX: true } : {}) },
        user: bot,
        slippage: ADD_SLIPPAGE_PCT,
      });
      const out: Built[] = [];
      for (const [i, tx] of txs.entries()) {
        await finalizeLegacy(tx, bot);
        out.push({ what: `open_${shape.strategy}_add_${i + 1}_of_${txs.length}`, tx, signers: [], guard: checkTransaction(tx, bot, null, [tokenMint]), detail });
      }
      return out;
    };
    return { create, addLiquidity, detail };
  };
  return { swap, finish, tokenMint, binsAbove, binsBelow };
}

/**
 * One-transaction shape probe (≤ 69 bins, standard position): initialize + add in a single tx, so the WHOLE shape
 * (strategy type, one-sided X/Y) can be simulated end to end. Used only to verify shapes; live opens use planPosition.
 */
export async function probeShape(poolAddr: string, sizeSol: number, actor: PublicKeyT, shape: { strategy: ShapeStrategy; side: "sol" | "token" | "both" }, tokenRaw = 0n, bins = 69): Promise<Built> {
  const pool = await DLMM.create(connection(), new PublicKey(poolAddr));
  const active = await pool.getActiveBin();
  const [minBinId, maxBinId] = shape.side === "sol" ? [active.binId - bins + 1, active.binId] : shape.side === "token" ? [active.binId + 1, active.binId + bins] : [active.binId - Math.floor(bins / 2), active.binId + Math.ceil(bins / 2) - 1];
  const position = Keypair.generate();
  const tx: TransactionT = await pool.initializePositionAndAddLiquidityByStrategy({
    positionPubKey: position.publicKey,
    totalXAmount: new BN(shape.side === "sol" ? "0" : tokenRaw.toString()),
    totalYAmount: new BN(shape.side === "token" ? 0 : Math.floor(sizeSol * 1e9)),
    strategy: { minBinId, maxBinId, strategyType: STRATEGY_TYPE(shape.strategy), ...(shape.side === "token" ? { singleSidedX: true } : {}) },
    user: actor,
    slippage: ADD_SLIPPAGE_PCT,
  });
  await finalizeLegacy(tx, actor);
  const tokenMint = pool.tokenX.publicKey.toBase58();
  return { what: `probe_${shape.strategy}_${shape.side}`, tx, signers: [position.publicKey.toBase58()], signerKeys: [position], guard: checkTransaction(tx, actor, null, [tokenMint]), detail: { minBinId, maxBinId, activeBin: active.binId } };
}

/** Remove 100% of a position, claim its fees and close it (rent comes back). May take several transactions. */
export async function closePosition(poolAddr: string, positionAddr: string, owner: PublicKeyT): Promise<Built[]> {
  const pool = await DLMM.create(connection(), new PublicKey(poolAddr));
  const { userPositions } = await pool.getPositionsByUserAndLbPair(owner);
  const pos = userPositions.find((p: { publicKey: PublicKeyT; positionData: { totalXAmount: string; totalYAmount: string; feeX: { isZero(): boolean }; feeY: { isZero(): boolean }; lowerBinId: number; upperBinId: number } }) => p.publicKey.toBase58() === positionAddr);
  if (!pos) throw new Error(`position ${positionAddr} not found for ${owner.toBase58()} in ${poolAddr}`);
  const d = pos.positionData;
  const empty = d.totalXAmount === "0" && d.totalYAmount === "0" && d.feeX.isZero() && d.feeY.isZero();
  // The SDK's removeLiquidity crashes on a position with no liquidity and no fees; those only need closing.
  const txs: TransactionT[] = empty ? [await pool.closePosition({ owner, position: pos })] : await pool.removeLiquidity({
    user: owner,
    position: pos.publicKey,
    fromBinId: pos.positionData.lowerBinId,
    toBinId: pos.positionData.upperBinId,
    bps: new BN(10_000),
    shouldClaimAndClose: true,
  });
  const tokenMint = (pool.tokenX.publicKey.toBase58() === WSOL_MINT ? pool.tokenY : pool.tokenX).publicKey.toBase58();
  const out: Built[] = [];
  for (const [i, tx] of txs.entries()) {
    await finalizeLegacy(tx, owner);
    out.push({
      what: `close_position_${i + 1}_of_${txs.length}`,
      tx,
      signers: [],
      guard: checkTransaction(tx, owner, null, [tokenMint]),
      detail: { pool: poolAddr, position: positionAddr, lowerBinId: pos.positionData.lowerBinId, upperBinId: pos.positionData.upperBinId, totalX: pos.positionData.totalXAmount, totalY: pos.positionData.totalYAmount, feeX: pos.positionData.feeX.toString(), feeY: pos.positionData.feeY.toString() },
    });
  }
  return out;
}

/** Sell `amountRaw` (base units) of `mint` for SOL through Jupiter, capped at MAX_SLIPPAGE_BPS. */
export async function swapTokenToSol(mint: string, amountRaw: string, bot: PublicKeyT, slippageBps = 100): Promise<Built> {
  if (slippageBps > MAX_SLIPPAGE_BPS) throw new GuardError(`slippage ${slippageBps} bps > cap ${MAX_SLIPPAGE_BPS}`);
  const q = await (await fetch(`${JUP}/quote?inputMint=${mint}&outputMint=${WSOL_MINT}&amount=${amountRaw}&slippageBps=${slippageBps}`, { signal: AbortSignal.timeout(20_000) })).json();
  if (q.error || !q.outAmount) throw new Error(`jupiter quote: ${JSON.stringify(q).slice(0, 200)}`);
  if (q.inputMint !== mint || q.outputMint !== WSOL_MINT) throw new GuardError(`jupiter quote mints ${q.inputMint}→${q.outputMint} don't match ${mint}→SOL`);
  const s = await (
    await fetch(`${JUP}/swap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ quoteResponse: q, userPublicKey: bot.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }),
      signal: AbortSignal.timeout(20_000),
    })
  ).json();
  if (!s.swapTransaction) throw new Error(`jupiter swap: ${JSON.stringify(s).slice(0, 200)}`);
  const tx = VersionedTransaction.deserialize(Buffer.from(s.swapTransaction, "base64"));
  return {
    what: "swap_token_to_sol",
    tx,
    signers: [],
    guard: checkTransaction(tx, bot, null, [mint]),
    detail: { mint, amountRaw, outLamports: q.outAmount, minOutLamports: q.otherAmountThreshold, priceImpactPct: q.priceImpactPct, route: (q.routePlan ?? []).map((r: { swapInfo: { label: string } }) => r.swapInfo.label) },
  };
}

/** Every open DLMM position the bot owns, across pools. */
export async function getPositions(owner: PublicKeyT) {
  const m: Map<string, { lbPair: { binStep: number }; lbPairPositionsData: { publicKey: PublicKeyT; positionData: { lowerBinId: number; upperBinId: number; totalXAmount: string; totalYAmount: string; feeX: { toString(): string }; feeY: { toString(): string } } }[] }> =
    await DLMM.getAllLbPairPositionsByUser(connection(), owner);
  return [...m].flatMap(([pool, info]) =>
    info.lbPairPositionsData.map((p) => ({ pool, position: p.publicKey.toBase58(), lowerBinId: p.positionData.lowerBinId, upperBinId: p.positionData.upperBinId, totalX: p.positionData.totalXAmount, totalY: p.positionData.totalYAmount, feeX: p.positionData.feeX.toString(), feeY: p.positionData.feeY.toString() })),
  );
}
