import { appendFileSync, unlinkSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Keypair as KeypairT, PublicKey as PublicKeyT } from "@solana/web3.js";
import { all as blAll } from "../blacklist";
import { pool as poolInfo, type Pool } from "../meteora";
import { investigate, poolFlows } from "../postmortem";
import { BAD_LOSS, BINS, costOf, crashCheck, MIN_HOLD_H, FEE_K, feeRate30m, hardExit, jevClose, pickPool, tokenTraps } from "../strategy";
import { newTreasury, POLICY, positionSize, realize, riskCheck, settle, type Treasury } from "../treasury";
import { plan as maintenancePlan } from "./maintain";
import { openWide, planPosition, planWideSpot } from "./executor";
import { shapeRange, shapeValue, type Setup, type SetupId, type Strategy as SetupStrategy } from "../setups";
import { closePosition, connection, getPositions, openSolSidedSpot, simulate, swapTokenToSol, type Built } from "./executor";
import { checkTransaction } from "./guard";
import { get as blGet } from "../blacklist";
import { programOwned } from "../dossier";
import { rpc } from "../../rpc";
import { baselineOf, CONVICTION, convictionPick, convictionStep, insiderSold, newConv, type ConvState } from "../conviction";
import { assertArmed, BlockhashExpired, send } from "./send";
import { add as blAdd } from "../blacklist";
import { copyWallets, detail as copyDetail, listBase, num, openPools, rankWallets, transferCheck, walletStats, WSOL_MINT, type OpenPool } from "../copy";
import { tokenInfo } from "../../feeds/gmgn";
import { jevAsk, topHolderBalances } from "../dossier";
import { dump2h } from "../dump2h";
import { copyQuality } from "../copyquality";
import { send as notifySend } from "../notify";
import { sumDeltas } from "./ledger";
import { botPubkey, loadKeypair, ownerAddress } from "./wallet";

/**
 * THE LIVE RUNNER: Dexter's LP loop with real positions. Same brain as paper (lp/strategy.ts), Jev exits only
 * (no rules/control duplicates live), Pedro's treasury (lp/treasury.ts) persisted to data/lp/live_state.json.
 *
 * Every 5 minutes:
 *   1. value open positions from the chain (token + SOL + unclaimed fees, token priced at the pool's price)
 *   2. equity = wallet SOL + SOL locked in open positions − booked infrastructure costs (the chain is the truth)
 *   3. treasury risk: daily stop / kill switch → close everything; kill → ALERT file, loop stops for Pedro
 *   4. per position: hard safety exits, else Jev; a close removes 100% + fees, closes the position, and sells the
 *      leftover token for SOL through Jupiter; bad losses and stops get a post-mortem (blacklist fed with evidence)
 *   5. daily settle: ≥50% of profit above the high-water mark goes to Pedro (guarded transfer), the rest compounds
 *   6. maybe open one new SOL-sided Spot position (≤10% of equity, ≤8 open)
 *
 * --dry  runs the whole loop with simulation instead of sending: opens are built, guarded and simulated as the bot
 *        (or SIM_AS), positions are then valued with paper's bin model, payouts are built and simulated. Needs no
 *        secret and no funds. Without --dry the runner refuses to start unless send.ts says the bot is ARMED.
 * --once one tick, then exit (tests).
 */
const require = createRequire(import.meta.url);
const { PublicKey, SystemProgram, Transaction } = require("@solana/web3.js") as typeof import("@solana/web3.js");

const DRY = process.argv.includes("--dry");
const ONCE = process.argv.includes("--once");
const DIR = process.env.LP_DIR ?? path.join(process.cwd(), "data", "lp");
const STATE = path.join(DIR, DRY ? "live_dry_state.json" : "live_state.json");
const LOG = path.join(DIR, DRY ? "live_dry_log.jsonl" : "live_log.jsonl");
const ALERT = path.join(DIR, DRY ? "ALERT_live_dry.json" : "ALERT_live.json");
const TICK_MS = 5 * 60_000;
// Range width for new positions. 180 bins won the exit-lab replay (worst 1% −14% vs −28% at 69 bins) and matches
// the most consistent real LPs (~116); rent is 0.105 SOL per position (measured on-chain 28 Sep), refunded on close.
const LIVE_BINS = Number(process.env.LIVE_BINS ?? 180);
// LP_SHAPE=spot: two-sided Spot centred on the price (Pedro, 28 Sep: the loading model predicts pumps, which a
// SOL-only range below the price can't earn from). Default "sol": SOL-only below the price.
const SHAPE = process.env.LP_SHAPE === "spot" ? "spot" : "sol";
const TOKEN_SHARE = Number(process.env.LP_TOKEN_SHARE ?? 0.25); // option A: 25% token above, 75% SOL below
// FAST WATCH (Pedro, 28 Sep: "when on the lower side, check every minute for activity"): between 5-min ticks, every
// minute, positions below their entry get a pool-flow check; red flags trigger an immediate Jev conviction check.
const WATCH_MS = 60_000;
const DRY_START_SOL = Number(process.env.DRY_START_SOL ?? 5); // Pedro's pilot: 4-5 SOL
// LP_MODE=conviction (lp/conviction.ts): Jev picks from full dossiers of ≥2%-fee pools, holds through the lower bins
// while conviction lasts, exits on the round trip. Pair it with LP_MAX_OPEN=3 LP_POSITION_SHARE=0.3 (treasury.ts).
// Default: the current behaviour (score picker, trail exits, Jev after 6h).
const MODE = process.env.LP_MODE === "conviction" ? "conviction" : process.env.LP_MODE === "copy" ? "copy" : "default";
/**
 * LP_MODE=copy (Pedro, 29 Sep: "copytrading profitable wallets is the way ... let's just go live"). Every COPY.POLL_MS
 * the copy list's open Meteora positions are read (lp/copy.ts: the daily re-rank of fast memecoin LPs); a new one on
 * a SOL pair is copied at once into the SAME bins, sized by the treasury. Screens before a copy:
 *   insider    the wallet created the coin, or is one of its top-10 holders (their edge is the coin, not the LP)
 *   pool-sized their deposit ≥ COPY.MAX_POOL_SHARE of the pool's TVL (size is their edge; they ARE the pool)
 *   dump veto  the 2h dump model's read ≥ COPY.DUMP_VETO_PCTL (lp/dump2h.ts: top 5% = 30-38% saw a ≤ -15% close in 2h)
 *   blacklist  banned wallets are never copied; the usual re-entry cooldown and held-pool rules apply
 * Exits: the moment their position closes; backstops are the hard exits (stop, range break, crash, blacklisted
 * seller) and COPY.MAX_HOLD_H. COPY DUMPERS: a copied wallet that sold ≥ COPY.DUMP_SELL_SHARE of its deposit in the
 * pool's token while its LP was still open is banned (blacklist role copy_dumper) and our copy closes at once.
 * TRANSFER: after 5 copies, a wallet whose copies lose while its own positions don't is dropped (copy_dropped.json).
 */
/**
 * LP_SCAN_ONLY=1 (Pedro, 29 Sep: "live LP should become scan LPs: get notified if any worthy (no bot loopers or
 * scammers) LPs on coins are opened; loads of fees means a good push up if liquidity is there"). Same watch, same
 * screens, same copy-quality score and Jev read, but NOTHING is opened: a worthy LP (copy-quality top 40%, pool
 * fees >= SCAN.MIN_FEE_30M of TVL per 30 min, TVL >= SCAN.MIN_TVL) becomes a Telegram alert and a line in
 * data/degen/lp_signals.jsonl, which the degen trader reads as buzz. At most one alert per pool per SCAN.DEDUPE_H.
 */
const SCAN_ONLY = process.env.LP_SCAN_ONLY === "1";
const SCAN = { MIN_CQ_FIFTH: 4, MIN_FEE_30M: 0.002, MIN_TVL: 20_000, DEDUPE_H: 2 };
const scanSent = new Map<string, number>();
const COPY = {
  POLL_MS: 20_000,
  FRESH_S: 600,
  MIN_THEIR_SOL: 0.2,
  MAX_POOL_SHARE: 0.25,
  DUMP_VETO_PCTL: Number(process.env.COPY_DUMP_VETO_PCTL ?? 95),
  MAX_HOLD_H: Number(process.env.COPY_MAX_HOLD_H ?? 2),
  DUMP_SELL_SHARE: 0.1,
  MAX_THEIR_TOKEN_SHARE: 0.5,
  DUMP_CHECK_S: 120,
  RANK_EVERY_S: 86_400,
  SHADOW_MAX_H: 6, // a shadowed position still open after this long is closed out of the ledger as "expired"
  // TOO FAST (29 Sep, BOT-SOL: a listed wallet opening and closing within ~1 min, which a copy 20 s behind can't
  // follow; its harvest history looked slower). Hold times are measured live from every position we see open and
  // close; a wallet whose last ≥ FAST_MIN_OBS holds have a median under FAST_MEDIAN_MIN is skipped before Jev.
  FAST_MIN_OBS: 3,
  FAST_MEDIAN_MIN: 3,
  HOLDS_KEEP: 10,
  // JEV DECIDES (Pedro, 29 Sep: "now Jev's decision is: do I copy it?"): every copy that passes the hard screens goes
  // to Jev with the wallet's record, our record copying it, their position, the pool and the 2h dump read; copy only
  // at P(profitable after costs by their exit) ≥ JEV_MIN. Jev unreachable: the screens stand and the copy goes ahead.
  JEV_MIN: Number(process.env.COPY_JEV_MIN ?? 0.5),
  // TP/SL (Pedro, 29 Sep: "with TP and SL levels ofc"): Jev sets both per copy; checked every POLL_MS on our real
  // P&L incl. fees (Meteora's portfolio for the bot); first of TP, SL, their exit or the 2h cap closes.
  // Pedro: "why 5%? It's nothing." Right: the copied wallets' fast positions end at a median +2.1% but a MEAN +6.2%,
  // carried by the tail (14% end ≥ +20%, 3.6% ≥ +50%). A low TP cuts off the tail that IS the edge, so: TP ≥ +20% or
  // none (default: follow the wallet out). SL: 7.7% of their positions end ≤ -15%.
  TP_CHOICES: ["20", "30", "50", "none"],
  // SL fixed at -55% (Pedro, 29 Sep: the replay only knows final returns, not paths; a -30% stop may cut copies the
  // wallets rode back). Jev no longer picks it; LP_POSITION_STOP (the tick's hard backstop) is 0.55 to match.
  SL_FIXED: 0.55,
  TP_DEFAULT: null as number | null,

};
// LP_SETUPS=1 (conviction mode): Jev picks the SETUP per coin phase (lp/setups.ts: loading → curve two-sided,
// pullback → SOL-only bid-ask, chop → wide spot, breakout → token-side half size). Off = LP_SHAPE behaviour.
const SETUPS_ON = MODE === "conviction" && process.env.LP_SETUPS === "1";

interface LivePos {
  id: string;
  pool: string;
  position: string; // on-chain position address (dry: the address the open would have created)
  name: string;
  mint: string;
  opened: number;
  size: number;
  locked: number; // SOL that left the wallet on open (size + rent + tx fees); comes back on close
  entry: number;
  binStep: number;
  minBinId: number;
  activeBin: number;
  entryFeeRate: number;
  peakValue: number;
  bins?: number;
  binsAbove?: number; // two-sided: bins above the entry (token side)
  lastWatchPrice?: number;
  shape?: "sol" | "spot";
  setup?: SetupId; // phase-aware setup (lp/setups.ts): decides the shape and the exit rule
  strategy?: SetupStrategy;
  tokenShare?: number;
  peakFeeRate?: number; // trail: highest pool fee rate seen since entry
  conv?: ConvState; // conviction mode: entry baseline, lower-bin checks, round-trip tracking
  // copy mode: whose position we copied, and what we know about theirs
  copy?: { wallet: string; theirPos: string; theirCreated: number; theirSol: number; theirUsd: number; lastSeenOpen: number; lastDumpCheck?: number; theirPnlPct?: number | null; tp: number | null; sl: number; pnlPct?: number };
  value: number; // latest SOL value incl. unclaimed fees
  fees: number; // dry: modelled fees; live: unclaimed fees in SOL at last mark
  holders?: string[];
  why: Record<string, unknown>;
  sigs: string[];
  closed?: number;
  exitReason?: string;
  pnl?: number;
}
/**
 * SHADOW LEDGER (Pedro, 29 Sep: calibrate Jev's copy threshold from evidence): every Jev copy decision and every
 * dump veto is recorded; the copied wallet is followed until its position closes, and its result is stored, copied
 * or not. `tsx src/dexter/lp/copy.ts shadow` compares approved vs rejected vs vetoed and bins by Jev's P.
 */
export interface Shadow { t: number; wallet: string; pool: string; name: string; theirPos: string; decision: "copied" | "jev_no" | "dump_veto" | "jev_yes_not_opened"; p: number | null; tp: number | null; sl: number | null; dumpPctl: number | null; cq?: number | null; theirRet?: number | null; closedAt?: number; expired?: boolean }
// holds: per wallet, the last observed hold times (minutes) of positions we saw open AND close (copy mode).
interface State { open: LivePos[]; closed: LivePos[]; lastTick: number; treasury: Treasury; shadow?: Shadow[]; holds?: Record<string, number[]> }

const log = (e: Record<string, unknown>) => appendFileSync(LOG, JSON.stringify({ t: Math.floor(Date.now() / 1000), dry: DRY, ...e }) + "\n");
const save = (s: State) => writeFileSync(STATE, JSON.stringify(s, null, 1));

const decCache = new Map<string, number>();
async function decimals(mint: string) {
  if (!decCache.has(mint)) {
    const a = await connection().getParsedAccountInfo(new PublicKey(mint));
    decCache.set(mint, (a.value?.data as { parsed?: { info?: { decimals?: number } } })?.parsed?.info?.decimals ?? 6);
  }
  return decCache.get(mint)!;
}
const solBalance = async (pk: PublicKeyT) => (await connection().getBalance(pk, "confirmed")) / 1e9;
async function tokenBalanceRaw(owner: PublicKeyT, mint: string): Promise<bigint> {
  const r = await connection().getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(mint) });
  return r.value.reduce((s, a) => s + BigInt((a.account.data as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info.tokenAmount.amount), 0n);
}

/** Paper's bin model (dry mode only): SOL spread evenly over BINS bins below entry, path-independent value. */
function modelValue(p: LivePos, price: number) {
  const n = p.bins ?? BINS;
  const s = p.size / n;
  let v = 0;
  for (let k = 1; k <= n; k++) {
    const pk = p.entry * (1 + p.binStep / 1e4) ** -k;
    v += price < pk ? (s * price) / pk : s;
  }
  return v;
}
const rangeLowOf = (p: LivePos) => p.entry * (1 + p.binStep / 1e4) ** (p.minBinId - p.activeBin - 1);

function load(startEquity: () => Promise<number>): Promise<State> {
  if (existsSync(STATE)) return Promise.resolve(JSON.parse(readFileSync(STATE, "utf8")));
  return startEquity().then((eq) => ({ open: [], closed: [], lastTick: 0, treasury: newTreasury(eq, Math.floor(Date.now() / 1000)) }));
}

class Runner {
  bot: KeypairT | null;
  pub: PublicKeyT;
  owner: PublicKeyT | null;
  tickNo = 0;
  openMints: string[] = []; // tokens still inside positions: maintenance must not sell or burn them
  orphanSeen = new Set<string>(); // untracked positions seen last tick
  pmQueue: { p: LivePos; trigger: string }[] = [];
  trail: string[] | null = null; // signatures sent by the flow in progress (open or close), for the chain ledger
  copySeen = new Set<string>(); // their position ids already seen (copy mode)
  seenAt = new Map<string, { w: string; t: number; fresh: boolean }>(); // when each position was first seen (holds)
  copyPrimed = false; // first pass only learns what's already open
  lastRank = 0;

  constructor() {
    this.bot = loadKeypair();
    this.pub = DRY && process.env.SIM_AS ? new PublicKey(process.env.SIM_AS) : botPubkey();
    let owner: PublicKeyT | null = null;
    try {
      owner = ownerAddress();
    } catch (e) {
      if (!DRY) throw e;
    }
    this.owner = owner;
    if (!DRY) {
      assertArmed();
      if (!this.bot) throw new Error("live mode needs the bot's secret (DEXTER_BOT_KEY or DEXTER_BOT_KEYFILE)");
      this.pub = this.bot.publicKey;
    }
  }

  /** Send in live mode; in dry mode simulate and return a pseudo-signature. Simulation errors are logged, not thrown. */
  async exec(b: Built, owner: PublicKeyT | null, mints: string[]): Promise<string> {
    if (DRY) {
      const s = await simulate(b);
      log({ ev: "simulated", what: b.what, err: s.simulation?.err ?? null, units: s.simulation?.unitsConsumed ?? null, detail: b.detail });
      return `dry:${b.what}`;
    }
    const sig = await send(b, this.bot!, owner, mints);
    this.trail?.push(sig);
    return sig;
  }

  /**
   * THE CHAIN LEDGER (28 Sep: swordcat's cut was booked +0.023 SOL, the chain says −0.206). A flow's SOL is the sum
   * of the bot's balance changes in the transactions that flow sent (live/ledger.ts), not two wallet snapshots that
   * catch whatever else moved in between. Falls back to the snapshot only when a transaction can't be read, and
   * logs both whenever they disagree.
   */
  async chainSol(snapshot: number, what: string, id?: string): Promise<number> {
    const sigs = this.trail ?? [];
    this.trail = null;
    if (DRY || !sigs.length) return snapshot;
    const chain = await sumDeltas(connection(), sigs, this.pub).catch(() => null);
    if (chain === null) {
      log({ ev: "ledger_fallback", what, id, snapshot: +snapshot.toFixed(6), sigs });
      return snapshot;
    }
    if (Math.abs(chain - snapshot) > 0.002) log({ ev: "ledger_mismatch", what, id, chain: +chain.toFixed(6), snapshot: +snapshot.toFixed(6) });
    return chain;
  }

  /** SOL that left the wallet for the open in progress (swap + rent + deposit + fees), from its own transactions. */
  async lockedFor(before: number, id: string): Promise<{ locked: number; sigs: string[] }> {
    const sigs = [...(this.trail ?? [])];
    const snapshot = DRY ? 0 : before - (await solBalance(this.pub));
    return { locked: -(await this.chainSol(-snapshot, "open", id)), sigs };
  }

  /**
   * FAST WATCH, every minute between ticks, for positions below their entry: the last 2 minutes of pool flow. Red
   * flags (a banned wallet selling, one seller dumping ≥ 5% of the pool's token reserve, price −15% since the last
   * tick) force an immediate Jev conviction check; a cut closes through the normal flow.
   */
  async watch(st: State) {
    const now = Math.floor(Date.now() / 1000);
    for (const p of [...st.open]) {
      const x = await poolInfo(p.pool).catch(() => null);
      if (!x) continue;
      // IN PROFIT (Pedro, 28 Sep: signals must follow the decision timeline): insiders' balances vs a minute ago
      // (entry top-10 people, pools excluded; one RPC call). ≥ 1 SOL sold forces the exit check now instead of at
      // the next 5-min tick.
      // A position that went ABOVE its range is re-judged every minute (not every 5): banking on a fall back into the
      // range has to beat the descent (Pedro, 28 Sep).
      if (p.conv?.aboveSince) {
        const hours = (now - p.opened) / 3600;
        const reason = await convictionStep(p, { x, price: x.current_price, valueWithFees: p.value, hours, tickNo: this.tickNo }, log).catch(() => null);
        if (reason) {
          const pnl = await this.closeFlow(p, `${reason}_watch`);
          p.closed = Math.floor(Date.now() / 1000);
          p.exitReason = `${reason}_watch`;
          p.pnl = +pnl.toFixed(6);
          st.open = st.open.filter((q) => q !== p);
          st.closed.push(p);
          if (p.pnl <= BAD_LOSS * p.size) this.pmQueue.push({ p, trigger: `bad_loss_${p.exitReason}` });
          log({ ev: "close", id: p.id, name: p.name, reason: p.exitReason, pnl: p.pnl, held_h: +hours.toFixed(2), sigs: p.sigs });
        }
        continue;
      }
      if (x.current_price >= p.entry) {
        if (!p.conv || p.value <= p.size) continue;
        const ins = await insiderSold(p.conv, p.mint, x.current_price, p.conv.watchUi).catch(() => null);
        if (!ins) continue;
        const first = !p.conv.watchUi;
        p.conv.watchUi = ins.now;
        if (ins.cumPct < CONVICTION.INSIDER_EXIT_PCT && (first || ins.soldSol < 1)) continue;
        log({ ev: "watch", id: p.id, name: p.name, price_vs_entry: +(x.current_price / p.entry).toFixed(3), flags: [ins.cumPct >= CONVICTION.INSIDER_EXIT_PCT ? `insiders_out_${ins.cumPct}pct_since_entry` : `insiders_sold_${ins.soldSol}_sol_1m`] });
        p.conv.lastExitCheckTick = -1e9; // force the exit check now
        const hours = (now - p.opened) / 3600;
        const reason = await convictionStep(p, { x, price: x.current_price, valueWithFees: p.value, hours, tickNo: this.tickNo }, log).catch(() => null);
        if (reason) {
          const pnl = await this.closeFlow(p, `${reason}_watch`);
          p.closed = Math.floor(Date.now() / 1000);
          p.exitReason = `${reason}_watch`;
          p.pnl = +pnl.toFixed(6);
          st.open = st.open.filter((q) => q !== p);
          st.closed.push(p);
          if (p.pnl <= BAD_LOSS * p.size) this.pmQueue.push({ p, trigger: `bad_loss_${p.exitReason}` });
          log({ ev: "close", id: p.id, name: p.name, reason: p.exitReason, pnl: p.pnl, held_h: +hours.toFixed(2), sigs: p.sigs });
        }
        continue;
      }
      if (p.shape !== "spot" && (p.conv?.wasLow ?? false) === false) continue;
      const flows = await poolFlows(p.pool, p.mint, now - 120, now, { full: true, maxPages: 3 }).catch(() => null);
      if (!flows) continue;
      const reserve = Number((x as unknown as { token_x_amount?: number }).token_x_amount ?? 0);
      const raw = [...flows.net].filter(([, d]) => d < 0).sort((a, b) => a[1] - b[1]);
      // AMM pools/vaults (program-owned) aren't sellers: their token balance falls when people BUY through them.
      const programs = await programOwned(raw.slice(0, 5).map(([w]) => w)).catch(() => new Set<string>());
      const sells = raw.filter(([w]) => !programs.has(w));
      const banned = sells.filter(([w]) => blGet(w)?.level === "ban").map(([w]) => w);
      const bigDump = reserve > 0 && sells.length > 0 && -sells[0][1] >= reserve * 0.05;
      const lastPrice = p.lastWatchPrice ?? p.entry;
      const drop = x.current_price / lastPrice < 0.85;
      p.lastWatchPrice = x.current_price;
      const flags = [...(banned.length ? [`banned_seller:${banned[0].slice(0, 6)}`] : []), ...(bigDump ? [`dump_${((-sells[0][1] / reserve) * 100).toFixed(1)}pct_of_reserve`] : []), ...(drop ? ["price_-15%_in_minutes"] : [])];
      log({ ev: "watch", id: p.id, name: p.name, price_vs_entry: +(x.current_price / p.entry).toFixed(3), sellers_2m: sells.length, flags });
      if (!flags.length) continue;
      if (p.conv) p.conv.lastCheckTick = -1e9; // force the Jev check now
      const hours = (now - p.opened) / 3600;
      const reason = await convictionStep(p, { x, price: x.current_price, valueWithFees: p.value, hours, tickNo: this.tickNo }, log).catch(() => null);
      if (reason) {
        const pnl = await this.closeFlow(p, `${reason}_watch`);
        p.closed = Math.floor(Date.now() / 1000);
        p.exitReason = `${reason}_watch`;
        p.pnl = +pnl.toFixed(6);
        st.open = st.open.filter((q) => q !== p);
        st.closed.push(p);
        if (p.pnl <= BAD_LOSS * p.size) this.pmQueue.push({ p, trigger: `bad_loss_${p.exitReason}` });
        log({ ev: "close", id: p.id, name: p.name, reason: p.exitReason, pnl: p.pnl, held_h: +hours.toFixed(2), flags, sigs: p.sigs });
      }
    }
  }

  /** Close a position the books don't hold (failed open, or anything else untracked) and sell its token back. */
  async closeStray(pool: string, position: string, mint: string | null) {
    try {
      for (const b of await closePosition(pool, position, this.pub)) await this.exec(b, null, mint ? [mint] : []);
      if (mint) {
        const raw = await tokenBalanceRaw(this.pub, mint);
        if (raw > 0n) await this.exec(await swapTokenToSol(mint, raw.toString(), this.pub), null, [mint]);
      }
      log({ ev: "stray_closed", pool, position });
    } catch (e) {
      log({ ev: "stray_close_failed", pool, position, err: (e as Error).message.slice(0, 200) });
    }
  }

  /** Two-sided open: swap half to the token, create a centred extended position, fund it; any failure unwinds. */
  async openSpot(st: State, pick: NonNullable<Awaited<ReturnType<typeof pickPool>>["pick"]>, size: number, before: number, veto: Record<string, unknown>, conv: ConvState | undefined, now: number) {
    const mint = pick.x.token_x.address;
    const plan = await planWideSpot(pick.x.address, size, this.pub, { equitySol: st.treasury.equity, openCount: st.open.length }, LIVE_BINS, TOKEN_SHARE);
    const sim = await simulate(plan.swap);
    if (sim.simulation?.err) {
      log({ ev: "open_skipped", name: pick.x.name, reason: "swap_simulation_failed", err: sim.simulation.err });
      return;
    }
    const swapSig = await this.exec(plan.swap, null, [mint]);
    await new Promise((r) => setTimeout(r, 4_000));
    const tokenRaw = await tokenBalanceRaw(this.pub, mint);
    let f: Awaited<ReturnType<typeof plan.finish>>;
    try {
      f = await plan.finish(tokenRaw);
      await this.exec(f.create, null, [mint]);
    } catch (e) {
      log({ ev: "open_failed_rollback", name: pick.x.name, stage: "create", err: (e as Error).message.slice(0, 200) });
      if (tokenRaw > 0n) await this.exec(await swapTokenToSol(mint, tokenRaw.toString(), this.pub), null, [mint]).catch(() => {});
      return;
    }
    try {
      for (const add of await f.addLiquidity()) await this.exec(add, null, [mint]);
    } catch (e) {
      log({ ev: "open_failed_rollback", name: pick.x.name, stage: "add", position: f.detail.position, err: (e as Error).message.slice(0, 200) });
      await this.closeStray(pick.x.address, f.detail.position, mint);
      return;
    }
    const id = `live:${pick.x.address.slice(0, 6)}:${now}`;
    const { locked, sigs } = await this.lockedFor(before, id);
    const d = f.detail;
    const p: LivePos = {
      id, pool: pick.x.address, position: d.position, name: pick.x.name, mint,
      opened: now, size, locked: +locked.toFixed(6), entry: pick.x.current_price, binStep: d.binStep, minBinId: d.minBinId, activeBin: d.activeBin,
      entryFeeRate: feeRate30m(pick.x), peakValue: size, value: size, fees: 0, bins: LIVE_BINS, binsAbove: d.binsAbove, shape: "spot", peakFeeRate: feeRate30m(pick.x), holders: pick.holders,
      why: { ...pick.f, score: pick.s, gmgn: veto }, sigs, conv,
    };
    st.open.push(p);
    log({ ev: "open", id: p.id, name: p.name, pool: p.pool, position: p.position, size, shape: "spot", locked: p.locked, sig: swapSig, score: pick.s, ...pick.f });
  }

  /**
   * Open the setup Jev chose (lp/setups.ts) through the one planner: swap (if the setup holds token) → create →
   * chunked add; any failure unwinds (tokens sold back, half-built position closed). Dry mode simulates the swap and
   * the create (the add can't be built before the position exists) and books a virtual position.
   */
  async openSetup(st: State, pick: NonNullable<Awaited<ReturnType<typeof pickPool>>["pick"]>, setup: Setup, baseSize: number, before: number, veto: Record<string, unknown>, conv: ConvState | undefined, now: number) {
    const size = Math.floor(baseSize * setup.sizeMult * 1e4) / 1e4;
    if (size < POLICY.MIN_POSITION_SOL) {
      log({ ev: "open_skipped", name: pick.x.name, reason: "setup_size_below_minimum", setup: setup.id, size });
      return;
    }
    const mint = pick.x.token_x.address;
    const plan = await planPosition(pick.x.address, size, this.pub, { equitySol: st.treasury.equity, openCount: st.open.length }, { strategy: setup.strategy, tokenShare: setup.tokenShare, bins: setup.bins });
    let swapSig: string | null = null;
    let tokenRaw = 0n;
    if (plan.swap) {
      const sim = await simulate(plan.swap);
      if (sim.simulation?.err) {
        log({ ev: "open_skipped", name: pick.x.name, reason: "swap_simulation_failed", setup: setup.id, err: sim.simulation.err });
        return;
      }
      swapSig = await this.exec(plan.swap, null, [mint]);
      if (DRY) tokenRaw = BigInt(String((plan.swap.detail as { outRaw?: string }).outRaw ?? "0"));
      else {
        await new Promise((r) => setTimeout(r, 4_000));
        tokenRaw = await tokenBalanceRaw(this.pub, mint);
      }
    }
    let f: Awaited<ReturnType<typeof plan.finish>>;
    let createSig: string;
    try {
      f = await plan.finish(tokenRaw);
      createSig = await this.exec(f.create, null, [mint]);
    } catch (e) {
      log({ ev: "open_failed_rollback", name: pick.x.name, setup: setup.id, stage: "create", err: (e as Error).message.slice(0, 200) });
      if (!DRY && tokenRaw > 0n) await this.exec(await swapTokenToSol(mint, tokenRaw.toString(), this.pub), null, [mint]).catch(() => {});
      return;
    }
    if (!DRY) {
      try {
        for (const add of await f.addLiquidity()) await this.exec(add, null, [mint]);
      } catch (e) {
        log({ ev: "open_failed_rollback", name: pick.x.name, setup: setup.id, stage: "add", position: f.detail.position, err: (e as Error).message.slice(0, 200) });
        await this.closeStray(pick.x.address, f.detail.position, mint);
        return;
      }
    }
    const id = `live:${pick.x.address.slice(0, 6)}:${now}`;
    const led = await this.lockedFor(before, id);
    const locked = DRY ? size : led.locked;
    const d = f.detail;
    const p: LivePos = {
      id, pool: pick.x.address, position: d.position, name: pick.x.name, mint,
      opened: now, size, locked: +locked.toFixed(6), entry: pick.x.current_price, binStep: d.binStep, minBinId: d.minBinId, activeBin: d.activeBin,
      entryFeeRate: feeRate30m(pick.x), peakValue: size, value: size, fees: 0, bins: setup.bins, binsAbove: plan.binsAbove, shape: setup.tokenShare === 0 ? "sol" : "spot",
      setup: setup.id, strategy: setup.strategy, tokenShare: setup.tokenShare, peakFeeRate: feeRate30m(pick.x), holders: pick.holders,
      why: { ...pick.f, score: pick.s, gmgn: veto }, sigs: DRY ? [swapSig, createSig].filter((x): x is string => !!x) : led.sigs, conv,
    };
    st.open.push(p);
    log({ ev: "open", id: p.id, name: p.name, pool: p.pool, position: p.position, size, setup: setup.id, strategy: setup.strategy, token_share: setup.tokenShare, bins: setup.bins, locked: p.locked, sig: swapSig ?? createSig, score: pick.s, ...pick.f });
  }

  /** Close + book one position (shared by the copy flow). */
  async closeBook(st: State, p: LivePos, reason: string) {
    const hours = (Date.now() / 1000 - p.opened) / 3600;
    const pnl = await this.closeFlow(p, reason);
    p.closed = Math.floor(Date.now() / 1000);
    p.exitReason = reason;
    p.pnl = +pnl.toFixed(6);
    st.open = st.open.filter((q) => q !== p);
    st.closed.push(p);
    if (DRY) realize(st.treasury, p.pnl);
    if (p.pnl <= BAD_LOSS * p.size) this.pmQueue.push({ p, trigger: `bad_loss_${reason}` });
    log({ ev: "close", id: p.id, name: p.name, reason, pnl: p.pnl, ret: +(p.pnl / p.size).toFixed(4), their_ret: p.copy?.theirPnlPct ?? null, wallet: p.copy?.wallet, held_h: +hours.toFixed(2), sigs: p.sigs });
  }

  /** Did the copied wallet sell the pool's token while its LP was open (≥ DUMP_SELL_SHARE of its deposit)? */
  async isCopyDumper(p: LivePos): Promise<{ soldSol: number; sigs: string[] } | null> {
    const c = p.copy!;
    const to = c.lastSeenOpen - 60; // only sales while their LP was certainly still open
    if (to <= c.theirCreated) return null;
    const f = await poolFlows(p.pool, p.mint, c.theirCreated, to, { maxPages: 3 }).catch(() => null);
    if (!f) return null;
    const sold = (f.net.get(c.wallet) ?? 0) < 0 ? (f.solNet.get(c.wallet) ?? 0) : 0;
    return sold >= COPY.DUMP_SELL_SHARE * c.theirSol ? { soldSol: +sold.toFixed(4), sigs: f.sigs.get(c.wallet) ?? [] } : null;
  }

  /** COPY MODE, every POLL_MS: read the list's open positions, close copies they closed, catch dumpers, copy new ones. */
  async copyStep(st: State) {
    const now = Math.floor(Date.now() / 1000);
    if (now - this.lastRank >= COPY.RANK_EVERY_S) {
      this.lastRank = now;
      const pos = path.join(DIR, "positions.jsonl");
      if (existsSync(pos)) await rankWallets(pos).then((l) => log({ ev: "copy_rank", wallets: l.wallets.length, harvest_until: l.harvest_until })).catch((e) => log({ ev: "error", where: "copy_rank", msg: (e as Error).message.slice(0, 200) }));
    }
    // The list, plus the wallets we hold copies of (a wallet dropped from the list must still be followed out).
    st.shadow ??= [];
    const pending = st.shadow.filter((z) => z.closedAt === undefined && !z.expired);
    const wallets = [...new Set([...copyWallets(), ...st.open.flatMap((p) => (p.copy ? [p.copy.wallet] : [])), ...pending.map((z) => z.wallet)])];
    const theirOpen = new Map<string, Set<string>>();
    const fresh: { w: string; pl: OpenPool; id: string }[] = [];
    for (const w of wallets) {
      const pools = await openPools(w);
      if (!pools) continue; // API hiccup: never read as "they closed"
      const ids = new Set<string>();
      for (const pl of pools)
        for (const id of pl.listPositions) {
          ids.add(id);
          if (!this.seenAt.has(id)) this.seenAt.set(id, { w, t: now, fresh: this.copyPrimed });
          if (pl.tokenYMint !== WSOL_MINT || this.copySeen.has(id)) continue;
          this.copySeen.add(id);
          if (this.copyPrimed) fresh.push({ w, pl, id });
        }
      theirOpen.set(w, ids);
      // Holds: positions of this wallet seen before and gone now. Only ones first seen after priming have a known start.
      for (const [id, z] of this.seenAt) {
        if (z.w !== w || ids.has(id)) continue;
        this.seenAt.delete(id);
        if (!z.fresh) continue;
        const h = ((st.holds ??= {})[w] ??= []);
        h.push(+((now - z.t) / 60).toFixed(1));
        if (h.length > COPY.HOLDS_KEEP) h.splice(0, h.length - COPY.HOLDS_KEEP);
      }
    }
    this.copyPrimed = true;
    // Shadow outcomes: their position closed → store what it made.
    for (const z of pending) {
      const ids = theirOpen.get(z.wallet);
      if (!ids) continue;
      if (ids.has(z.theirPos)) {
        if (now - z.t > COPY.SHADOW_MAX_H * 3600) z.expired = true;
        continue;
      }
      const d = await copyDetail(z.pool, z.wallet, "closed", z.theirPos).catch(() => null);
      z.theirRet = d ? +(num(d.pnlSolPctChange) / 100).toFixed(4) : null;
      z.closedAt = now;
      log({ ev: "shadow_outcome", wallet: z.wallet, name: z.name, decision: z.decision, p: z.p, their_ret: z.theirRet, held_min: Math.round((now - z.t) / 60) });
    }
    if (st.shadow.length > 2000) st.shadow = st.shadow.slice(-2000);
    // TP / SL on our real P&L incl. fees (Meteora's portfolio for the bot: one call, per pool).
    if (st.open.some((p) => p.copy)) {
      const mine = DRY ? null : await openPools(this.pub.toBase58());
      for (const p of [...st.open]) {
        if (!p.copy) continue;
        const row = mine?.find((q) => q.poolAddress === p.pool) as (OpenPool & { pnlSolPctChange?: string }) | undefined;
        if (!row?.pnlSolPctChange) continue;
        const pnl = num(row.pnlSolPctChange) / 100;
        p.copy.pnlPct = +pnl.toFixed(4);
        const hit = p.copy.tp !== null && p.copy.tp !== undefined && pnl >= p.copy.tp ? "take_profit" : pnl <= -(p.copy.sl ?? COPY.SL_FIXED) ? "stop_loss" : null;
        if (!hit) continue;
        try {
          log({ ev: "copy_tpsl", id: p.id, name: p.name, hit, pnl_pct: p.copy.pnlPct, tp: p.copy.tp, sl: p.copy.sl });
          await this.closeBook(st, p, hit);
        } catch (e) {
          log({ ev: "error", where: "copy_tpsl", id: p.id, msg: (e as Error).message.slice(0, 300) });
        }
      }
    }
    // Exits and dumpers.
    for (const p of [...st.open]) {
      if (!p.copy) continue;
      const ids = theirOpen.get(p.copy.wallet);
      if (!ids) continue;
      try {
        if (ids.has(p.copy.theirPos)) {
          p.copy.lastSeenOpen = now;
          if (now - (p.copy.lastDumpCheck ?? 0) >= COPY.DUMP_CHECK_S) {
            p.copy.lastDumpCheck = now;
            const d = await this.isCopyDumper(p);
            if (d) {
              blAdd(p.copy.wallet, "copy_dumper", `${p.id}: sold ${d.soldSol} SOL of ${p.name} into the pool while its LP was open ${d.sigs.slice(0, 2).join(" ")}`);
              log({ ev: "copy_dumper", wallet: p.copy.wallet, id: p.id, name: p.name, sold_sol: d.soldSol, their_sol: p.copy.theirSol });
              await this.closeBook(st, p, "copy_dumper");
            }
          }
          continue;
        }
        // They closed: read their result, check the dump one last time, close ours.
        const d = await copyDetail(p.pool, p.copy.wallet, "closed", p.copy.theirPos).catch(() => null);
        p.copy.theirPnlPct = d ? num(d.pnlSolPctChange) / 100 : null;
        const dump = await this.isCopyDumper(p);
        if (dump) {
          blAdd(p.copy.wallet, "copy_dumper", `${p.id}: sold ${dump.soldSol} SOL of ${p.name} into the pool while its LP was open ${dump.sigs.slice(0, 2).join(" ")}`);
          log({ ev: "copy_dumper", wallet: p.copy.wallet, id: p.id, name: p.name, sold_sol: dump.soldSol, their_sol: p.copy.theirSol });
        }
        await this.closeBook(st, p, dump ? "copy_dumper" : "they_closed");
      } catch (e) {
        log({ ev: "error", where: "copy_exit", id: p.id, msg: (e as Error).message.slice(0, 300) });
      }
    }
    const dropped = transferCheck(st.closed.filter((p) => p.copy).map((p) => ({ wallet: p.copy!.wallet, pnl: p.pnl, size: p.size, theirPnlPct: p.copy!.theirPnlPct })));
    if (dropped.length) log({ ev: "copy_dropped", wallets: dropped });
    // Opens (scan-only mode never opens, so the pause doesn't apply to it).
    if (!SCAN_ONLY && existsSync(path.join(DIR, "PAUSE_OPENS"))) return;
    for (const c of fresh) {
      try {
        await this.openCopy(st, c.w, c.pl, c.id, now);
      } catch (e) {
        log({ ev: "error", where: "copy_open", wallet: c.w, pool: c.pl.poolAddress, msg: (e as Error).message.slice(0, 300) });
      }
    }
  }

  async openCopy(st: State, w: string, pl: OpenPool, theirPos: string, now: number) {
    const skip = (reason: string, extra: Record<string, unknown> = {}) => log({ ev: "copy_skip", reason, wallet: w, pool: pl.poolAddress, name: pl.tokenX, ...extra });
    const size = positionSize(st.treasury, st.open.length, now);
    // Scan-only opens nothing, so the frozen LP treasury (killed 30 Sep) must not gate the scan: it skipped every open
    // as no_room for 24h and the degen got no LP signals (1 Oct).
    if (!size && !SCAN_ONLY) return skip("no_room");
    const RISK = /insider|cut|stop|crash|pedro|blacklist|signal_exit|fee_dead|dumper/;
    const cooling = st.closed.filter((p) => p.closed && now - p.closed < (RISK.test(p.exitReason ?? "") ? 12 : 1) * 3600);
    if ([...st.open, ...cooling].some((p) => p.pool === pl.poolAddress || p.mint === pl.tokenXMint)) return skip("held_or_cooling");
    if (blGet(w)?.level === "ban") return skip("wallet_banned");
    const holds = st.holds?.[w] ?? [];
    if (holds.length >= COPY.FAST_MIN_OBS) {
      const med = [...holds].sort((a, b) => a - b)[Math.floor(holds.length / 2)];
      if (med < COPY.FAST_MEDIAN_MIN) return skip("too_fast", { median_hold_min: med, holds });
    }
    const d = await copyDetail(pl.poolAddress, w, "open", theirPos);
    if (!d) return skip("no_detail");
    const theirSol = num(d.allTimeDeposits?.total?.sol);
    const theirUsd = num((d.allTimeDeposits as unknown as { total: { usd: string } })?.total?.usd);
    if (now - d.createdAt > COPY.FRESH_S) return skip("stale", { age_s: now - d.createdAt });
    if (theirSol < COPY.MIN_THEIR_SOL) return skip("tiny", { their_sol: theirSol });
    // Token exit: a deposit that's mostly token is someone selling a bag into buyers through the LP; copying it means
    // BUYING that token first (they sell, we buy: the copy trader as exit liquidity).
    const theirTokenShare = theirSol > 0 ? num(d.allTimeDeposits?.tokenX?.amountSol) / theirSol : 0;
    if (theirTokenShare > COPY.MAX_THEIR_TOKEN_SHARE) return skip("their_token_exit", { their_token_share: +theirTokenShare.toFixed(2) });
    const x = await poolInfo(pl.poolAddress).catch(() => null);
    if (!x) return skip("no_pool");
    if (x.tvl > 0 && theirUsd / x.tvl >= COPY.MAX_POOL_SHARE) return skip("pool_sized", { share_of_tvl: +(theirUsd / x.tvl).toFixed(2) });
    // Insider: creator or top-10 holder of the coin.
    const info = await tokenInfo(pl.tokenXMint, "sol", 3600).catch(() => null);
    const creator = ((info?.dev as { creator_address?: string } | undefined)?.creator_address ?? null) as string | null;
    if (creator === w) return skip("insider_creator");
    const top = await topHolderBalances(pl.tokenXMint).catch(() => []);
    if (top.some((h) => h.owner === w)) return skip("insider_top10");
    if (creator && blGet(creator)?.level === "ban") return skip("creator_banned");
    // Token safety (the old picker's veto, missing from the copy path until 29 Sep): Token-2022 fee/hook/delegate/
    // pause traps, live mint or freeze authority. Unverified is never safe: an RPC failure skips too.
    const traps = await tokenTraps(pl.tokenXMint).catch(() => null);
    if (traps === null) return skip("token_unverified");
    if (traps.length) return skip("token_traps", { traps });
    // Dump veto.
    const dump = await dump2h(pl.poolAddress, pl.tokenXMint).catch(() => null);
    // Copy quality (lp/copyquality.ts): is THIS position one of the wallet's genuine setups or a loop/scalp?
    const cq = (() => {
      try {
        return copyQuality(DIR, { wallet: w, pool: pl.poolAddress, t: now, depSol: theirSol, tokShare: theirTokenShare, bins: d.upperBinId - d.lowerBinId + 1, minPrice: num(d.minPrice), maxPrice: num(d.maxPrice), binStep: pl.binStep, baseFee: x.pool_config.base_fee_pct });
      } catch {
        return null;
      }
    })();
    const shadow = (decision: Shadow["decision"], p: number | null, tp: number | null, sl: number | null) =>
      (st.shadow ??= []).push({ t: now, wallet: w, pool: pl.poolAddress, name: x.name, theirPos, decision, p, tp, sl, dumpPctl: dump?.pctl ?? null, cq: cq?.score ?? null });
    if (dump && dump.pctl >= COPY.DUMP_VETO_PCTL) {
      shadow("dump_veto", null, null, null);
      return skip("dump_veto", { dump_pctl: dump.pctl, dumped2h: dump.dumped2h });
    }
    // Jev: do I copy it?
    const ours = st.closed.filter((q) => q.copy?.wallet === w);
    const jevState = {
      question: "A wallet on our copy list (fast memecoin LPs who kept winning out of sample) just opened this Meteora DLMM position. Copying = the same bins, ~10% of our equity, exit when they exit (2h cap, -55% stop). Round-trip cost ~1-2% (swaps + fees).",
      // Reference (29 Sep: Jev answered ~0.3 to everything without one): what a TYPICAL copy from this list does.
      reference: {
        list_base_rates: listBase(),
        meaning: "list_base_rates are the fast positions (held <= 3h) of all wallets on the list over the last 21 days: win = share that ended above 0, median/mean = return per position (fees included, before our copy costs), share_ge_20pct / share_le_minus15pct = the tails. Out of sample, the top fifth of such wallets kept making ~+1.4%/position with ~69% winners.",
        our_costs: "~1-2% of the position per round trip; a copy of a median position nets roughly median - 1.5%.",
        how_to_answer: "Start from the list's win rate as the prior for 'profitable before costs', then move it up or down for THIS wallet (its own win/median vs the list), THIS position and pool (fees, size vs TVL, how late we are) and the 2h dump read. Only answer far below the prior with a concrete reason.",
      },
      wallet: { record_21d: walletStats(w), our_copies: ours.length ? { n: ours.length, mean_ret: +(ours.reduce((a, q) => a + (q.pnl ?? 0) / q.size, 0) / ours.length).toFixed(4), their_mean_ret: +(ours.reduce((a, q) => a + (q.copy?.theirPnlPct ?? 0), 0) / ours.length).toFixed(4) } : null },
      their_position: { sol: +theirSol.toFixed(3), usd: Math.round(theirUsd), share_of_pool_tvl: x.tvl > 0 ? +(theirUsd / x.tvl).toFixed(3) : null, bins: d.upperBinId - d.lowerBinId + 1, token_share_of_deposit: +theirTokenShare.toFixed(2), age_s: now - d.createdAt },
      pool: { name: x.name, base_fee_pct: x.pool_config.base_fee_pct, bin_step: x.pool_config.bin_step, tvl: Math.round(x.tvl), mcap: x.token_x.market_cap ? Math.round(x.token_x.market_cap) : null, fee_rate_30m: +feeRate30m(x).toFixed(5), vol_1h: Math.round(x.volume["1h"]), vol_24h: Math.round(x.volume["24h"]) },
      copy_quality: cq
        ? { score: cq.score, fifth_of_list: cq.fifth, historical_band: cq.band, meaning: "A model trained on 289k real LP positions scores THIS position at open (wallet record before now, its burst activity, its record in this pool, the position's shape). On held-out days, among list-quality wallets: top fifth netted +2.6% mean / +3.1% median after costs with 76% winners (median hold ~61 min, the genuine setups); the bottom two fifths lost (loopers, repeat-pool scalps). historical_band = what positions in this score band did out of sample." }
        : "no score (the harvest knows < 10 closed fast positions of this wallet)",
      experience: {
        this_wallet_recent: (st.shadow ?? []).filter((z) => z.wallet === w && typeof z.theirRet === "number").slice(-6).map((z) => ({ name: z.name, their_ret: z.theirRet, held_min: z.closedAt ? Math.round((z.closedAt - z.t) / 60) : null })),
        this_pool_recent: (st.shadow ?? []).filter((z) => z.pool === pl.poolAddress && typeof z.theirRet === "number").slice(-6).map((z) => ({ their_ret: z.theirRet, held_min: z.closedAt ? Math.round((z.closedAt - z.t) / 60) : null })),
        observed_holds_min: st.holds?.[w] ?? [],
      },
      dump_2h: dump ? { pctl: dump.pctl, historical_dump_rate_2h: dump.dumped2h, base_rate: 0.052, note: "chance of a <= -15% 5m close within 2h at this score; top 5% of scores = 30-38%" } : "no read (pool < 24h of candles)",
    };
    const j = await jevAsk("Dexter copy decision", jevState, {
      copy: { type: "noul", instructions: "Will copying this position be profitable after costs by the time the wallet exits (usually minutes to 2h)? The copy_quality score is the strongest single input (out-of-sample: top fifth 76% winners after costs, bottom fifths lose); weigh it with the wallet's record and experience (loops of 1-3 min, recent crashes), how our copies of it did, pool fees vs size, and the 2h dump risk." },
      tp: { type: "choice", instructions: "Take-profit for our copy: close when our P&L incl. fees reaches +X% (before the wallet exits). 'none' = ride until the wallet exits or the 2h cap. These wallets' positions end at a median +2.1% but a mean +6.2%: the edge is the tail (14% end >= +20%), so only cap it when this setup looks like a quick spike.", criteria: Object.fromEntries(COPY.TP_CHOICES.map((c) => [c, c === "none" ? "no take-profit: follow the wallet out" : `close at +${c}%`])) },
    }).catch(() => null);
    const pJev = j?.answers.copy?.noul ?? null;
    const tpC = j?.answers.tp?.choice;
    const tp = tpC && COPY.TP_CHOICES.includes(tpC) ? (tpC === "none" ? null : Number(tpC) / 100) : COPY.TP_DEFAULT;
    const sl = COPY.SL_FIXED;
    log({ ev: "copy_jev", wallet: w, pool: pl.poolAddress, name: x.name, p: pJev, tp, sl, cq: cq?.score ?? null, cq_fifth: cq?.fifth ?? null, cost: j?.usage?.cost ?? null });
    if (SCAN_ONLY) {
      const fee30 = feeRate30m(x);
      const copy = null; // launch tools aren't a filter (Pedro, 30 Sep): token safety, copy quality and fees decide
      const worthy = !copy && !!cq && cq.fifth >= SCAN.MIN_CQ_FIFTH && fee30 >= SCAN.MIN_FEE_30M && x.tvl >= SCAN.MIN_TVL;
      shadow(pJev !== null && pJev >= COPY.JEV_MIN ? "jev_yes_not_opened" : "jev_no", pJev, tp, sl);
      log({ ev: "lp_scan", wallet: w, pool: pl.poolAddress, name: x.name, worthy, copycat: copy, cq: cq?.score ?? null, cq_fifth: cq?.fifth ?? null, fee_30m: +fee30.toFixed(5), tvl: Math.round(x.tvl), p: pJev });
      if (!worthy || now - (scanSent.get(pl.poolAddress) ?? 0) < SCAN.DEDUPE_H * 3600) return;
      scanSent.set(pl.poolAddress, now);
      const sig = { t: now, mint: pl.tokenXMint, symbol: pl.tokenX, pool: pl.poolAddress, wallet: w, their_sol: +theirSol.toFixed(2), bins: d.upperBinId - d.lowerBinId + 1, token_share: +theirTokenShare.toFixed(2), fee_30m: +fee30.toFixed(5), tvl: Math.round(x.tvl), mcap: x.token_x.market_cap ? Math.round(x.token_x.market_cap) : null, cq: cq!.score, cq_fifth: cq!.fifth, jev_p: pJev, dump_pctl: dump?.pctl ?? null };
      const ddir = path.join(process.cwd(), "data", "degen");
      mkdirSync(ddir, { recursive: true });
      appendFileSync(path.join(ddir, "lp_signals.jsonl"), JSON.stringify(sig) + "\n");
      // Pedro, 30 Sep: Telegram every 2h, no event pings: the degen digest lists these (lp_signals.jsonl).
      if (process.env.LP_SIGNAL_PING === "1") await notifySend(`🟣 LP SIGNAL ${x.name}\n${w.slice(0, 6)} opened ${sig.their_sol} SOL · ${sig.bins} bins · ${Math.round(sig.token_share * 100)}% token\npool fees ${(fee30 * 100).toFixed(2)}%/30m of TVL · TVL $${Math.round(x.tvl / 1000)}k · mcap ${sig.mcap ? `$${Math.round(sig.mcap / 1000)}k` : "?"}\ncopy-quality ${cq!.score} (fifth ${cq!.fifth}/5) · Jev ${pJev?.toFixed(2) ?? "n/a"}${dump ? ` · 2h dump pctl ${dump.pctl}` : ""}\nhttps://gmgn.ai/sol/token/${pl.tokenXMint}`).catch(() => {});
      return;
    }
    if (pJev !== null && pJev < COPY.JEV_MIN) {
      shadow("jev_no", pJev, tp, sl);
      return skip("jev_no", { p: pJev });
    }
    // Approved: recorded now as "not opened"; flipped to "copied" once the position exists (a failed open stays).
    shadow("jev_yes_not_opened", pJev, tp, sl);
    const approved = st.shadow![st.shadow!.length - 1];
    // Their exact bins; the token side is whatever of that range sits above the active bin now.
    const lower = d.lowerBinId;
    const upper = d.upperBinId;
    const bins = upper - lower + 1;
    const active = Math.round(Math.log(x.current_price / num(d.minPrice)) / Math.log(1 + pl.binStep / 1e4)) + lower;
    const above = Math.max(0, Math.min(bins, upper - active));
    const tokenShare = above / bins;
    const before = DRY ? 0 : await solBalance(this.pub);
    const need = size + (bins > 69 ? 0.11 : 0.06) + 0.02;
    if (!DRY && before < need) return skip("insufficient_free_sol", { free: +before.toFixed(4), need: +need.toFixed(4) });
    const mint = pl.tokenXMint;
    const n0 = st.open.length;
    this.trail = [];
    try {
      const plan = await planPosition(pl.poolAddress, size, this.pub, { equitySol: st.treasury.equity, openCount: st.open.length }, { strategy: "spot", tokenShare, bins, range: { minBinId: lower, maxBinId: upper } });
      let tokenRaw = 0n;
      if (plan.swap) {
        const sim = await simulate(plan.swap);
        if (sim.simulation?.err) return skip("swap_simulation_failed", { err: sim.simulation.err });
        await this.exec(plan.swap, null, [mint]);
        if (DRY) tokenRaw = BigInt(String((plan.swap.detail as { outRaw?: string }).outRaw ?? "0"));
        else {
          await new Promise((r) => setTimeout(r, 4_000));
          tokenRaw = await tokenBalanceRaw(this.pub, mint);
        }
      }
      let f: Awaited<ReturnType<typeof plan.finish>>;
      try {
        f = await plan.finish(tokenRaw);
        await this.exec(f.create, null, [mint]);
      } catch (e) {
        log({ ev: "open_failed_rollback", name: x.name, stage: "create", err: (e as Error).message.slice(0, 200) });
        if (!DRY && tokenRaw > 0n) await this.exec(await swapTokenToSol(mint, tokenRaw.toString(), this.pub), null, [mint]).catch(() => {});
        return;
      }
      if (!DRY) {
        try {
          for (const add of await f.addLiquidity()) await this.exec(add, null, [mint]);
        } catch (e) {
          log({ ev: "open_failed_rollback", name: x.name, stage: "add", position: f.detail.position, err: (e as Error).message.slice(0, 200) });
          await this.closeStray(pl.poolAddress, f.detail.position, mint);
          return;
        }
      }
      const id = `live:${pl.poolAddress.slice(0, 6)}:${now}`;
      const led = await this.lockedFor(before, id);
      const fd = f.detail;
      const p: LivePos = {
        id, pool: pl.poolAddress, position: fd.position, name: x.name, mint, opened: now, size, locked: +(DRY ? size : led.locked).toFixed(6),
        entry: x.current_price, binStep: fd.binStep, minBinId: fd.minBinId, activeBin: fd.activeBin, entryFeeRate: feeRate30m(x), peakValue: size, value: size, fees: 0,
        bins, binsAbove: above, shape: tokenShare > 0 ? "spot" : "sol", tokenShare, strategy: "spot",
        copy: { wallet: w, theirPos, theirCreated: d.createdAt, theirSol: +theirSol.toFixed(4), theirUsd: Math.round(theirUsd), lastSeenOpen: now, tp, sl },
        why: { copy_of: w, lag_s: now - d.createdAt, their_sol: +theirSol.toFixed(3), dump_pctl: dump?.pctl ?? null, jev_p: pJev, tp, sl }, sigs: DRY ? [] : led.sigs,
      };
      st.open.push(p);
      approved.decision = "copied";
      log({ ev: "open", id, name: x.name, pool: p.pool, position: p.position, size, mode: "copy", copy_of: w, tp, sl, jev_p: pJev, lag_s: now - d.createdAt, bins, token_share: +tokenShare.toFixed(2), their_sol: +theirSol.toFixed(3), locked: p.locked });
    } finally {
      if (this.trail?.length && st.open.length === n0) log({ ev: "open_failed_cost", name: x.name, sol: +(await this.chainSol(0, "open_failed")).toFixed(6) });
      this.trail = null;
    }
  }

  async openFlow(st: State) {
    const now = Math.floor(Date.now() / 1000);
    if (MODE === "copy") return; // copy mode opens in copyStep only
    // PAUSE (Pedro, 29 Sep: "pause the live bot until the 2h models are ready"): data/lp/PAUSE_OPENS blocks new
    // opens only. Open positions keep their exits and hard stops. Delete the file to resume.
    if (existsSync(path.join(DIR, "PAUSE_OPENS"))) return;
    const size = positionSize(st.treasury, st.open.length, now);
    if (!size) return;
    // RE-ENTRY COOLDOWN (Pedro, 28 Sep: FROINK was re-bought token-side 40 s after he closed it for an insider-cluster
    // exit). A pool/coin closed by a risk exit (insiders, cut, stop, Pedro) is off-limits for 12h; after a profit bank
    // or idle recycle, for 1h.
    const RISK = /insider|cut|stop|crash|pedro|blacklist|signal_exit|fee_dead/;
    const cooling = st.closed.filter((p) => p.closed && now - p.closed < (RISK.test(p.exitReason ?? "") ? 12 : 1) * 3600);
    const held = new Set([...st.open, ...cooling].flatMap((p) => [p.pool, p.mint]));
    let pick: Awaited<ReturnType<typeof pickPool>>["pick"] = null;
    let veto: Record<string, unknown> = {};
    let conv: ConvState | undefined;
    let setup: Setup | undefined;
    if (MODE === "conviction") {
      const cv = await convictionPick(held, log, { setups: SETUPS_ON });
      if (!cv) return;
      pick = cv.c;
      veto = { jev_p: cv.p, ...(cv.setup ? { setup: cv.setup.id, jev_p_setup: cv.pSetup, phase: cv.phase } : {}) };
      conv = newConv(baselineOf(cv.d, cv.c.x));
      setup = cv.setup;
    } else ({ pick, veto } = await pickPool(held, log));
    if (!pick) return;
    const before = DRY ? 0 : await solBalance(this.pub);
    // Wide positions need size + ~0.105 SOL rent (refunded on close) + fees. Never start a two-phase open that
    // could run dry halfway and strand an empty position.
    const need = size + (LIVE_BINS > 69 ? 0.11 : 0.045) + 0.02;
    if (!DRY && before < need) {
      log({ ev: "open_skipped", name: pick.x.name, reason: "insufficient_free_sol", free: +before.toFixed(4), need: +need.toFixed(4) });
      return;
    }
    // Every transaction the open sends is collected; an open that doesn't end in a tracked position logs its real
    // cost (swaps both ways, fees, any rent not refunded), which the per-position books never see otherwise.
    const n0 = st.open.length;
    this.trail = [];
    try {
      if (setup) await this.openSetup(st, pick, setup, size, before, veto, conv, now);
      else if (SHAPE === "spot" && !DRY) await this.openSpot(st, pick, size, before, veto, conv, now);
      else await this.openClassic(st, pick, size, before, veto, conv, now);
    } finally {
      if (this.trail?.length && st.open.length === n0) log({ ev: "open_failed_cost", name: pick.x.name, sol: +(await this.chainSol(0, "open_failed")).toFixed(6) });
      this.trail = null;
    }
  }

  /** The original single-shape open (SOL-sided spot, or wide when LIVE_BINS > 69). */
  async openClassic(st: State, pick: NonNullable<Awaited<ReturnType<typeof pickPool>>["pick"]>, size: number, before: number, veto: Record<string, unknown>, conv: ConvState | undefined, now: number) {
    const wide = LIVE_BINS > 69 ? await openWide(pick.x.address, size, this.pub, { equitySol: st.treasury.equity, openCount: st.open.length }, LIVE_BINS) : null;
    const b = wide ? wide.create : await openSolSidedSpot(pick.x.address, size, this.pub, { equitySol: st.treasury.equity, openCount: st.open.length });
    if (!DRY) {
      // Preflight: a simulation that fails here would fail on-chain too (and cost fees).
      const s = await simulate(b);
      if (s.simulation?.err) {
        log({ ev: "open_skipped", name: pick.x.name, reason: "simulation_failed", err: s.simulation.err, logs: s.simulation.logs });
        return;
      }
    }
    const sig = await this.exec(b, null, [pick.x.token_x.address]);
    // Wide: the position exists empty now; fund it (chunked). In dry mode the position doesn't exist, so skip.
    if (wide && !DRY) {
      // ROLLBACK (28 Sep incident): if funding fails after the position exists, close it at once, so no untracked,
      // half-funded position is left behind (one holding 0.548 SOL made equity look −13% and tripped the daily stop).
      try {
        for (const add of await wide.addLiquidity()) await this.exec(add, null, [pick.x.token_x.address]);
      } catch (e) {
        log({ ev: "open_failed_rollback", name: pick.x.name, position: wide.detail.position, err: (e as Error).message.slice(0, 200) });
        await this.closeStray(pick.x.address, wide.detail.position, pick.x.token_x.address);
        return;
      }
    }
    const id = `live:${pick.x.address.slice(0, 6)}:${now}`;
    const led = await this.lockedFor(before, id);
    const locked = DRY ? size : led.locked;
    const d = b.detail as { position: string; minBinId: number; activeBin: number; binStep: number };
    const p: LivePos = {
      id, pool: pick.x.address, position: d.position, name: pick.x.name, mint: pick.x.token_x.address,
      opened: now, size, locked: +locked.toFixed(6), entry: pick.x.current_price, binStep: d.binStep, minBinId: d.minBinId, activeBin: d.activeBin,
      entryFeeRate: feeRate30m(pick.x), peakValue: size, value: size, fees: 0, bins: wide ? LIVE_BINS : 69, peakFeeRate: feeRate30m(pick.x), holders: pick.holders, why: { ...pick.f, score: pick.s, gmgn: veto, mode: MODE }, sigs: DRY ? [sig] : led.sigs, conv,
    };
    st.open.push(p);
    log({ ev: "open", id: p.id, name: p.name, pool: p.pool, position: p.position, size, locked: p.locked, sig, score: pick.s, ...pick.f });
  }

  /** Remove everything, claim, close, then sell the leftover token. Returns realized PnL in SOL. */
  async closeFlow(p: LivePos, reason: string): Promise<number> {
    if (DRY) {
      log({ ev: "dry_close", id: p.id, reason, note: "virtual position: close/swap not buildable, valued with the bin model" });
      return p.value - p.size - costOf(p.size);
    }
    const before = await solBalance(this.pub);
    this.trail = [];
    for (const b of await closePosition(p.pool, p.position, this.pub)) p.sigs.push(await this.exec(b, null, [p.mint]));
    const raw = await tokenBalanceRaw(this.pub, p.mint);
    if (raw > 0n) {
      for (let a = 0; a < 3; a++) {
        try {
          p.sigs.push(await this.exec(await swapTokenToSol(p.mint, raw.toString(), this.pub), null, [p.mint]));
          break;
        } catch (e) {
          if (!(e instanceof BlockhashExpired) || a === 2) {
            // Unsold token stays in the wallet; it's logged so the next review can deal with it.
            log({ ev: "swap_failed", id: p.id, mint: p.mint, raw: raw.toString(), err: (e as Error).message.slice(0, 200) });
            break;
          }
        }
      }
    }
    // Maintenance: close the now-empty token accounts so their rent comes back (native sol-incinerator).
    try {
      const pl = await maintenancePlan(this.pub, new Set(this.openMints.filter((m) => m !== p.mint)));
      for (const b of pl.builds) p.sigs.push(await this.exec(b, null, pl.swaps));
      if (pl.closes) log({ ev: "maintenance", id: p.id, closes: pl.closes, rent_back_sol: +pl.rentBackSol.toFixed(6) });
    } catch (e) {
      log({ ev: "maintenance_failed", id: p.id, err: (e as Error).message.slice(0, 200) });
    }
    const back = await this.chainSol((await solBalance(this.pub)) - before, "close", p.id);
    return back - p.locked;
  }

  async payout(st: State, now: number) {
    const trial: Treasury = structuredClone(st.treasury);
    const { paid } = settle(trial, now);
    if (paid <= 0) {
      if (trial.lastSettle !== st.treasury.lastSettle) st.treasury = trial; // costs booked, nothing to pay
      return;
    }
    if (!this.owner) {
      log({ ev: "payout_booked_only", sol: paid, note: "DEXTER_OWNER_ADDRESS unset (dry): payout booked, no transfer built" });
      st.treasury = trial;
      return;
    }
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: this.pub, toPubkey: this.owner, lamports: Math.floor(paid * 1e9) }));
    tx.feePayer = this.pub;
    tx.recentBlockhash = (await connection().getLatestBlockhash()).blockhash;
    const b: Built = { what: "payout_to_pedro", tx, signers: [], guard: checkTransaction(tx, this.pub, this.owner), detail: { sol: paid, to: this.owner.toBase58() } };
    const sig = await this.exec(b, this.owner, []);
    st.treasury = trial; // only after the transfer went through (or was simulated in dry mode)
    log({ ev: "payout", sol: paid, sig, equity: st.treasury.equity });
  }

  async tick(st: State): Promise<"continue" | "stop"> {
    this.tickNo++;
    const now = Math.floor(Date.now() / 1000);
    // 1. Value open positions.
    this.openMints = st.open.map((p) => p.mint);
    const pools = new Map<string, Pool>();
    for (const p of st.open) {
      const x = await poolInfo(p.pool).catch(() => null);
      if (x) pools.set(p.pool, x);
    }
    const chain = DRY ? [] : await getPositions(this.pub);
    // ORPHANS: any on-chain bot position the books don't track is a failed open (opens finish within one tick, and
    // marking runs before opening), so it's closed now and its SOL comes back before equity is measured.
    if (!DRY) {
      const tracked = new Set(st.open.map((p) => p.position));
      const seenNow = new Set<string>();
      for (const c of chain.filter((q) => !tracked.has(q.position))) {
        seenNow.add(c.position);
        // Only when seen on two consecutive ticks: a manual test round trip (~1 min) is never mistaken for an orphan.
        if (!this.orphanSeen.has(c.position)) continue;
        log({ ev: "orphan_found", pool: c.pool, position: c.position, totalY: c.totalY, totalX: c.totalX });
        this.trail = [];
        await this.closeStray(c.pool, c.position, null);
        log({ ev: "orphan_closed_sol", position: c.position, sol: +(await this.chainSol(0, "orphan")).toFixed(6) });
      }
      this.orphanSeen = seenNow;
    }
    for (const p of st.open) {
      const x = pools.get(p.pool);
      if (!x) continue;
      if (DRY) {
        const dtH = Math.min(1, (Date.now() - st.lastTick) / 3.6e6) || TICK_MS / 3.6e6;
        const rg = p.setup ? shapeRange(p) : { low: rangeLowOf(p), high: p.entry };
        const inRange = x.current_price <= rg.high && x.current_price >= rg.low;
        const v = p.setup ? shapeValue(p, x.current_price).value : modelValue(p, x.current_price);
        if (inRange) p.fees += v * feeRate30m(x) * 2 * dtH * FEE_K;
        p.value = v + p.fees;
      } else {
        const c = chain.find((q) => q.position === p.position);
        if (!c) continue; // not visible yet (or closed outside the bot): leave the last value
        const dx = await decimals(p.mint);
        const tokenUi = (Number(c.totalX) + Number(c.feeX)) / 10 ** dx;
        p.fees = Number(c.feeY) / 1e9 + (Number(c.feeX) / 10 ** dx) * x.current_price;
        p.value = (Number(c.totalY) + Number(c.feeY)) / 1e9 + tokenUi * x.current_price;
      }
      p.peakValue = Math.max(p.peakValue, p.value);
    }
    // 2. Equity from the chain (live); dry keeps the treasury's own books.
    const unrealized = st.open.reduce((a, p) => a + p.value - p.locked, 0);
    // Scan-only holds nothing: the wallet's SOL is the degen trader's (Pedro, 30 Sep), so the LP treasury stays frozen at
    // its last real value instead of claiming the wallet (1 Oct: both books counted the same ~1 SOL).
    if (!DRY && !SCAN_ONLY) st.treasury.equity = +((await solBalance(this.pub)) + st.open.reduce((a, p) => a + p.locked, 0) - st.treasury.costs).toFixed(6);
    // Pedro-approved reset of a FALSE daily stop (data/lp/RESET_DAILY_STOP): unpause and restart the day's baseline
    // from the real equity. Never clears a kill switch (only a human restart does).
    const resetFile = path.join(DIR, "RESET_DAILY_STOP");
    if (!DRY && existsSync(resetFile) && !st.treasury.killed) {
      st.treasury.pausedUntil = 0;
      st.treasury.dayStart = { t: now, equityMtm: st.treasury.equity + unrealized };
      st.treasury.events.push({ t: now, ev: "daily_stop_reset", sol: st.treasury.equity, note: readFileSync(resetFile, "utf8").trim().slice(0, 200) });
      log({ ev: "daily_stop_reset", equity: st.treasury.equity, note: readFileSync(resetFile, "utf8").trim().slice(0, 200) });
      unlinkSync(resetFile);
      save(st); // persist now: a restart mid-tick (deploy) once undid a reset that was only in memory
    }
    // RESTATEMENT (data/lp/RESTATE.json: {"<closed id>" | "_untracked": {"pnl": sol, "note": "why"}}): a closed position's booked P&L
    // corrected to the chain ledger (28 Sep: swordcat booked +0.023, chain −0.206). Books only: equity is already the
    // chain's. A restated bad loss gets the post-mortem it missed.
    const restateFile = path.join(DIR, "RESTATE.json");
    if (existsSync(restateFile)) {
      const fix = JSON.parse(readFileSync(restateFile, "utf8")) as Record<string, { pnl: number; note?: string }>;
      for (const [id, r] of Object.entries(fix)) {
        // "_untracked": SOL lost outside any tracked position (failed opens, strays), found by reconciling the wallet.
        if (id === "_untracked") {
          log({ ev: "untracked_cost", sol: r.pnl, note: r.note });
          continue;
        }
        const p = st.closed.find((q) => q.id === id);
        if (!p) {
          log({ ev: "restate_skipped", id, reason: "not a closed position" });
          continue;
        }
        log({ ev: "restate", id, name: p.name, was: p.pnl, pnl: r.pnl, note: r.note });
        const bad = (p.pnl ?? 0) > BAD_LOSS * p.size && r.pnl <= BAD_LOSS * p.size;
        p.pnl = r.pnl;
        if (bad) this.pmQueue.push({ p, trigger: `bad_loss_${p.exitReason}_restated` });
      }
      unlinkSync(restateFile);
      save(st);
    }
    // 3. Treasury risk. Scan-only opens nothing and the wallet is the degen trader's (Pedro, 30 Sep): its coins read as
    // lost LP equity, so the LP kill switch fired every loop and stopped the scan. No LP treasury risk while scanning.
    const risk = SCAN_ONLY ? "ok" : riskCheck(st.treasury, unrealized, now);
    if (risk === "close_all") log({ ev: "treasury", action: "close_all", last: st.treasury.events.at(-1) });
    // 4. Exits.
    // Pedro's manual close request (data/lp/CLOSE_REQUEST.json: {"which": "profitable" | "all" | [position ids]}),
    // executed through the normal close flow so state, swaps, maintenance and logs stay consistent.
    const reqFile = path.join(DIR, "CLOSE_REQUEST.json");
    const req = existsSync(reqFile) ? (JSON.parse(readFileSync(reqFile, "utf8")) as { which: "profitable" | "all" | string[] }) : null;
    if (req) log({ ev: "close_request", which: req.which });
    for (const p of [...st.open]) {
      const x = pools.get(p.pool);
      if (!x) continue;
      try {
        const hours = (now - p.opened) / 3600;
        const manual = req && (req.which === "all" || (req.which === "profitable" && p.value - p.size > 0) || (Array.isArray(req.which) && req.which.includes(p.id)));
        if (manual) {
          const pnl = await this.closeFlow(p, "pedro_close");
          p.closed = Math.floor(Date.now() / 1000);
          p.exitReason = "pedro_close";
          p.pnl = +pnl.toFixed(6);
          st.open = st.open.filter((q) => q !== p);
          st.closed.push(p);
          if (DRY) realize(st.treasury, p.pnl);
          log({ ev: "close", id: p.id, name: p.name, reason: "pedro_close", pnl: p.pnl, held_h: +hours.toFixed(2), sigs: p.sigs });
          continue;
        }
        const { crash, change_1h } = await crashCheck(p.pool);
        const feeFade = p.entryFeeRate > 0 ? feeRate30m(x) / p.entryFeeRate : 1;
        const pnlNow = p.value - p.locked;
        const state = {
          held_h: +hours.toFixed(2), pnl_sol: +pnlNow.toFixed(4), fees_sol: +p.fees.toFixed(4), value_sol: +p.value.toFixed(4),
          price_vs_entry: +(x.current_price / p.entry).toFixed(3), in_range: x.current_price <= p.entry && x.current_price >= rangeLowOf(p), out_above: x.current_price > p.entry,
          fee_rate_now_vs_entry: +feeFade.toFixed(2), drawdown_from_peak: +(p.value / p.peakValue - 1).toFixed(3), vol_1h_usd: Math.round(x.volume["1h"]), change_1h,
        };
        // Setups: the range break is the setup's real bottom; token-only (breakout) has none: below its range it just
        // holds the token, and the −40% stop + Jev checks decide.
        const hardLow = p.setup ? (p.tokenShare === 1 ? 0 : shapeRange(p).low) : rangeLowOf(p);
        let reason = await hardExit({ price: x.current_price, rangeLow: hardLow, valuePlusFees: p.value, size: p.size, riskStop: risk === "close_all", crash, checkBlacklist: this.tickNo % 6 === 0, pool: p.pool, mint: p.mint, hours, maxHoldH: MODE === "conviction" ? CONVICTION.MAX_HOLD_H : MODE === "copy" ? COPY.MAX_HOLD_H : undefined });
        // Copy mode: their exit (copyStep) is the exit; here only the hard backstops.
        if (MODE === "copy" && !reason) continue;
        if (MODE === "conviction") {
          // Conviction exits replace trail + Jev-close: lower bins → Jev conviction checks; round trip → out.
          if (!reason) reason = await convictionStep(p, { x, price: x.current_price, valueWithFees: p.value, hours, tickNo: this.tickNo }, log);
          if (!reason) continue;
        }
        // TRAIL (exit-lab winner at 180 bins: worst 1% −5% vs −14% for holding): momentum stop when the pool's fee
        // flow falls under 40% of its peak since entry (after 1h), profit lock keeping 75% of the peak gain once up
        // ≥1%. No re-anchoring (it chased reversals in the replay). Not subject to the 6h minimum hold.
        if (!reason && MODE === "default") {
          const rate = feeRate30m(x);
          p.peakFeeRate = Math.max(p.peakFeeRate ?? 0, rate);
          const gain = p.value - p.size;
          const peakGain = p.peakValue - p.size;
          if (hours >= 1 && p.peakFeeRate > 0 && rate < 0.4 * p.peakFeeRate) reason = "momentum_fade";
          else if (peakGain >= 0.01 * p.size && gain < 0.75 * peakGain) reason = "trail_lock";
        }
        if (!reason && MODE === "default" && hours >= MIN_HOLD_H) {
          const j = await jevClose(state);
          log({ ev: "jev", id: p.id, p_close: j.p, ...state });
          if (j.close) reason = `jev_${j.p?.toFixed(2)}`;
        }
        if (!reason) continue;
        const pnl = await this.closeFlow(p, reason);
        p.closed = Math.floor(Date.now() / 1000);
        p.exitReason = reason;
        p.pnl = +pnl.toFixed(6);
        st.open = st.open.filter((q) => q !== p);
        st.closed.push(p);
        if (DRY) realize(st.treasury, p.pnl);
        if (p.pnl <= BAD_LOSS * p.size || risk === "close_all") this.pmQueue.push({ p, trigger: risk === "close_all" ? (st.treasury.killed ? "KILL" : "daily_stop") : `bad_loss_${reason}` });
        log({ ev: "close", id: p.id, name: p.name, reason, pnl: p.pnl, held_h: +hours.toFixed(2), sigs: p.sigs });
      } catch (e) {
        log({ ev: "error", where: "exit", id: p.id, msg: (e as Error).message.slice(0, 300) });
      }
    }
    if (req) {
      try {
        unlinkSync(reqFile);
      } catch {}
    }
    // POST-MORTEM RE-RUNS (data/lp/RERUN_POSTMORTEM.json: {"ids": [closed ids], "lastTry"?: unix s}): for post-mortems that
    // read no pool transactions (28 Sep: swordcat's ran while Helius was out of credits; public RPC lacks
    // getTransactionsForAddress). Tried at most hourly, only while Helius answers; the old verdict is kept as .v1.json.
    // Ids whose re-run still reads 0 txs stay in the file for the next try.
    const rerunFile = path.join(DIR, "RERUN_POSTMORTEM.json");
    if (!DRY && existsSync(rerunFile) && rpc.exhaustedUntil < Date.now()) {
      const rq = JSON.parse(readFileSync(rerunFile, "utf8")) as { ids: string[]; lastTry?: number };
      if (now - (rq.lastTry ?? 0) >= 3600) {
        const left: string[] = [];
        for (const id of rq.ids) {
          const p = st.closed.find((q) => q.id === id);
          if (!p) continue;
          const f = path.join(DIR, "postmortems", `${id.replace(/[:/]/g, "_")}.json`);
          const v1 = f.replace(/\.json$/, ".v1.json");
          if (existsSync(f) && !existsSync(v1)) renameSync(f, v1);
          else if (existsSync(f)) unlinkSync(f);
          const pm = (await investigate({ id: p.id, pool: p.pool, mint: p.mint, name: p.name, opened: p.opened, closed: p.closed!, pnl: p.pnl!, size: p.size, exitReason: p.exitReason!, holdersAtEntry: p.holders }, "rerun_with_pool_txs").catch((e) => ({ error: (e as Error).message }))) as { verdict?: { cause?: string; avoidable?: number }; crash?: { pool_txs_read?: number }; error?: string };
          const txs = pm.crash?.pool_txs_read ?? 0;
          if (!txs) {
            left.push(id);
            if (existsSync(f)) unlinkSync(f);
            if (existsSync(v1)) renameSync(v1, f); // keep the old verdict in place until a real one exists
          }
          log({ ev: "postmortem_rerun", id, ok: txs > 0, pool_txs_read: txs, cause: pm.verdict?.cause ?? null, avoidable: pm.verdict?.avoidable ?? null, err: pm.error });
          if (txs) log({ ev: "postmortem", id, trigger: "rerun_with_pool_txs", cause: pm.verdict?.cause ?? null, avoidable: pm.verdict?.avoidable ?? null });
        }
        if (left.length) writeFileSync(rerunFile, JSON.stringify({ ids: left, lastTry: now }));
        else unlinkSync(rerunFile);
      }
    }
    // Post-mortems (one per pool per tick).
    const seen = new Set<string>();
    while (this.pmQueue.length) {
      const { p, trigger } = this.pmQueue.shift()!;
      if (seen.has(p.pool)) continue;
      seen.add(p.pool);
      const pm = await investigate({ id: p.id, pool: p.pool, mint: p.mint, name: p.name, opened: p.opened, closed: p.closed!, pnl: p.pnl!, size: p.size, exitReason: p.exitReason!, holdersAtEntry: p.holders }, trigger).catch((e) => ({ error: (e as Error).message }));
      log({ ev: "postmortem", id: p.id, trigger, cause: (pm as { verdict?: { cause?: string } }).verdict?.cause ?? null });
    }
    // Kill switch: everything closed above; stop until Pedro restarts by hand.
    if (!SCAN_ONLY && st.treasury.killed) {
      writeFileSync(ALERT, JSON.stringify({ t: Date.now(), treasury: st.treasury, open_left: st.open.map((p) => p.id), blacklist_size: blAll().length, message: "KILL SWITCH: −30% from high-water mark. Post-mortems in data/lp/postmortems/. Review, then restart by hand." }, null, 1));
      log({ ev: "ALERT", kind: "kill_switch" });
      return "stop";
    }
    // 5. Daily settle and payout. Off while scanning (Pedro, 30 Sep): the wallet is the degen trader's, and the degen
    // profit split (1/3 Pedro, 1/3 treasury, 1/3 reinvest) will be the only payout.
    if (!SCAN_ONLY) try {
      await this.payout(st, now);
    } catch (e) {
      log({ ev: "error", where: "payout", msg: (e as Error).message.slice(0, 300) });
    }
    // 6. Maybe open one.
    try {
      await this.openFlow(st);
    } catch (e) {
      log({ ev: "error", where: "open", msg: (e as Error).message.slice(0, 300) });
    }
    return "continue";
  }
}

async function main() {
  mkdirSync(DIR, { recursive: true });
  const r = new Runner();
  const st = await load(async () => (DRY ? DRY_START_SOL : solBalance(r.pub)));
  // Tick numbers restart at 0 with the process, but positions remember the tick of their last Jev check: after a
  // restart that silenced conviction and exit checks until the counter caught up (28 Sep, after several deploys).
  // Every open position is due for its checks at start.
  for (const p of st.open) if (p.conv) {
    p.conv.lastCheckTick = -1e9;
    p.conv.lastExitCheckTick = -1e9;
  }
  if (SCAN_ONLY) console.log(`Dexter LP runner SCAN-ONLY · mode ${MODE} · alerts only, opens nothing, no treasury (wallet ${r.pub.toBase58()} is the degen trader's)`);
  else console.log(`Dexter LP runner ${DRY ? "DRY (simulate only)" : "LIVE"} · mode ${MODE} · ≤${POLICY.MAX_OPEN} × ${POLICY.MAX_POSITION_SHARE * 100}% as ${r.pub.toBase58()} · equity ${st.treasury.equity.toFixed(3)} SOL · payouts ${POLICY.SWEEP_SHARE * 100}% to ${r.owner?.toBase58() ?? "(unset)"} · tick ${TICK_MS / 60000}m`);
  let lastFull = 0;
  for (;;) {
    if (lastFull && Date.now() - lastFull < TICK_MS && (MODE === "copy" || !DRY)) {
      const t0 = Date.now();
      try {
        if (MODE === "copy") await r.copyStep(st);
        else await r.watch(st);
        save(st);
      } catch (e) {
        log({ ev: "error", where: MODE === "copy" ? "copy" : "watch", msg: (e as Error).message.slice(0, 300) });
      }
      const every = MODE === "copy" ? COPY.POLL_MS : WATCH_MS;
      await new Promise((res) => setTimeout(res, Math.max(1000, every - (Date.now() - t0))));
      continue;
    }
    lastFull = Date.now();
    let verdict: "continue" | "stop" = "continue";
    try {
      verdict = await r.tick(st);
    } catch (e) {
      log({ ev: "error", where: "tick", msg: (e as Error).message.slice(0, 300) });
      // Helius plan exhausted (seen through any client, e.g. web3's Connection): fail everything over for an hour
      // and run the tick again now on the fallback, so no decisions are skipped.
      if (/max usage/i.test((e as Error).message) && rpc.exhaustedUntil < Date.now()) {
        rpc.exhaustedUntil = Date.now() + 3600_000;
        log({ ev: "rpc_failover", note: "Helius max usage reached: public RPC for 1h, then Helius is tried again" });
        try {
          verdict = await r.tick(st);
        } catch (e2) {
          log({ ev: "error", where: "tick_retry", msg: (e2 as Error).message.slice(0, 300) });
        }
      }
    }
    st.lastTick = Date.now();
    save(st);
    const t = st.treasury;
    if (SCAN_ONLY) console.log(`${new Date().toISOString()} scan-only · no LP positions · the wallet is the degen trader's`);
    else console.log(`${new Date().toISOString()} equity ${t.equity.toFixed(4)} · open ${st.open.length} · closed ${st.closed.length} · paid to Pedro ${t.swept.toFixed(4)}${t.killed ? " · KILLED" : ""}`);
    if (verdict === "stop" || ONCE) return;
    await new Promise((res) => setTimeout(res, MODE === "copy" ? COPY.POLL_MS : DRY ? TICK_MS : WATCH_MS));
  }
}

if (process.argv[1]?.endsWith("runner.ts"))
  main().catch((e) => {
    console.error(`${e.name}: ${e.message}`);
    process.exit(1);
  });
