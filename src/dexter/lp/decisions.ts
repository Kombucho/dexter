import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import path from "node:path";

/**
 * THE DECISION LEDGER (Pedro, 29 Sep: "do we have anything to make the model better over time?"). Every Jev call is
 * logged with the data it saw at that moment; this labels each one with what happened next and asks two questions:
 *
 *   calibration   when Jev says 0.55, does it happen ~55% of the time? (Brier score vs the no-skill base rate, bins)
 *   thresholds    would another bar have made more money? Each bar is swept ONLY in the direction the logs can answer
 *                 exactly: cut / exit / close bars DOWNWARD (the lower-odds checks happened anyway, their value is
 *                 known), the pick bar UPWARD (skipping a position we know the outcome of). The other direction needs
 *                 outcomes we never saw, so it isn't guessed.
 *
 * Grader: arithmetic, no judge. Values are fractions of position size ("per 1 SOL position"), so live and paper add up.
 *   value at a check   position.value_vs_size (conviction), 1 + gain_pct/100 (exit), value_sol/size (paper jev)
 *   value at close     1 + pnl/size + c, where c (per source) = median gap between the value at a check that cut and
 *                      that position's booked result: entry costs already sunk + exit cost. Reported, not assumed.
 * BIAS, stated: only CLOSED positions have an outcome, and fast deaths (cuts, stops) close sooner than slow recoveries,
 * so the closed sample leans toward losers until the open ones finish. The report prints how many decisions wait.
 * Split: by COIN (a position's checks are correlated: swordcat had 54), 30% of coins held out as test; confidence
 * intervals bootstrap coins, not checks. Open positions have no outcome yet and are left out (counted).
 *
 * `npm run lp:decisions` (LP_DIR=… to read copied logs) → data/lp/decisions/<date>.{md,json} + stdout. The daily report
 * carries decisionsReport().brief; the weekly review carries the whole ledger.
 */
const DIR = process.env.LP_DIR ?? path.join(process.cwd(), "data", "lp");
const TEST_SHARE = 0.3;
const BOOT = 2000;
const MIN_TEST_COINS = 5; // a test verdict on fewer coins than this is an anecdote (1 coin bootstraps to a zero-width interval)

type Ev = Record<string, any>;
const readLog = (f: string): Ev[] =>
  existsSync(path.join(DIR, f))
    ? readFileSync(path.join(DIR, f), "utf8").split("\n").flatMap((l) => {
        try {
          return l ? [JSON.parse(l)] : [];
        } catch {
          return [];
        }
      })
    : [];
const readJson = (f: string) => (existsSync(path.join(DIR, f)) ? JSON.parse(readFileSync(path.join(DIR, f), "utf8")) : null);

interface Pos { id: string; source: "live" | "paper"; variant: string; pool?: string; opened: number; coin: string; name: string; size: number; pnl: number; closedAt: number; reason: string; ageH?: number | null }
interface Check { t: number; p: number; v: number }
const coinOf = (id: string) => id.split(":")[1];
const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0);

// Deterministic coin split (FNV-1a), so the test set never moves between runs.
function isTest(coin: string) {
  let h = 2166136261;
  for (const ch of coin) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h % 1000 < TEST_SHARE * 1000;
}

function load() {
  const live = readLog("live_log.jsonl");
  const paper = readLog("paper_log.jsonl");
  const pos = new Map<string, Pos>();
  // Live: sizes from opens, results from closes, then restatements (chain ledger corrections) on top.
  const liveSize = new Map(live.filter((e) => e.ev === "open").map((e) => [e.id as string, e.size as number]));
  const livePool = new Map(live.filter((e) => e.ev === "open").map((e) => [e.id as string, e.pool as string]));
  for (const e of live.filter((e) => e.ev === "close")) pos.set(e.id, { id: e.id, source: "live", variant: "live", pool: livePool.get(e.id), opened: Number(e.id.split(":")[2]), coin: coinOf(e.id), name: e.name, size: liveSize.get(e.id) ?? 0, pnl: e.pnl, closedAt: e.t, reason: e.reason });
  for (const e of live.filter((e) => e.ev === "restate")) if (pos.has(e.id)) pos.get(e.id)!.pnl = e.pnl;
  // Paper: sizes from its state.
  const ps = readJson("paper_state.json") as { closed: { id: string; size: number; pool: string }[]; open: { id: string; size: number; pool: string }[] } | null;
  const paperSize = new Map([...(ps?.closed ?? []), ...(ps?.open ?? [])].map((p) => [p.id, p.size]));
  const paperPool = new Map([...(ps?.closed ?? []), ...(ps?.open ?? [])].map((p) => [p.id, p.pool]));
  for (const e of paper.filter((e) => e.ev === "close")) pos.set(e.id, { id: e.id, source: "paper", variant: e.variant ?? e.id.split(":")[0], pool: paperPool.get(e.id), opened: Number(e.id.split(":")[2]), coin: coinOf(e.id), name: e.name, size: paperSize.get(e.id) ?? 1, pnl: e.pnl, closedAt: e.t, reason: e.reason });
  for (const p of pos.values()) if (!p.size) pos.delete(p.id);

  const checks = { cut: new Map<string, Check[]>(), exit: new Map<string, Check[]>(), close: new Map<string, Check[]>() };
  const add = (m: Map<string, Check[]>, id: string, c: Check) => m.set(id, [...(m.get(id) ?? []), c]);
  let openSkipped = 0;
  for (const e of [...live, ...paper]) {
    if (!e.id) continue;
    const p = pos.get(e.id);
    const isDecision = (e.ev === "conviction_check" && typeof e.p_cut === "number") || (e.ev === "exit_check" && typeof e.p_exit === "number") || (e.ev === "jev" && typeof e.p_close === "number");
    if (!isDecision) continue;
    if (!p) {
      openSkipped++;
      continue;
    }
    // Coin age at entry, fallback: the first check's dossier age minus the hours since entry.
    if (e.ev === "conviction_check" && p.ageH == null && typeof e.dossier?.age_h === "number" && typeof e.since_entry?.hours_since_entry === "number") p.ageH = e.dossier.age_h - e.since_entry.hours_since_entry;
    if (e.ev === "conviction_check" && typeof e.position?.value_vs_size === "number") add(checks.cut, e.id, { t: e.t, p: e.p_cut, v: e.position.value_vs_size });
    if (e.ev === "exit_check" && typeof e.position?.gain_pct === "number") add(checks.exit, e.id, { t: e.t, p: e.p_exit, v: 1 + e.position.gain_pct / 100 });
    if (e.ev === "jev" && typeof e.value_sol === "number") add(checks.close, e.id, { t: e.t, p: e.p_close, v: e.value_sol / p.size });
  }

  // Picks → the position each opened: same source and coin, position clock (id suffix) within 30 min before the pick.
  const picks: { t: number; p: number; pos: Pos }[] = [];
  const used = new Set<string>();
  for (const [src, evs] of [["live", live], ["paper", paper]] as const) {
    for (const e of evs.filter((e) => e.ev === "conviction_pick" && e.result === "open" && typeof e.p_choice === "number")) {
      const cand = [...pos.values()]
        .filter((p) => p.source === src && p.coin === e.choice && !used.has(p.id))
        .map((p) => ({ p, d: e.t - Number(p.id.split(":")[2]) }))
        .filter((x) => x.d >= 0 && x.d <= 1800)
        .sort((a, b) => a.d - b.d)[0];
      if (!cand) continue;
      used.add(cand.p.id);
      const d = (e.dossiers as { id: string; age_h?: number | null }[] | undefined)?.find((x) => x.id === e.choice);
      if (typeof d?.age_h === "number") cand.p.ageH = d.age_h;
      picks.push({ t: e.t, p: e.p_choice, pos: cand.p });
    }
  }
  return { pos, checks, picks, openSkipped };
}

/** Lines of a possibly huge file without loading it whole (positions.jsonl is ~300 MB on the laptop). */
function* fileLines(f: string) {
  const fd = openSync(f, "r");
  const buf = Buffer.alloc(1 << 20);
  const dec = new StringDecoder("utf8");
  let rest = "";
  try {
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0; ) {
      const parts = (rest + dec.write(buf.subarray(0, n))).split("\n");
      rest = parts.pop()!;
      yield* parts;
    }
    if (rest) yield rest;
  } finally {
    closeSync(fd);
  }
}

/**
 * PEERS (Pedro, 29 Sep): what other LPs made in the SAME pool, opening within ±3h of us, held ≥ 15 min (the harvest
 * refresh keeps positions.jsonl current). The fairest benchmark there is: same coin, same hours, someone else's hands.
 */
const BOT = process.env.DEXTER_BOT_PUBKEY ?? "AACAmvvRmuAm5XuKJB9BUBYMjx3Rq6MQAsNQfn95nqj5";
function peerMatch(pos: Map<string, Pos>) {
  const f = path.join(DIR, "positions.jsonl");
  const pools = new Set([...pos.values()].map((p) => p.pool).filter((x): x is string => !!x));
  const byPool = new Map<string, { opened: number; hold: number; pnl: number }[]>();
  if (existsSync(f) && pools.size)
    for (const l of fileLines(f)) {
      const m = l.match(/"pool":"(\w+)"/);
      if (!m || !pools.has(m[1])) continue;
      try {
        const p = JSON.parse(l);
        if (p.owner === BOT || !p.closed || p.dep_sol < 0.05 || p.hold_h < 0.25 || typeof p.pnl_pct !== "number") continue;
        byPool.set(p.pool, [...(byPool.get(p.pool) ?? []), { opened: p.opened, hold: p.hold_h, pnl: p.pnl_pct }]);
      } catch {}
    }
  const out: { p: Pos; ours: number; peers: number; n: number; ourHold: number; peerHold: number }[] = [];
  for (const p of pos.values()) {
    const m = (byPool.get(p.pool ?? "") ?? []).filter((x) => Math.abs(x.opened - p.opened) <= 3 * 3600);
    if (m.length < 3) continue;
    out.push({ p, ours: (p.pnl / p.size) * 100, peers: m.reduce((a, x) => a + x.pnl, 0) / m.length, n: m.length, ourHold: (p.closedAt - p.opened) / 3600, peerHold: median(m.map((x) => x.hold)) });
  }
  return out;
}

/** c per source: value at the check that cut − (1 + pnl/size), over positions closed by a conviction cut. */
function closeGap(pos: Map<string, Pos>, cut: Map<string, Check[]>) {
  const gaps: Record<string, number[]> = { live: [], paper: [] };
  for (const [id, cs] of cut) {
    const p = pos.get(id)!;
    if (!/cut/.test(p.reason)) continue;
    const last = cs.filter((c) => c.t <= p.closedAt).at(-1);
    if (last) gaps[p.source].push(last.v - (1 + p.pnl / p.size));
  }
  return { live: median(gaps.live), paper: median(gaps.paper), n: { live: gaps.live.length, paper: gaps.paper.length } };
}

/** Per-position gain (fraction of size) of "act at the first check with p ≥ T" vs what actually happened. */
function sweep(checks: Map<string, Check[]>, pos: Map<string, Pos>, gap: { live: number; paper: number }, T: number) {
  const out: { coin: string; gain: number; acted: boolean }[] = [];
  for (const [id, cs] of checks) {
    const p = pos.get(id)!;
    const vClose = 1 + p.pnl / p.size + gap[p.source];
    const k = cs.find((c) => c.p >= T);
    out.push({ coin: p.coin, gain: k ? k.v - vClose : 0, acted: !!k });
  }
  return out;
}

function boot(rows: { coin: string; gain: number }[]) {
  const byCoin = new Map<string, number>();
  for (const r of rows) byCoin.set(r.coin, (byCoin.get(r.coin) ?? 0) + r.gain);
  const coins = [...byCoin.values()];
  if (!coins.length) return { sum: 0, lo: 0, hi: 0 };
  let seed = 7;
  const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32);
  const sums: number[] = [];
  for (let b = 0; b < BOOT; b++) {
    let s = 0;
    for (let i = 0; i < coins.length; i++) s += coins[Math.floor(rnd() * coins.length)];
    sums.push(s);
  }
  sums.sort((a, b) => a - b);
  return { sum: coins.reduce((a, b) => a + b, 0), lo: sums[Math.floor(BOOT * 0.025)], hi: sums[Math.floor(BOOT * 0.975)] };
}

/** Brier score of p against the event y, next to the no-skill score (always predicting the base rate), plus bins. */
function calibration(pairs: { p: number; y: boolean }[]) {
  const n = pairs.length;
  if (!n) return null;
  const base = pairs.filter((x) => x.y).length / n;
  const brier = pairs.reduce((a, x) => a + (x.p - (x.y ? 1 : 0)) ** 2, 0) / n;
  const noSkill = base * (1 - base);
  const edges = [0, 0.2, 0.4, 0.55, 0.7, 1.01];
  const bins = edges.slice(0, -1).map((lo, i) => {
    const xs = pairs.filter((x) => x.p >= lo && x.p < edges[i + 1]);
    return { range: `${lo.toFixed(2)}–${Math.min(1, edges[i + 1]).toFixed(2)}`, n: xs.length, said: xs.length ? xs.reduce((a, x) => a + x.p, 0) / xs.length : null, happened: xs.length ? xs.filter((x) => x.y).length / xs.length : null };
  });
  return { n, base, brier, noSkill, skill: noSkill > 0 ? 1 - brier / noSkill : 0, bins };
}

const f2 = (x: number | null) => (x === null ? "–" : x.toFixed(2));
const sg = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}`;

/** The ledger as markdown, plus a few lines for the daily report. */
export function decisionsReport(): { md: string; brief: string[]; json: Record<string, unknown> } {
  const { pos, checks, picks, openSkipped } = load();
  const gap = closeGap(pos, checks.cut);
  const L: string[] = [];
  const json: Record<string, unknown> = { t: Math.floor(Date.now() / 1000), gap };
  const coins = new Set([...pos.values()].map((p) => p.coin));
  const testCoins = [...coins].filter(isTest).length;
  L.push(`# Decision ledger · ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`, "");
  L.push(`Closed positions: ${pos.size} (live ${[...pos.values()].filter((p) => p.source === "live").length}, paper ${[...pos.values()].filter((p) => p.source === "paper").length}) across ${coins.size} coins; test = ${testCoins} coins never used to choose a bar. Decisions on still-open positions left out: ${openSkipped} (they count once those positions close; until then the sample leans toward fast losers).`);
  L.push(`Close gap c (value at the cutting check − booked result, per size): live ${sg(gap.live)} (n ${gap.n.live}), paper ${sg(gap.paper)} (n ${gap.n.paper}). Gains are in position sizes: +0.10 = a tenth of one position.`, "");

  const kinds = [
    { key: "cut", title: "Cut bar (conviction checks, lower bins)", live: 0.6, grid: [0.35, 0.4, 0.45, 0.5, 0.55, 0.6], event: "cutting here beat what actually happened" },
    { key: "exit", title: "Exit bar (in-profit checks with a hard signal)", live: 0.7, grid: [0.4, 0.5, 0.55, 0.6, 0.65, 0.7], event: "exiting here beat what actually happened" },
    { key: "close", title: "Close bar (paper default-mode Jev)", live: 0.6, grid: [0.4, 0.45, 0.5, 0.55, 0.6], event: "closing here beat what actually happened" },
  ] as const;
  for (const k of kinds) {
    const m = checks[k.key];
    const nChecks = [...m.values()].reduce((a, cs) => a + cs.length, 0);
    L.push(`## ${k.title}`, "", `${nChecks} decisions on ${m.size} closed positions. Bar in use: ${k.live}. Swept downward only.`, "");
    if (!m.size) {
      L.push("No data yet.", "");
      continue;
    }
    const cal = calibration([...m.entries()].flatMap(([id, cs]) => {
      const p = pos.get(id)!;
      const vClose = 1 + p.pnl / p.size + gap[p.source];
      return cs.map((c) => ({ p: c.p, y: c.v > vClose }));
    }));
    if (cal) {
      L.push(`Calibration (event: ${k.event}; base rate ${f2(cal.base)}): Brier ${cal.brier.toFixed(3)} vs ${cal.noSkill.toFixed(3)} for no skill → skill ${sg(cal.skill)} (above 0 = better than guessing the base rate).`, "");
      L.push("| Jev said | n | avg said | happened |", "|---|---|---|---|", ...cal.bins.map((b) => `| ${b.range} | ${b.n} | ${f2(b.said)} | ${f2(b.happened)} |`), "");
    }
    L.push("| Bar | acted on (train/test) | train gain [95% CI] | test gain [95% CI] |", "|---|---|---|---|");
    const rows = k.grid.map((T) => {
      const r = sweep(m, pos, gap, T);
      const tr = r.filter((x) => !isTest(x.coin));
      const te = r.filter((x) => isTest(x.coin));
      return { T, train: boot(tr), test: boot(te), acted: [tr.filter((x) => x.acted).length, te.filter((x) => x.acted).length], testCoins: new Set(te.filter((x) => x.acted).map((x) => x.coin)).size };
    });
    for (const r of rows) L.push(`| ${r.T.toFixed(2)}${r.T === k.live ? " (now)" : ""} | ${r.acted[0]}/${r.acted[1]} | ${sg(r.train.sum)} [${sg(r.train.lo)}, ${sg(r.train.hi)}] | ${sg(r.test.sum)} [${sg(r.test.lo)}, ${sg(r.test.hi)}] |`);
    const best = [...rows].sort((a, b) => b.train.sum - a.train.sum)[0];
    const verdict =
      best.T === k.live ? "the bar in use is already best on train."
      : best.testCoins < MIN_TEST_COINS ? `train picks ${best.T.toFixed(2)}, but only ${best.testCoins} test coin(s) would change: too few to tell.`
      : best.test.lo > 0 ? `train picks ${best.T.toFixed(2)} and the test interval clears zero: candidate for a paper variant.`
      : `train picks ${best.T.toFixed(2)} but the test interval includes zero: noise, keep the bar.`;
    L.push("", `Verdict: ${verdict}`, "");
    json[k.key] = { calibration: cal, sweep: rows, best: best.T, verdict };
  }

  // Picks: calibration of P(profitable) and the pick bar swept upward (skip what Jev liked less).
  L.push("## Pick bar (conviction picks that opened)", "", `${picks.length} picks matched to their positions. Bar in use: 0.55. Swept upward only.`, "");
  if (picks.length) {
    const cal = calibration(picks.map((x) => ({ p: x.p, y: x.pos.pnl > 0 })))!;
    L.push(`Calibration (event: the position closed in profit; base rate ${f2(cal.base)}): Brier ${cal.brier.toFixed(3)} vs ${cal.noSkill.toFixed(3)} no-skill → skill ${sg(cal.skill)}.`, "");
    L.push("| Jev said | n | avg said | happened |", "|---|---|---|---|", ...cal.bins.map((b) => `| ${b.range} | ${b.n} | ${f2(b.said)} | ${f2(b.happened)} |`), "");
    L.push("| Bar | opened (train/test) | train gain [95% CI] | test gain [95% CI] |", "|---|---|---|---|");
    const rows = [0.55, 0.6, 0.65, 0.7].map((T) => {
      const r = picks.map((x) => ({ coin: x.pos.coin, gain: x.p < T ? -x.pos.pnl / x.pos.size : 0, open: x.p >= T }));
      const tr = r.filter((x) => !isTest(x.coin));
      const te = r.filter((x) => isTest(x.coin));
      return { T, train: boot(tr), test: boot(te), opened: [tr.filter((x) => x.open).length, te.filter((x) => x.open).length] };
    });
    for (const r of rows) L.push(`| ${r.T.toFixed(2)}${r.T === 0.55 ? " (now)" : ""} | ${r.opened[0]}/${r.opened[1]} | ${sg(r.train.sum)} [${sg(r.train.lo)}, ${sg(r.train.hi)}] | ${sg(r.test.sum)} [${sg(r.test.lo)}, ${sg(r.test.hi)}] |`);
    L.push("");
    json.pick = { calibration: cal, sweep: rows };
  }
  // COIN AGE (Pedro, 29 Sep: "holding through the lower bins of established coins instead of coins 1-2h old might be
  // better"). Per age at entry: outcomes, and cut-at-the-first-lower-bin-check vs what holding actually returned.
  const bucket = (a: number | null | undefined) => (a == null ? "unknown" : a < 6 ? "<6h" : a < 48 ? "6–48h" : a < 168 ? "2–7d" : "7d+");
  const order = ["<6h", "6–48h", "2–7d", "7d+", "unknown"];
  const aged = [...pos.values()].filter((p) => p.ageH != null || checks.cut.has(p.id));
  L.push("## Coin age at entry", "", "Hold-through-the-lower-bins is judged per position: cutting at its FIRST lower-bin check vs what holding returned (+ = holding lost). Positions with an age: picked ones; each bucket needs ≥5 coins to mean anything.", "");
  L.push("| Age | positions | coins | green | mean P&L/size | lower-bin holds | cut-first better | holding cost [95% CI] |", "|---|---|---|---|---|---|---|---|");
  const ageRows: Record<string, unknown>[] = [];
  for (const b of order) {
    const ps = aged.filter((p) => bucket(p.ageH) === b);
    if (!ps.length) continue;
    const holds = ps.filter((p) => checks.cut.has(p.id)).map((p) => ({ coin: p.coin, gain: checks.cut.get(p.id)![0].v - (1 + p.pnl / p.size + gap[p.source]) }));
    const ci = boot(holds);
    const row = { age: b, positions: ps.length, coins: new Set(ps.map((p) => p.coin)).size, green: ps.filter((p) => p.pnl > 0).length, meanPnl: ps.reduce((a, p) => a + p.pnl / p.size, 0) / ps.length, holds: holds.length, cutBetter: holds.filter((h) => h.gain > 0).length, holdCost: ci };
    ageRows.push(row);
    L.push(`| ${b} | ${row.positions} | ${row.coins} | ${row.green} | ${sg(row.meanPnl * 100)}% | ${row.holds} | ${row.holds ? `${row.cutBetter}/${row.holds}` : "–"} | ${row.holds ? `${sg(ci.sum)} [${sg(ci.lo)}, ${sg(ci.hi)}]` : "–"} |`);
  }
  L.push("");
  json.age = ageRows;
  // PEERS: our result vs other LPs in the same pool and hours, per variant (live + each paper brain).
  const peers = peerMatch(pos);
  L.push("## Peers: other LPs in the same pool, ±3h", "", "Mean P&L per position (% of size) vs the mean of other LPs who opened in that pool within 3h of us and held ≥15 min (harvest refreshed every 6h). Same coin, same hours: the gap is management and entry, not the market.", "");
  L.push("| Variant | matched | ours | peers | gap | our median hold | peers' median hold |", "|---|---|---|---|---|---|---|");
  const peerRows: Record<string, unknown>[] = [];
  const groups = [...new Set(peers.map((x) => x.p.variant))].sort();
  for (const g of groups) {
    const xs = peers.filter((x) => x.p.variant === g);
    const o = xs.reduce((a, x) => a + x.ours, 0) / xs.length;
    const q = xs.reduce((a, x) => a + x.peers, 0) / xs.length;
    peerRows.push({ variant: g, n: xs.length, ours: o, peers: q });
    L.push(`| ${g} | ${xs.length} | ${sg(o)}% | ${sg(q)}% | ${sg(o - q)} pts | ${median(xs.map((x) => x.ourHold)).toFixed(1)}h | ${median(xs.map((x) => x.peerHold)).toFixed(1)}h |`);
  }
  if (!peers.length) L.push("| – | 0 | | | | | |");
  L.push("");
  json.peers = peerRows;
  L.push("Gains are vs what actually happened (0 at the bar in use, by construction for cut/close). A change is only worth a paper variant when the TEST interval clears zero; otherwise it's noise.");

  // Daily brief: the pick calibration, each bar's verdict, and the young-vs-established hold split.
  const brief: string[] = [];
  const pc = (json.pick as { calibration?: { n: number; bins: { n: number; said: number | null }[]; base: number } } | undefined)?.calibration;
  if (pc) brief.push(`🧭 Jev picks: said ${f2(picks.reduce((a, x) => a + x.p, 0) / picks.length)} on average, ${Math.round(pc.base * 100)}% ended green (n ${pc.n})`);
  const short = (k: string, bar: number) => {
    const v = String((json[k] as { verdict?: string } | undefined)?.verdict ?? "");
    const m = v.match(/picks (\d\.\d\d)/);
    return !v ? "no data" : /candidate/.test(v) ? `try ${m?.[1]} on paper` : /too few/.test(v) ? `keep ${bar} (too few test coins)` : `keep ${bar}`;
  };
  brief.push(`bars: cut ${short("cut", 0.6)} · exit ${short("exit", 0.7)}`);
  const young = ageRows.filter((r) => r.age === "<6h" || r.age === "6–48h") as { holds: number; cutBetter: number }[];
  const old = ageRows.filter((r) => r.age === "2–7d" || r.age === "7d+") as { holds: number; cutBetter: number }[];
  const frac = (rs: { holds: number; cutBetter: number }[]) => `${rs.reduce((a, r) => a + r.cutBetter, 0)}/${rs.reduce((a, r) => a + r.holds, 0)}`;
  brief.push(`lower-bin holds lost (cut-first better): coins <48h ${frac(young)} · ≥48h ${frac(old)}`);
  const pr = (v: string) => (peerRows as { variant: string; n: number; ours: number; peers: number }[]).find((r) => r.variant === v);
  const peerLine = ["live", "conviction", "burst", "conv7d", "newborn", "dumpread", "vrange"].map((v) => pr(v)).filter((r): r is { variant: string; n: number; ours: number; peers: number } => !!r).map((r) => `${r.variant} ${sg(r.ours)}% vs ${sg(r.peers)}% (n ${r.n})`);
  if (peerLine.length) brief.push(`vs other LPs, same pool ±3h: ${peerLine.join(" · ")}`);
  return { md: L.join("\n") + "\n", brief, json };
}

function main() {
  const { md, json } = decisionsReport();
  const out = path.join(DIR, "decisions");
  mkdirSync(out, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  writeFileSync(path.join(out, `${day}.md`), md);
  writeFileSync(path.join(out, `${day}.json`), JSON.stringify(json, null, 1));
  console.log(md);
}

if (process.argv[1]?.endsWith("decisions.ts")) main();
