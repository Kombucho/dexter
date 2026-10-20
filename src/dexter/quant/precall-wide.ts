/**
 * Side wallets and crews tied to callers, over every call Karma has graded (Pedro, 20 Oct: "if we find side wallets and
 * crews of repeating side wallets, that's a pretty strong signal… they're going to reuse old wallets". Run it on
 * everything free, "it can take all day or multiple days").
 *
 * The first study (precall.ts) read 547 calls of the top 50 callers and picked wallets from GMGN's top 100 by profit:
 * a sniper census. Here every wallet on the pump.fun tape is a candidate, over all ~12,000 scored calls of ~600
 * callers, and the test is built so a sniper, a launch team or one lucky coin can't pass:
 *   tape       pump.fun swap feed (free, pump + PumpSwap), 30 min before the caller's first buy and 15 min after:
 *              the same windows as Karma's side-wallet hunt, read through Karma's own cache (shared both ways)
 *   hit        wallet w bought in the 30 min before caller C's buy, counted once per coin
 *   luck rate  w's pre-buy rate before OTHER callers' calls on OTHER coins: a sniper in front of everyone gets a high
 *              rate and no tie, and a coin's own launch team can't borrow the caller's coins to look tied
 *   tie        k of C's n calls past chance (binomial tail), Bonferroni over every (caller, wallet) pair tested,
 *              k >= 3 distinct coins; a shuffle of callers across calls says how many ties the bar lets through by luck
 *   crew       tied wallets of one caller in together on 3+ of the same coins; a bridge = a wallet tied to 2+ callers
 *   colours    Karma's graded wallets keep the board's karma bands (green S/A, lime B, amber C, orange D, red)
 *   after      what the wallet did with the call: sold into the 15 min after (dump), sold before it, or held (ride)
 * Labels from Karma's own lists ride along: proof crews, co-crews, pump crews, side-wallet candidates, sybil farms.
 *
 *   npm run quant -- precall wide [maxCalls]   → data/quant/precall-wide/reads.jsonl (append-only, resumes)
 *   npm run quant -- precall wide report       → data/quant/precall-wide/report.json + the printout
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import path from "node:path";
import { FileCache } from "../../karma/cache";
import { tradesBetween, type CoinTrade } from "../../karma/side-wallets";
import { topCallers } from "./read";

type H = Record<string, any>;
const PRE = 30 * 60, POST = 15 * 60;
const KARMA_DIR = process.env.KARMA_DIR ?? path.join(process.env.HOME ?? "", "Desktop", "03_Code", "Karma");
const DIR = () => path.join(process.cwd(), "data", "quant", "precall-wide");
const READS = () => path.join(DIR(), "reads.jsonl");
const MIN_K = 3;

type Call = { caller: string; handle: string; mint: string; symbol: string; at: number; label: string };
/** One pre-buyer: [wallet, sol bought before, seconds before the call of its first buy, sol sold before the call,
 *  sol sold in the 15 min after, seconds after the call of its first sell (-1 none), bought again after (0/1)] */
type Pre = [string, number, number, number, number, number, number];
type Read = Call & { ok: boolean; /** the caller's own first buy on the tape (Karma's entry_time can sit off it) */ caller_first?: number | null; from_at?: number; trades?: number; buyers15?: number; follower_sol?: number; pre: Pre[] };

const karmaHunting = () => { try { execSync(`pgrep -f "scripts/side-wallets.ts"`, { stdio: "ignore" }); return true; } catch { return false; } };
/** Read the Desktop Karma cache, then the daily hunt's runner cache (~/karma-memory); write to the first. */
const layered = (a: FileCache, b: FileCache) => ({
  async get<T>(k: string) { return (await a.get<T>(k)) ?? (await b.get<T>(k)); },
  async set<T>(k: string, v: T, ttl?: number) { await a.set(k, v, ttl); },
}) as unknown as FileCache;
const keyOf = (c: Call) => `${c.caller}:${c.mint}:${c.at}`;

function allCalls(): Call[] {
  const order = new Map(topCallers(10_000).map((c, i) => [c.wallet, i]));
  const by: { rank: number; karmaLow: number; calls: Call[] }[] = [];
  for (const f of readdirSync(path.join(KARMA_DIR, "validation"))) {
    if (!f.endsWith(".json")) continue;
    let j: H; try { j = JSON.parse(readFileSync(path.join(KARMA_DIR, "validation", f), "utf8")); } catch { continue; }
    // pump.fun's tape only covers pump coins (7,120 of 12,096 calls); other Solana and EVM coins have no free history feed
    const calls = (j.tokens ?? []).filter((t: H) => t.status === "scored" && t.entry_time && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t.mint ?? "") && t.mint.endsWith("pump"))
      .map((t: H): Call => ({ caller: j.wallet, handle: j.handle ?? j.wallet.slice(0, 6), mint: t.mint, symbol: t.symbol ?? "?", at: t.entry_time, label: t.label ?? "?" }))
      .sort((a: Call, b: Call) => b.at - a.at);
    if (calls.length) by.push({ rank: order.get(j.wallet) ?? 1e9, karmaLow: j.trust?.karma_low ?? -1, calls });
  }
  // the good callers first (every call of each: a side wallet needs many calls of ONE caller), then the rest by karma
  return by.sort((a, b) => a.rank - b.rank || b.karmaLow - a.karmaLow).flatMap((x) => x.calls);
}

async function readOne(c: Call, anchor: { slot: number; at: number }, cache: FileCache): Promise<Read> {
  const before = await tradesBetween(c.mint, c.at - PRE, c.at, anchor, cache).catch(() => null);
  if (!before) return { ...c, ok: false, pre: [] };
  const after = before.some((t) => t.buy) ? await tradesBetween(c.mint, c.at + 1, c.at + POST, anchor, cache).catch(() => null) : [];
  const by = new Map<string, { in: number; first: number; soldBefore: number; out: number; sell: number; added: number }>();
  for (const t of before) {
    if (t.wallet === c.caller) continue;
    const w = by.get(t.wallet) ?? { in: 0, first: t.at, soldBefore: 0, out: 0, sell: -1, added: 0 };
    if (t.buy) { w.in += t.sol; w.first = Math.min(w.first, t.at); } else w.soldBefore += t.sol;
    by.set(t.wallet, w);
  }
  for (const [k, w] of by) if (w.in <= 0) by.delete(k);
  let followerSol = 0;
  for (const t of (after ?? []) as CoinTrade[]) {
    const w = by.get(t.wallet);
    if (!w) { if (t.buy && t.wallet !== c.caller) followerSol += t.sol; continue; }
    if (t.buy) w.added = 1; else { w.out += t.sol; if (w.sell < 0 || t.at - c.at < w.sell) w.sell = t.at - c.at; }
  }
  const r2 = (x: number) => +x.toFixed(3);
  const own = [...before, ...((after ?? []) as CoinTrade[])].filter((t) => t.wallet === c.caller && t.buy).map((t) => t.at);
  return {
    ...c, ok: true, caller_first: own.length ? Math.min(...own) : null, from_at: before.length ? Math.min(...before.map((t) => t.at)) : undefined, trades: before.length,
    buyers15: [...by.values()].filter((w) => w.first >= c.at - 15 * 60).length, follower_sol: r2(followerSol),
    pre: [...by].map(([wallet, w]) => [wallet, r2(w.in), c.at - w.first, r2(w.soldBefore), r2(w.out), w.sell, w.added]),
  };
}

export async function precallWide(max = Infinity) {
  mkdirSync(DIR(), { recursive: true });
  const done = new Set<string>();
  if (existsSync(READS())) for (const line of readFileSync(READS(), "utf8").split("\n")) if (line) try { const r = JSON.parse(line) as Read; if (r.ok) done.add(keyOf(r)); } catch {}
  const todo = allCalls().filter((c) => !done.has(keyOf(c))).slice(0, max);
  // Karma's cache holds the same windows from its side-wallet hunt (and gets these back)
  const cache = layered(new FileCache(path.join(KARMA_DIR, ".cache")), new FileCache(path.join(process.env.HOME ?? "", "karma-memory", ".cache")));
  const r = await fetch("https://api.mainnet-beta.solana.com", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [{ commitment: "confirmed" }] }) });
  const anchor = { slot: ((await r.json()) as { result: number }).result, at: Math.floor(Date.now() / 1000) };
  // the calls Karma's hunt already has on tape go first: a first report in minutes, then the slow reads
  const cached: Call[] = [], rest: Call[] = [];
  for (const c of todo) ((await cache.get(`swaptr:${c.mint}:${c.at - PRE}:${c.at}`)) ? cached : rest).push(c);
  todo.splice(0, todo.length, ...cached, ...rest);
  console.log(`precall wide: ${cached.length} of them already on tape in Karma's cache`);
  console.log(`precall wide: ${done.size} calls on file, ${todo.length} to read · tape ${PRE / 60} min before, ${POST / 60} after · ${READS()}`);
  const t0 = Date.now();
  let failed = 0;
  for (const [i, c] of todo.entries()) {
    // Karma's daily side-wallet hunt (weekdays 10:00) reads the same pump.fun feed from this IP: step aside while it runs
    // 20 Oct: running beside it, even at a third of the pace, got this IP 429'd for both (176 calls in 4h, 24 failed).
    // So step aside: exit 3, and the runner script waits for the hunt to end and resumes from the file
    if (i >= cached.length && i % 10 === 0 && karmaHunting()) { console.log(`  ${new Date().toTimeString().slice(0, 5)} Karma's side-wallet hunt is reading pump.fun: stepping aside`); process.exit(3); }
    const s = Date.now();
    const rd = await readOne(c, anchor, cache);
    appendFileSync(READS(), JSON.stringify(rd) + "\n");
    if (!rd.ok) failed++;
    const per = (Date.now() - t0) / (i + 1);
    if (i % 25 === 0 || !rd.ok) console.log(`  ${String(i + 1).padStart(5)}/${todo.length} ${c.label.padEnd(7)} ${c.handle.slice(0, 16).padEnd(16)} ${c.symbol.slice(0, 10).padEnd(10)} ${rd.ok ? `trades ${rd.trades} · pre-buyers ${rd.pre.length}` : "NO TAPE"} · ${((Date.now() - s) / 1000).toFixed(0)}s · failed ${failed} · eta ${((per * (todo.length - i - 1)) / 3600_000).toFixed(1)}h`);
    if ((i + 1) % 500 === 0 || i + 1 === cached.length) precallWideReport(true);
  }
  precallWideReport();
}

// ------------------------------------------------------------------ analysis

function binomTail(k: number, n: number, p: number) {
  let s = 0, c = 1;
  for (let i = 0; i <= n; i++) { if (i >= k) s += c * p ** i * (1 - p) ** (n - i); c = (c * (n - i)) / (i + 1); }
  return Math.min(1, s);
}
const median = (a: number[]) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const colour = (k: number | null) => (k == null ? "grey" : k >= 56 ? "green" : k >= 46 ? "lime" : k >= 36 ? "amber" : k >= 24 ? "orange" : "red");

function loadReads(): Read[] {
  const seen = new Map<string, Read>();
  if (existsSync(READS())) for (const line of readFileSync(READS(), "utf8").split("\n")) if (line) try { const r = JSON.parse(line) as Read; if (r.ok || !seen.has(keyOf(r))) seen.set(keyOf(r), r); } catch {}
  return [...seen.values()].filter((r) => r.ok);
}

/** Karma's own lists, as labels: which of its crews / side wallets / farms a wallet is already in. */
function karmaLabels() {
  const L = new Map<string, Set<string>>();
  const add = (w: string, l: string) => L.set(w, (L.get(w) ?? new Set()).add(l));
  const seed = (f: string) => { try { return JSON.parse(readFileSync(path.join(KARMA_DIR, "seed", f), "utf8")) as H; } catch { return null; } };
  seed("proof.json")?.crews?.forEach((c: H, i: number) => c.wallets?.forEach((w: string) => add(w, `proof-crew#${i + 1}`)));
  seed("co_crews.json")?.crews?.forEach((c: H) => c.wallets?.forEach((w: string) => add(w, `co-crew#${c.id}:${c.tier}`)));
  seed("pump_crews.json")?.wallets?.forEach((x: H) => add(x.wallet, "pump-crew"));
  seed("side_wallets.json")?.callers?.forEach((c: H) => c.candidates?.forEach((x: H) => add(x.wallet, `karma-side-wallet:${c.handle}${x.proof?.kind ? `:${x.proof.kind}` : ""}`)));
  seed("sybil_clusters.json")?.clusters?.forEach((c: H) => c.members?.forEach((w: string) => add(w, `sybil:${c.kind}`)));
  const graded = new Map<string, { handle: string | null; karma: number | null }>();
  for (const f of readdirSync(path.join(KARMA_DIR, "validation"))) if (f.endsWith(".json")) try { const j = JSON.parse(readFileSync(path.join(KARMA_DIR, "validation", f), "utf8")) as H; graded.set(j.wallet, { handle: j.handle ?? null, karma: j.trust?.karma ?? null }); } catch {}
  return { L, graded };
}

/** Every (caller, wallet) pair with k >= MIN_K coins, its luck p, and whether it clears the bar. `callerOf` lets the
 *  shuffle test reassign calls to callers without touching the tapes. */
function ties(R: Read[], callerOf: (i: number) => string) {
  const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
  const callsOf = new Map<string, number[]>(), onMint = new Map<string, number>(), onMintBy = new Map<string, number>();
  R.forEach((r, i) => { push(callsOf, callerOf(i), i); onMint.set(r.mint, (onMint.get(r.mint) ?? 0) + 1); onMintBy.set(`${callerOf(i)}|${r.mint}`, (onMintBy.get(`${callerOf(i)}|${r.mint}`) ?? 0) + 1); });
  const nMints = new Map([...callsOf].map(([c, is]) => [c, new Set(is.map((i) => R[i].mint)).size]));
  // wallet -> indexes of the calls it pre-bought
  const W = new Map<string, number[]>();
  R.forEach((r, i) => { for (const p of r.pre) push(W, p[0], i); });
  const N = R.length, out: { caller: string; wallet: string; k: number; n: number; idx: number[]; elsewhere: number; base: number; p: number }[] = [];
  for (const [wallet, idx] of W) {
    if (idx.length < MIN_K) continue;
    const per = new Map<string, number[]>();
    for (const i of idx) push(per, callerOf(i), i);
    for (const [caller, mine] of per) {
      const mints = new Set(mine.map((i) => R[i].mint));
      if (mints.size < MIN_K) continue;
      // luck: before other callers' calls on other coins (calls on this caller's coins can't count for or against)
      const elsewhere = idx.filter((i) => callerOf(i) !== caller && !mints.has(R[i].mint)).length;
      let onTheseByOthers = 0; for (const m of mints) onTheseByOthers += onMint.get(m)! - (onMintBy.get(`${caller}|${m}`) ?? 0);
      const base = N - callsOf.get(caller)!.length - onTheseByOthers;
      const n = nMints.get(caller)!, p = binomTail(mints.size, n, (elsewhere + 1) / (base + 1));
      out.push({ caller, wallet, k: mints.size, n, idx: mine, elsewhere, base, p });
    }
  }
  return out;
}

export function precallWideReport(quiet = false) {
  const R = loadReads();
  if (!R.length) return console.log("precall wide: nothing read yet");
  const { L, graded } = karmaLabels();
  const T = ties(R, (i) => R[i].caller);
  const bar = 0.01 / Math.max(T.length, 1);
  const passed = T.filter((t) => t.p <= bar);
  // shuffle null: same calls and tapes, callers dealt at random (keeps each caller's call count) → ties by luck alone
  const shuffles: number[] = [];
  for (let s = 0; s < 3; s++) {
    const owners = R.map((r) => r.caller);
    for (let i = owners.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [owners[i], owners[j]] = [owners[j], owners[i]]; }
    const S = ties(R, (i) => owners[i]);
    shuffles.push(S.filter((t) => t.p <= 0.01 / Math.max(S.length, 1)).length);
  }
  const handle = new Map(R.map((r) => [r.caller, r.handle]));
  const bad = (l: string) => ["LOSS", "RUG", "DUMP"].includes(l);
  const tied = passed.map((t) => {
    const ps = t.idx.map((i) => ({ r: R[i], p: R[i].pre.find((x) => x[0] === t.wallet)! }));
    const dump = ps.filter(({ p }) => p[5] >= 0 && p[4] >= p[1] * 0.8).length, soldBefore = ps.filter(({ p }) => p[3] >= p[1] * 0.8).length;
    const ride = ps.filter(({ p }) => !(p[5] >= 0 && p[4] >= p[1] * 0.8) && !(p[3] >= p[1] * 0.8)).length;
    const g = graded.get(t.wallet);
    return {
      caller: t.caller, handle: handle.get(t.caller), wallet: t.wallet, karma_handle: g?.handle ?? null, karma: g?.karma ?? null, colour: g ? colour(g.karma ?? null) : null,
      coins: t.k, of: t.n, win: ps.filter(({ r }) => r.label === "WIN").length, bad: ps.filter(({ r }) => bad(r.label)).length, elsewhere: t.elsewhere, base: t.base, p: +t.p.toPrecision(2),
      lead_min: +((median(ps.map(({ p }) => p[2])) ?? 0) / 60).toFixed(1),
      // seconds the wallet's first buy came before the caller's own first buy on the tape (negative = after him)
      lag_vs_caller_s: median(ps.filter(({ r }) => r.caller_first != null).map(({ r, p }) => r.caller_first! - (r.at - p[2]))),
      // timing against his own buy splits three kinds the tie alone can't: AHEAD (2s+ before him: knew first),
      // WITH (the same second: his own side wallet, or a copier landing in his block; proof decides), COPIER (after him)
      timing: ((l) => (l == null ? "?" : l >= 2 ? "AHEAD" : l > -1 ? "WITH" : "COPIER"))(median(ps.filter(({ r }) => r.caller_first != null).map(({ r, p }) => r.caller_first! - (r.at - p[2])))), sol_in: +ps.reduce((a, { p }) => a + p[1], 0).toFixed(2), sol_out_after: +ps.reduce((a, { p }) => a + p[4], 0).toFixed(2),
      style: dump > ps.length / 2 ? "DUMPER" : soldBefore > ps.length / 2 ? "EXITS-BEFORE" : ride > ps.length / 2 ? "RIDER" : "MIXED", dump, sold_before: soldBefore, ride,
      span_days: +((Math.max(...ps.map(({ r }) => r.at)) - Math.min(...ps.map(({ r }) => r.at))) / 86400).toFixed(1),
      karma_labels: [...(L.get(t.wallet) ?? [])], calls: ps.map(({ r }) => `${r.symbol}:${r.mint}:${r.label}`),
    };
  }).sort((a, b) => a.p - b.p);

  // crews: tied wallets of one caller in together on 3+ of the same coins
  const crews: { caller: string; handle: string | undefined; wallets: string[]; shared: number }[] = [];
  for (const caller of new Set(tied.map((t) => t.caller))) {
    const mine = tied.filter((t) => t.caller === caller), parent = new Map(mine.map((t) => [t.wallet, t.wallet]));
    const find = (x: string): string => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x)!)), parent.get(x)!));
    const coins = new Map(mine.map((t) => [t.wallet, new Set(t.calls.map((c) => c.split(":")[1]))]));
    for (let i = 0; i < mine.length; i++) for (let j = i + 1; j < mine.length; j++) {
      const a = coins.get(mine[i].wallet)!, b = coins.get(mine[j].wallet)!;
      if ([...a].filter((m) => b.has(m)).length >= 3) parent.set(find(mine[i].wallet), find(mine[j].wallet));
    }
    const g = new Map<string, string[]>(); for (const t of mine) g.set(find(t.wallet), [...(g.get(find(t.wallet)) ?? []), t.wallet]);
    for (const ws of g.values()) if (ws.length >= 2) {
      const sets = ws.map((w) => coins.get(w)!), shared = [...sets[0]].filter((m) => sets.filter((s) => s.has(m)).length >= 2).length;
      crews.push({ caller, handle: handle.get(caller), wallets: ws, shared });
    }
  }
  const bridges = [...new Set(tied.map((t) => t.wallet))].map((w) => ({ wallet: w, callers: tied.filter((t) => t.wallet === w).map((t) => t.handle) })).filter((b) => b.callers.length >= 2);

  // conditions: WIN calls against LOSS/RUG/DUMP on the tape's shape
  const auc = (a: number[], b: number[]) => { let s = 0, n = 0; for (const x of a) for (const y of b) { s += x > y ? 1 : x === y ? 0.5 : 0; n++; } return n ? +(s / n).toFixed(2) : null; };
  const W = R.filter((r) => r.label === "WIN"), B = R.filter((r) => bad(r.label));
  const tiedSet = new Set(tied.map((t) => `${t.caller}:${t.wallet}`));
  const feat: Record<string, (r: Read) => number> = {
    trades_30m: (r) => r.trades ?? 0, buyers_15m: (r) => r.buyers15 ?? 0, follower_sol: (r) => r.follower_sol ?? 0,
    graded_green_lime_prebuyers: (r) => r.pre.filter((p) => { const g = graded.get(p[0]); return g && (g.karma ?? 0) >= 46; }).length,
    tied_wallets_in: (r) => r.pre.filter((p) => tiedSet.has(`${r.caller}:${p[0]}`)).length,
  };
  const conditions = Object.entries(feat).map(([k, f]) => ({ feature: k, win: median(W.map(f)), bad: median(B.map(f)), auc: auc(W.map(f), B.map(f)) }));
  const callers = new Set(R.map((r) => r.caller)).size;
  const rep = { generated_at: new Date().toISOString(), calls: R.length, callers, win: W.length, bad: B.length, pairs_tested: T.length, bar, ties: tied.length, ties_by_luck_shuffled: shuffles, conditions, tied, crews, bridges };
  writeFileSync(path.join(DIR(), "report.json"), JSON.stringify(rep, null, 1));
  console.log(`\nPRECALL WIDE · ${R.length} calls of ${callers} callers (${W.length} WIN, ${B.length} LOSS/RUG/DUMP) · ${T.length} (caller, wallet) pairs with ${MIN_K}+ coins · ${tied.length} tied past the bar (shuffled callers: ${shuffles.join(", ")} by luck)`);
  if (quiet) return;
  console.log(`\nconditions (WIN vs bad calls, AUC 0.5 = no difference):`);
  for (const c of conditions) console.log(`  ${c.feature.padEnd(28)} WIN ${String(c.win).padEnd(8)} bad ${String(c.bad).padEnd(8)} AUC ${c.auc}`);
  const kinds = ["AHEAD", "WITH", "COPIER", "?"].map((k) => `${k} ${tied.filter((t) => t.timing === k).length}`).join(" · ");
  console.log(`\ntied wallets by timing against the caller's own first buy: ${kinds}`);
  console.log(`\ntied side wallets, AHEAD and WITH first (copiers last):`);
  const rank = (t: (typeof tied)[number]) => (t.timing === "AHEAD" ? 0 : t.timing === "WITH" ? 1 : t.timing === "?" ? 2 : 3);
  for (const t of [...tied].sort((a, b) => rank(a) - rank(b) || a.p - b.p).slice(0, 40)) console.log(`  ${t.timing.padEnd(6)} ${String(t.handle).slice(0, 16).padEnd(16)} ← ${t.wallet}${t.karma_handle ? ` (${t.karma_handle}, ${t.colour} ${t.karma ?? "-"})` : ""} · ${t.coins}/${t.of} calls (${t.win} WIN, ${t.bad} bad) over ${t.span_days}d · elsewhere ${t.elsewhere}/${t.base} · p ${t.p} · ${t.style} (dump ${t.dump}, out before ${t.sold_before}, held ${t.ride}) · lead ${t.lead_min} min (vs his own first buy ${t.lag_vs_caller_s ?? "?"}s) · ${t.sol_in} SOL in, ${t.sol_out_after} out after${t.karma_labels.length ? ` · KARMA: ${t.karma_labels.join(", ")}` : ""}`);
  console.log(`\ncrews (tied wallets of one caller in together on 3+ coins): ${crews.length}`);
  for (const c of crews.slice(0, 20)) console.log(`  ${c.handle} · ${c.wallets.length} wallets · ${c.shared} shared coins\n    ${c.wallets.join("\n    ")}`);
  console.log(`\nbridges (one wallet tied to 2+ callers): ${bridges.length}`);
  for (const b of bridges.slice(0, 20)) console.log(`  ${b.wallet} · ${b.callers.join(", ")}`);
}
