import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { get as blGet } from "./blacklist";

/**
 * COPY TRADER, PAPER (Pedro, 29 Sep: "visibility on what the top earners on Meteora are doing ... copy-trade them
 * really quick"; 3.5 SOL paper bankroll). The wallets are the fast memecoin LPs that kept winning out of sample
 * (lab/copyrank.py → copy_wallets.json). Every POLL_S their open positions are read from Meteora's portfolio API;
 * a position we haven't seen, opened in the last FRESH_S, is copied at the price we see NOW (the lag is the test).
 *
 *   range     their exact price range, re-used at our entry price (bins below our entry hold SOL, above hold token
 *             bought at entry with SWAP_COST); valued per bin like the paper trader (spot: equal value per bin)
 *   fees      THEIR measured fees per SOL deposited in that same range (claimed + unclaimed, from the position API),
 *             credited from our entry on: chain data, not a model
 *   exit      when their position closes; backstops: MAX_HOLD_H and a STOP on value + fees
 *   log       every copy records the detection lag, our entry vs their entry price, and at close our return vs theirs
 *
 * usage: tsx src/dexter/lp/copy.ts            run (state: data/lp/copy_state.json, log: data/lp/copy_log.jsonl)
 *        tsx src/dexter/lp/copy.ts report     the ledger so far
 */
const API = "https://dlmm.datapi.meteora.ag";
const WSOL = "So11111111111111111111111111111111111111112";
const DIR = process.env.LP_DIR ?? path.join(process.cwd(), "data", "lp");
const STATE = path.join(DIR, "copy_state.json");
const SIGNAL_ONLY = process.env.COPY_SIGNAL_ONLY === "1";
const COPY_SIGNALS = path.join(process.cwd(), "data", "degen", "copy_signals.jsonl");
const LOG = path.join(DIR, "copy_log.jsonl");
const WALLETS = path.join(process.cwd(), "src", "dexter", "lp", "copy_wallets.json");
const LIVE_WALLETS = path.join(DIR, "copy_wallets.json"); // the daily re-rank on the volume wins over the committed list
const DROPPED = path.join(DIR, "copy_dropped.json"); // wallets whose copies didn't carry their edge (live evidence)
const C = {
  START_SOL: 3.5,
  SIZE_SOL: 0.35, // 10% of the paper bankroll per copy
  MAX_OPEN: 8,
  POLL_S: 20,
  FRESH_S: 600, // only copy positions opened in the last 10 min (older ones: we'd be copying a stale entry)
  MIN_THEIR_SOL: 0.2,
  MAX_HOLD_H: 2,
  STOP: 0.35, // close when value + fees < 65% of size
  SWAP_COST: 0.01, // per swap leg (token side at entry, token side back at exit)
  FEE_EVERY_S: 60,
};

type Pos = {
  id: string; wallet: string; pool: string; name: string; theirPos: string; theirCreated: number; theirEntryPrice: number;
  opened: number; entry: number; size: number; lo: number; hi: number; bins: number; binStep: number;
  fees: number; feeRatio0: number | null; lastFeeCheck: number; value: number; lastPrice: number; peak: number;
  closed?: number; exitReason?: string; pnl?: number; theirPnlPct?: number | null;
};
type State = { cash: number; open: Pos[]; closed: Pos[]; seen: Record<string, number>; started: number };

export const WSOL_MINT = WSOL;
const now = () => Math.floor(Date.now() / 1000);
const log = (e: Record<string, unknown>) => appendFileSync(LOG, JSON.stringify({ t: now(), ...e }) + "\n");
const load = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { cash: C.START_SOL, open: [], closed: [], seen: {}, started: now() });
const save = (s: State) => writeFileSync(STATE, JSON.stringify(s, null, 1));
export const num = (x: unknown) => Number(x ?? 0) || 0;

let last = 0;
async function get<T>(p: string): Promise<T | null> {
  const wait = last + 700 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  last = Date.now();
  const r = await fetch(API + p, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  return r?.ok ? ((await r.json()) as T) : null;
}

export type OpenPool = { poolAddress: string; tokenX: string; tokenXMint: string; tokenYMint: string; binStep: number; poolPrice: number; listPositions: string[] };
export type PosDetail = { positionAddress: string; createdAt: number; minPrice: string; maxPrice: string; lowerBinId: number; upperBinId: number; poolActivePrice: string; pnlSolPctChange: string; isClosed: boolean;
  allTimeDeposits: { total: { sol: string }; tokenX: { amountSol: string }; tokenY: { amountSol: string } }; allTimeFees: { total: { sol: string } };
  unrealizedPnl?: { unclaimedFeeTokenX: { amountSol: string }; unclaimedFeeTokenY: { amountSol: string } } };

export const openPools = async (w: string) => (await get<{ pools: OpenPool[] }>(`/portfolio/open?user=${w}&page_size=100`))?.pools ?? null;
export async function detail(pool: string, w: string, status: "open" | "closed", position: string) {
  const j = await get<{ positions: PosDetail[] }>(`/positions/${pool}/pnl?user=${w}&status=${status}&page=1&page_size=100`);
  return j?.positions.find((p) => p.positionAddress === position) ?? null;
}
/** Their fees earned per SOL deposited (claimed + unclaimed). */
export function feeRatio(d: PosDetail): number | null {
  const dep = num(d.allTimeDeposits?.total?.sol);
  if (dep <= 0) return null;
  const unclaimed = num(d.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + num(d.unrealizedPnl?.unclaimedFeeTokenY?.amountSol);
  return (num(d.allTimeFees?.total?.sol) + unclaimed) / dep;
}

/** Spot value of our copy at price p: equal value per bin at entry; bins below entry hold SOL, above hold token. */
function valueAt(q: Pos, p: number) {
  const s = q.size / q.bins;
  let v = 0;
  for (let k = 0; k < q.bins; k++) {
    const pk = q.lo * (1 + q.binStep / 1e4) ** k;
    if (pk <= q.entry) v += p < pk ? (s * p) / pk : s; // SOL bin: converts to token as price falls through it
    else v += p > pk ? (s / q.entry) * pk : (s / q.entry) * p; // token bin: converts to SOL as price rises through it
  }
  return v;
}
const tokenValue = (q: Pos, p: number) => {
  // value still in token at p (what must be swapped back at exit)
  const s = q.size / q.bins;
  let t = 0;
  for (let k = 0; k < q.bins; k++) {
    const pk = q.lo * (1 + q.binStep / 1e4) ** k;
    if (pk <= q.entry) t += p < pk ? (s * p) / pk : 0;
    else t += p > pk ? 0 : (s / q.entry) * p;
  }
  return t;
};

async function tick(st: State, wallets: string[]) {
  const t0 = now();
  const poolPrice = new Map<string, number>();
  const stillOpen = new Map<string, Set<string>>(); // wallet → their open position ids
  for (const w of wallets) {
    const pools = await openPools(w);
    if (!pools) continue; // API hiccup: never treat as "they closed"
    const ids = new Set<string>();
    for (const pl of pools) {
      poolPrice.set(pl.poolAddress, pl.poolPrice);
      for (const id of pl.listPositions) ids.add(id);
      if (pl.tokenYMint !== WSOL) continue;
      for (const id of pl.listPositions) {
        if (st.seen[id]) continue;
        st.seen[id] = t0;
        if (st.started === t0 || st.started > t0 - C.POLL_S * 2) continue; // first pass: learn what's already open
        // Signal for Dexter (Pedro, 30 Sep: "copy seems to have nice signals, use it for dexter as coins to check and
        // more data to Jev"): every fresh position a listed wallet opens, copied on paper or not.
        appendFileSync(COPY_SIGNALS, JSON.stringify({ t: t0, mint: pl.tokenXMint, symbol: pl.tokenX, pool: pl.poolAddress, wallet: w }) + "\n");
        if (SIGNAL_ONLY) continue; // Pedro, 30 Sep: paper copying stopped, the watcher only feeds Dexter
        if (st.open.length >= C.MAX_OPEN || st.cash < C.SIZE_SOL || st.open.some((q) => q.pool === pl.poolAddress)) {
          log({ ev: "skip", reason: st.open.length >= C.MAX_OPEN ? "max_open" : st.cash < C.SIZE_SOL ? "no_cash" : "already_in_pool", wallet: w, pool: pl.poolAddress, name: pl.tokenX });
          continue;
        }
        const d = await detail(pl.poolAddress, w, "open", id);
        if (!d) continue;
        const age = t0 - d.createdAt;
        const dep = num(d.allTimeDeposits?.total?.sol);
        if (age > C.FRESH_S || dep < C.MIN_THEIR_SOL) {
          log({ ev: "skip", reason: age > C.FRESH_S ? "stale" : "tiny", wallet: w, pool: pl.poolAddress, name: pl.tokenX, age_s: age, their_sol: +dep.toFixed(3) });
          continue;
        }
        const lo = num(d.minPrice);
        const bins = Math.max(1, d.upperBinId - d.lowerBinId + 1);
        const entry = pl.poolPrice;
        const q: Pos = {
          id: `copy:${id.slice(0, 6)}:${t0}`, wallet: w, pool: pl.poolAddress, name: pl.tokenX, theirPos: id, theirCreated: d.createdAt, theirEntryPrice: 0, // not in the API (poolActivePrice is the pool's price NOW); see their_token_share in the log
          opened: t0, entry, size: C.SIZE_SOL, lo, hi: num(d.maxPrice), bins, binStep: pl.binStep, fees: 0, feeRatio0: feeRatio(d), lastFeeCheck: t0, value: C.SIZE_SOL, lastPrice: entry, peak: C.SIZE_SOL,
        };
        // Token bins bought at entry pay a swap.
        const tokenShare = (() => { let n = 0; for (let k = 0; k < bins; k++) if (lo * (1 + pl.binStep / 1e4) ** k > entry) n++; return n / bins; })();
        q.fees -= C.SIZE_SOL * tokenShare * C.SWAP_COST;
        st.cash -= C.SIZE_SOL;
        st.open.push(q);
        // Entry slippage vs theirs: same range, so if the price moved between their open and ours, our token share
        // differs from theirs (their deposit split is on-chain; their entry price itself isn't in the API).
        const theirTokenShare = dep > 0 ? num(d.allTimeDeposits?.tokenX?.amountSol) / dep : null;
        log({ ev: "open", id: q.id, wallet: w, pool: q.pool, name: q.name, lag_s: t0 - d.createdAt, their_sol: +dep.toFixed(3), bins, token_share: +tokenShare.toFixed(2),
          their_token_share: theirTokenShare === null ? null : +theirTokenShare.toFixed(2), range_vs_entry: [+(lo / entry).toFixed(3), +(q.hi / entry).toFixed(3)] });
      }
    }
    stillOpen.set(w, ids);
  }
  // Mark, accrue their fee rate, exit.
  for (const q of [...st.open]) {
    const p = poolPrice.get(q.pool) ?? q.lastPrice;
    q.lastPrice = p;
    q.value = valueAt(q, p);
    const theirIds = stillOpen.get(q.wallet);
    const theyClosed = theirIds !== undefined && !theirIds.has(q.theirPos);
    if (!theyClosed && t0 - q.lastFeeCheck >= C.FEE_EVERY_S) {
      const d = await detail(q.pool, q.wallet, "open", q.theirPos);
      const r = d ? feeRatio(d) : null;
      if (r !== null) {
        if (q.feeRatio0 === null) q.feeRatio0 = r;
        q.fees += Math.max(0, r - q.feeRatio0) * q.size; // their fees per SOL since our entry, on our size
        q.feeRatio0 = r;
      }
      q.lastFeeCheck = t0;
    }
    q.peak = Math.max(q.peak, q.value + q.fees);
    const held = (t0 - q.opened) / 3600;
    const reason = theyClosed ? "they_closed" : held >= C.MAX_HOLD_H ? "max_hold" : q.value + q.fees < q.size * (1 - C.STOP) ? "stop" : null;
    if (!reason) continue;
    const exitCost = tokenValue(q, p) * C.SWAP_COST;
    q.pnl = +(q.value + q.fees - exitCost - q.size).toFixed(5);
    q.closed = t0;
    q.exitReason = reason;
    if (theyClosed) {
      const d = await detail(q.pool, q.wallet, "closed", q.theirPos);
      q.theirPnlPct = d ? num(d.pnlSolPctChange) / 100 : null;
    }
    st.cash += q.size + q.pnl;
    st.open = st.open.filter((x) => x !== q);
    st.closed.push(q);
    log({ ev: "close", id: q.id, wallet: q.wallet, name: q.name, reason, held_min: Math.round(held * 60), pnl: q.pnl, ret: +(q.pnl / q.size).toFixed(4), their_ret: q.theirPnlPct ?? null, fees: +q.fees.toFixed(5), price_vs_entry: +(p / q.entry).toFixed(4) });
  }
  // Forget seen ids after a day (keeps the state small; a re-seen old id is "stale" anyway).
  for (const [id, ts] of Object.entries(st.seen)) if (t0 - ts > 86400) delete st.seen[id];
  save(st);
}

/**
 * THE COPY LIST (Pedro, 29 Sep: copy profitable wallets, but not the ones whose edge can't be copied: exits within
 * seconds, sheer size, pool creators and insiders). Ranked from the harvest (positions.jsonl), fast memecoin LPs:
 *   positions  SOL pairs, not majors/LSTs, ≥ 0.2 SOL, held ≤ 3h, opened in the last WINDOW days
 *   qualify    ≥ 20 of them, ≥ 5 in the last 7 days, median hold ≥ 6 min, ≤ 30% of holds under 2 min (sub-2-min
 *              exits are a speed edge a copy 20 s behind can't carry)
 *   rank       mean return per position (clipped at +500%); top TOP
 *   removed    blacklisted wallets, and wallets our own copies dropped (copy_dropped.json)
 * Creators, insiders and pool-sized wallets are screened per copy at open time (lp/live/runner.ts copy mode).
 */
export const RANK = { WINDOW_D: 21, TOP: 20, MIN_N: 20, MIN_RECENT: 5, MIN_MEDIAN_H: 0.1, MAX_FAST_SHARE: 0.3, FAST_H: 2 / 60 };
const MAJORS = new Set(["JitoSOL", "USDC", "USDT", "JUP", "cbBTC", "mSOL", "bSOL", "jupSOL", "WBTC", "ETH", "INF", "SOL"]);
export async function rankWallets(file = path.join(DIR, "positions.jsonl")) {
  type Row = { owner: string; symbol: string; opened: number; closed: number | null; hold_h: number; dep_sol: number; pnl_sol: number | null };
  const rows: Row[] = [];
  let end = 0;
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    const r = JSON.parse(line) as Row;
    if (!r.closed || r.pnl_sol === null || r.dep_sol < 0.2 || r.hold_h > 3 || MAJORS.has(r.symbol)) continue;
    rows.push({ owner: r.owner, symbol: r.symbol, opened: r.opened, closed: r.closed, hold_h: r.hold_h, dep_sol: r.dep_sol, pnl_sol: r.pnl_sol });
    end = Math.max(end, r.closed);
  }
  const by = new Map<string, Row[]>();
  for (const r of rows) if (r.opened >= end - RANK.WINDOW_D * 86400) (by.get(r.owner) ?? by.set(r.owner, []).get(r.owner)!).push(r);
  const dropped = new Set(Object.keys(existsSync(DROPPED) ? JSON.parse(readFileSync(DROPPED, "utf8")) : {}));
  const out: { owner: string; n: number; roi: number; median: number; win: number; hold_h: number; fast_share: number; recent: number }[] = [];
  const rets = new Map<string, number[]>();
  for (const [owner, rs] of by) {
    if (rs.length < RANK.MIN_N || dropped.has(owner) || blGet(owner)?.level === "ban") continue;
    const holds = rs.map((r) => r.hold_h).sort((a, b) => a - b);
    const med = holds[Math.floor(holds.length / 2)];
    const fast = holds.filter((h) => h < RANK.FAST_H).length / holds.length;
    const recent = rs.filter((r) => r.opened >= end - 7 * 86400).length;
    if (recent < RANK.MIN_RECENT || med < RANK.MIN_MEDIAN_H || fast > RANK.MAX_FAST_SHARE) continue;
    const r = rs.map((x) => Math.min(5, Math.max(-1, x.pnl_sol! / x.dep_sol))).sort((a, b) => a - b);
    const roi = r.reduce((a, b) => a + b, 0) / r.length;
    rets.set(owner, r);
    out.push({ owner, n: rs.length, roi: +roi.toFixed(4), median: +r[Math.floor(r.length / 2)].toFixed(4), win: +(r.filter((x) => x > 0).length / r.length).toFixed(3), hold_h: +med.toFixed(3), fast_share: +fast.toFixed(2), recent });
  }
  out.sort((a, b) => b.roi - a.roi);
  const top = out.slice(0, RANK.TOP);
  // BASE RATES of the list (Jev's reference: its first answers sat at ~0.3 for everything without one).
  const all = top.flatMap((w) => rets.get(w.owner)!).sort((a, b) => a - b);
  const base = all.length
    ? { positions: all.length, win: +(all.filter((x) => x > 0).length / all.length).toFixed(3), median: +all[Math.floor(all.length / 2)].toFixed(4), mean: +(all.reduce((a, b) => a + b, 0) / all.length).toFixed(4), share_ge_20pct: +(all.filter((x) => x >= 0.2).length / all.length).toFixed(3), share_le_minus15pct: +(all.filter((x) => x <= -0.15).length / all.length).toFixed(3) }
    : null;
  const list = { ranked: new Date().toISOString().slice(0, 10), harvest_until: new Date(end * 1000).toISOString().slice(0, 16), window_days: RANK.WINDOW_D, base, wallets: top };
  writeFileSync(LIVE_WALLETS, JSON.stringify(list, null, 1));
  return list;
}

/** A wallet's row from the copy list (its record in the harvest), for Jev's copy decision. */
export function walletStats(w: string): Record<string, number> | null {
  const f = existsSync(LIVE_WALLETS) ? LIVE_WALLETS : WALLETS;
  const row = (JSON.parse(readFileSync(f, "utf8")) as { wallets: ({ owner: string } & Record<string, number>)[] }).wallets.find((x) => x.owner === w);
  if (!row) return null;
  const { owner: _o, ...rest } = row;
  return rest;
}

/** Base rates of the current list (win share, median/mean return per fast position, tails). */
export function listBase(): Record<string, number> | null {
  const f = existsSync(LIVE_WALLETS) ? LIVE_WALLETS : WALLETS;
  return (JSON.parse(readFileSync(f, "utf8")) as { base?: Record<string, number> }).base ?? null;
}

/** Wallets to follow now: the volume's daily list (else the committed one), minus dropped and banned wallets. */
export function copyWallets(): string[] {
  const f = existsSync(LIVE_WALLETS) ? LIVE_WALLETS : WALLETS;
  const dropped = existsSync(DROPPED) ? (JSON.parse(readFileSync(DROPPED, "utf8")) as Record<string, unknown>) : {};
  return (JSON.parse(readFileSync(f, "utf8")) as { wallets: { owner: string }[] }).wallets.map((w) => w.owner).filter((w) => !dropped[w] && blGet(w)?.level !== "ban");
}

/**
 * TRANSFER CHECK: after MIN_COPIES closed copies of a wallet, drop it when our copies lose on average while it
 * doesn't carry the edge (ours at least GAP below theirs on the same positions). Returns the wallets newly dropped.
 */
export const TRANSFER = { MIN_COPIES: 5, GAP: 0.03 };
export function transferCheck(closed: { wallet?: string; pnl?: number; size: number; theirPnlPct?: number | null }[]) {
  const dropped = existsSync(DROPPED) ? (JSON.parse(readFileSync(DROPPED, "utf8")) as Record<string, { t: number; copies: number; ours: number; theirs: number | null }>) : {};
  const by = new Map<string, typeof closed>();
  for (const c of closed) if (c.wallet && c.pnl !== undefined) (by.get(c.wallet) ?? by.set(c.wallet, []).get(c.wallet)!).push(c);
  const fresh: string[] = [];
  for (const [w, cs] of by) {
    if (dropped[w] || cs.length < TRANSFER.MIN_COPIES) continue;
    const ours = cs.reduce((a, c) => a + c.pnl! / c.size, 0) / cs.length;
    const th = cs.map((c) => c.theirPnlPct).filter((x): x is number => typeof x === "number");
    const theirs = th.length ? th.reduce((a, b) => a + b, 0) / th.length : null;
    if (ours < 0 && (theirs === null || theirs - ours >= TRANSFER.GAP)) {
      dropped[w] = { t: now(), copies: cs.length, ours: +ours.toFixed(4), theirs: theirs === null ? null : +theirs.toFixed(4) };
      fresh.push(w);
    }
  }
  if (fresh.length) writeFileSync(DROPPED, JSON.stringify(dropped, null, 1));
  return fresh;
}

/** The shadow ledger (live_state.json): did Jev's P, and the dump veto, separate good copies from bad? */
function shadowReport() {
  const f = path.join(DIR, "live_state.json");
  const zs = ((existsSync(f) ? JSON.parse(readFileSync(f, "utf8")).shadow : null) ?? []) as { decision: string; p: number | null; cq?: number | null; theirRet?: number | null; closedAt?: number; expired?: boolean }[];
  const done = zs.filter((z) => typeof z.theirRet === "number");
  console.log(`shadow ledger: ${zs.length} decisions · ${done.length} resolved · ${zs.filter((z) => z.closedAt === undefined && !z.expired).length} pending · ${zs.filter((z) => z.expired).length} expired`);
  const line = (label: string, xs: typeof done) => {
    if (!xs.length) return console.log(`  ${label.padEnd(22)} n 0`);
    const r = xs.map((z) => z.theirRet!);
    console.log(`  ${label.padEnd(22)} n ${String(xs.length).padStart(3)} · their mean ${(100 * r.reduce((a, b) => a + b, 0) / r.length).toFixed(2)}% · median ${(100 * [...r].sort((a, b) => a - b)[Math.floor(r.length / 2)]).toFixed(2)}% · win ${((100 * r.filter((x) => x > 0).length) / r.length).toFixed(0)}%`);
  };
  for (const dcs of ["copied", "jev_yes_not_opened", "jev_no", "dump_veto"]) line(dcs, done.filter((z) => z.decision === dcs));
  console.log("  by Jev P:");
  for (const [lo, hi] of [[0, 0.3], [0.3, 0.4], [0.4, 0.5], [0.5, 0.6], [0.6, 1.01]]) line(`P ${lo}-${Math.min(hi, 1)}`, done.filter((z) => z.p !== null && z.p >= lo && z.p < hi));
  console.log("  by copy-quality score:");
  for (const [lo, hi] of [[0, 0.41], [0.41, 0.49], [0.49, 0.56], [0.56, 0.74], [0.74, 1.01]]) line(`CQ ${lo}-${Math.min(hi, 1)}`, done.filter((z) => typeof z.cq === "number" && z.cq >= lo && z.cq < hi));
}

function report() {
  const st = load();
  const eq = st.cash + st.open.reduce((a, q) => a + q.value + q.fees, 0);
  const cl = st.closed;
  const r = cl.map((q) => q.pnl! / q.size);
  const their = cl.map((q) => q.theirPnlPct).filter((x): x is number => typeof x === "number");
  console.log(`copy paper · started ${new Date(st.started * 1000).toISOString().slice(0, 16)} · equity ${eq.toFixed(3)} SOL (start ${C.START_SOL}) · cash ${st.cash.toFixed(3)} · open ${st.open.length} · closed ${cl.length}`);
  if (cl.length) console.log(`  closed: net ${cl.reduce((a, q) => a + q.pnl!, 0).toFixed(3)} SOL · mean ${(100 * r.reduce((a, b) => a + b, 0) / r.length).toFixed(2)}%/copy · wins ${r.filter((x) => x > 0).length}/${r.length}${their.length ? ` · theirs on the same positions ${(100 * their.reduce((a, b) => a + b, 0) / their.length).toFixed(2)}%` : ""}`);
  for (const q of st.open) console.log(`  OPEN ${q.name.padEnd(12)} ${q.wallet.slice(0, 6)} ${Math.round((now() - q.opened) / 60)}m · ${(100 * ((q.value + q.fees) / q.size - 1)).toFixed(1)}% · price ${(q.lastPrice / q.entry).toFixed(3)}x`);
  for (const q of cl.slice(-10)) console.log(`  ${new Date(q.closed! * 1000).toISOString().slice(11, 16)} ${q.name.padEnd(12)} ${q.exitReason?.padEnd(11)} ours ${(100 * q.pnl! / q.size).toFixed(1)}% · theirs ${q.theirPnlPct == null ? "?" : (100 * q.theirPnlPct).toFixed(1) + "%"} · ${Math.round((q.closed! - q.opened) / 60)}m`);
}

async function main() {
  mkdirSync(DIR, { recursive: true });
  if (process.argv.includes("report")) return report();
  if (process.argv.includes("shadow")) return shadowReport();
  if (process.argv.includes("rank")) return console.log(JSON.stringify(await rankWallets(process.env.POSITIONS ?? path.join(DIR, "positions.jsonl")), null, 1));
  const wallets = copyWallets();
  const st = load();
  st.started ??= now();
  if (!existsSync(STATE)) st.started = now();
  save(st);
  console.log(`copy paper running: ${wallets.length} wallets, poll ${C.POLL_S}s, ${C.SIZE_SOL} SOL per copy, bankroll ${st.cash.toFixed(3)} SOL cash`);
  for (;;) {
    const t = Date.now();
    // The list, plus every wallet we hold a copy of: a wallet dropped by the daily re-rank must still be followed out
    // (29 Sep: cNFTs/COCKROACH closed on-chain while the paper copier, no longer polling their wallets, held them).
    const follow = [...new Set([...copyWallets(), ...st.open.map((q) => q.wallet)])];
    await tick(st, follow).catch((e) => log({ ev: "error", msg: (e as Error).message }));
    const wait = C.POLL_S * 1000 - (Date.now() - t);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
}

if (path.basename(process.argv[1] ?? "") === "copy.ts") main();
