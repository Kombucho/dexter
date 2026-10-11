import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { simulate, type ExitMode } from "./lpsim";

/**
 * Capital preservation is the book. A day in SOL is a zero. A rule is adopted only when the later days,
 * which it did not see, are green on average, the compounded drawdown stays inside 10%, and the worst
 * decile of deployed days is not worse than -5%. Sim LP fees are scaled by FEE_HAIRCUT before that test:
 * real closed SOL-below positions claimed about 0.11% of deposits over 6–24h, against a sim fee near 1.5% at 6h.
 * The regime gate closes the book when the trailing week of daily returns sums to less than zero.
 */
export const FEE_HAIRCUT = 0.1;
export const ADOPT = { minDeployedDays: 3, maxDrawdown: -0.1, worstDecile: -0.05, minPositiveDeployed: 0.5 };
const RETIRE_AFTER = 20;

export type Card = {
  days: number;
  deployed_days: number;
  positive_day_share: number;
  positive_deployed_share: number;
  max_drawdown: number;
  worst_decile: number;
  mean_per_deployed_day: number | null;
  total: number;
};

export function preservationCard(daily: number[]): Card {
  let equity = 1, peak = 1, maxDd = 0;
  for (const r of daily) {
    equity *= 1 + r;
    peak = Math.max(peak, equity);
    maxDd = Math.min(maxDd, equity / peak - 1);
  }
  const deployed = daily.filter((r) => r !== 0);
  const pos = daily.filter((r) => r > 0).length;
  const sorted = [...deployed].sort((a, b) => a - b);
  const worst = sorted.length ? sorted[Math.floor((sorted.length - 1) * 0.1)] : 0;
  return {
    days: daily.length,
    deployed_days: deployed.length,
    positive_day_share: daily.length ? pos / daily.length : 0,
    positive_deployed_share: deployed.length ? deployed.filter((r) => r > 0).length / deployed.length : 0,
    max_drawdown: maxDd,
    worst_decile: worst,
    mean_per_deployed_day: deployed.length ? deployed.reduce((a, b) => a + b, 0) / deployed.length : null,
    total: equity - 1,
  };
}

/** Sit-in-SOL is the baseline: zeros, no drawdown. A rule has to beat that out of sample, with the loss bounded. */
export function beatsBaseline(card: Card): { ok: boolean; why: string } {
  const fails: string[] = [];
  if (card.deployed_days < ADOPT.minDeployedDays) fails.push(`only ${card.deployed_days} deployed days`);
  if (!(card.mean_per_deployed_day != null && card.mean_per_deployed_day > 0)) fails.push("mean per deployed day is not positive");
  if (!(card.total > 0)) fails.push("compounded result is not positive");
  if (card.max_drawdown < ADOPT.maxDrawdown) fails.push(`max drawdown ${(card.max_drawdown * 100).toFixed(1)}% is past -10%`);
  if (card.worst_decile < ADOPT.worstDecile) fails.push(`worst decile ${(card.worst_decile * 100).toFixed(1)}% is past -5%`);
  if (card.positive_deployed_share < ADOPT.minPositiveDeployed) fails.push("fewer than half the deployed days are green");
  return { ok: fails.length === 0, why: fails.length ? fails.join("; ") : "positive expectancy, drawdown inside 10%, worst decile inside 5%" };
}

/** Open unless the last week of daily book returns sums to a loss. A short history is not yet a bad week. */
export function regimeOpen(prior: number[]): boolean {
  if (prior.length < 5) return true;
  const w = prior.slice(-7);
  return w.reduce((a, b) => a + b, 0) >= 0;
}

export function applyGate(daily: number[]): number[] {
  return daily.map((r, i) => (regimeOpen(daily.slice(0, i)) ? r : 0));
}

export function retireAfterCalls(meanReturn: number | null, scored: number): { retired: boolean; why: string } {
  if (scored < RETIRE_AFTER) return { retired: false, why: `${scored} scored calls, retire after ${RETIRE_AFTER}` };
  if (meanReturn == null || meanReturn <= 0) return { retired: true, why: `${scored} calls, mean ${meanReturn == null ? "missing" : (meanReturn * 100).toFixed(2) + "%"} does not beat sitting in SOL` };
  return { retired: false, why: `${scored} calls, mean ${(meanReturn * 100).toFixed(2)}% still ahead of SOL` };
}

type Trade = { day: string; id: string; ret: number };

export function dailyBook(trades: Trade[], days: string[]): number[] {
  return days.map((day) => {
    const xs = trades.filter((t) => t.day === day);
    if (!xs.length) return 0;
    const by = new Map<string, number[]>();
    for (const t of xs) {
      const a = by.get(t.id) ?? [];
      a.push(t.ret);
      by.set(t.id, a);
    }
    const means = [...by.values()].map((a) => a.reduce((s, v) => s + v, 0) / a.length);
    return means.reduce((s, v) => s + v, 0) / means.length;
  });
}

function splitDays(days: string[]): { train: string[]; test: string[] } {
  const cut = Math.max(1, Math.floor(days.length * 0.6));
  return { train: days.slice(0, cut), test: days.slice(cut) };
}

export type Sleeve = "coin" | "lp";
export type RuleResult = {
  id: string;
  sleeve: Sleeve;
  train: Card;
  test: Card;
  gated_test: Card;
  adopted: boolean;
  why: string;
};
export type Policy = {
  generated_at: string;
  north_star: string;
  fee_haircut: number;
  regime: "open" | "closed";
  regime_why: string;
  coin: { answer: "no" | "yes"; rule: string | null };
  lp: { answer: "no" | "yes"; rule: string | null; exit: ExitMode };
  rules: RuleResult[];
  retired: { id: string; retired: boolean; why: string }[];
  /** Full-sample books. Before is what the old rules did. After is the book that is allowed to run. */
  before: { coin_every_read: Card; lp_hold_24h: Card; lp_stop_tp_24h: Card; lp_hold_24h_haircut: Card };
  after: { label: string; coin: Card; lp: Card };
  /** Later days only. This is the adoption test, not the headline. */
  odds: { coin_if_bought: Card | null; lp_if_held_24h: Card | null; lp_if_stop_tp_24h: Card | null };
  daily: { coin: { day: string; ret: number }[]; lp_hold: { day: string; ret: number }[]; lp_stop_tp: { day: string; ret: number }[] };
  counts: { coin_reads: number; lp_reads: number };
  replay?: { hold_matches_stored: number; hold_compared: number; mean_abs_err: number | null };
};

const pct = (x: number | null | undefined) => (x == null ? "n/a" : `${x >= 0 ? "+" : ""}${(x * 100).toFixed(2)}%`);
export function formatCard(c: Card): string {
  return `green days ${(c.positive_day_share * 100).toFixed(0)}% (${c.days}d) · deployed green ${(c.positive_deployed_share * 100).toFixed(0)}% of ${c.deployed_days} · max DD ${pct(c.max_drawdown)} · worst decile ${pct(c.worst_decile)} · mean/deployed day ${pct(c.mean_per_deployed_day)} · compounded ${pct(c.total)}`;
}

function judge(id: string, sleeve: Sleeve, trades: Trade[], allDays: string[], trainDays: string[], testDays: string[]): RuleResult {
  const train = preservationCard(dailyBook(trades, trainDays));
  const testDaily = dailyBook(trades, testDays);
  const test = preservationCard(testDaily);
  const gated_test = preservationCard(applyGate(dailyBook(trades, allDays)).slice(trainDays.length));
  const oos = beatsBaseline(test);
  const trainOk = beatsBaseline(train).ok;
  const adopted = oos.ok && trainOk;
  const why = adopted ? oos.why : !oos.ok ? `out of sample: ${oos.why}` : "in sample the same bound failed, so the out-of-sample green patch is not adopted";
  return { id, sleeve, train, test, gated_test, adopted, why };
}

type Bar = { t: number; h: number; l: number; c: number; v: number };

function loadBars(candleDir: string, address: string, t0: number, hours: number): Bar[] {
  const folder = path.join(candleDir, address);
  if (!existsSync(folder)) return [];
  const end = t0 + hours * 3600;
  const out: Bar[] = [];
  for (const f of readdirSync(folder)) {
    const m = /^(\d+)_(\d+)\.json$/.exec(f);
    if (!m) continue;
    const a = Number(m[1]), b = Number(m[2]);
    if (b < t0 || a > end) continue;
    let arr: { timestamp: number; high: number; low: number; close: number; volume: number }[] = [];
    try { arr = JSON.parse(readFileSync(path.join(folder, f), "utf8")); } catch { continue; }
    for (const k of arr) if (k.timestamp >= t0 && k.timestamp < end) out.push({ t: k.timestamp, h: k.high, l: k.low, c: k.close, v: k.volume });
  }
  const seen = new Set<number>();
  return out.filter((k) => (seen.has(k.t) ? false : (seen.add(k.t), true))).sort((a, b) => a.t - b.t);
}

function dayOf(sec: number): string {
  return new Date(sec * 1000).toISOString().slice(0, 10);
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);

function haircutRet(position: number, fees: number): number {
  return position + FEE_HAIRCUT * fees;
}

type SpotMeta = { age: number | null; mcap: number | null; liq: number; vol1h: number; buys: number; sells: number; dead: boolean };

function ageOf(d: Record<string, unknown>, cur: number | null): number | null {
  if (typeof d.age_hours === "number" && Number.isFinite(d.age_hours)) return d.age_hours;
  if (cur == null && typeof d.age_days === "number" && Number.isFinite(d.age_days)) return d.age_days * 24;
  return cur;
}

/** Farmed buys, or a market cap far past the pool. Same gate the scorer uses. */
function fakeMarket(m: SpotMeta): boolean {
  if (m.buys >= 500 && m.sells < m.buys * 0.05) return true;
  if (m.liq > 0 && (m.mcap ?? 0) > 120 * m.liq) return true;
  return false;
}

export function evaluate(quantDir: string, candleDir: string): Policy {
  const spots = new Map<string, SpotMeta>();
  for (const f of readdirSync(quantDir).filter((f) => /^\d{4}-\d\d-\d\dT\d{4}\.json$/.test(f)).sort()) {
    let rows: Record<string, unknown>[] = [];
    try { rows = JSON.parse(readFileSync(path.join(quantDir, f), "utf8")); } catch { continue; }
    if (!Array.isArray(rows)) continue;
    for (const r of rows) {
      const kind = String(r.kind ?? "");
      if (kind !== "spot" && kind !== "screen") continue;
      const d = (kind === "spot" ? r.dossier ?? r : r) as Record<string, unknown>;
      const mint = String(d.mint ?? "");
      if (!mint) continue;
      const key = `${f}:${mint}`;
      const cur = spots.get(key) ?? { age: null, mcap: null, liq: 0, vol1h: 0, buys: 0, sells: 0, dead: false };
      cur.age = ageOf(d, cur.age);
      if (!cur.mcap && num(d.mcap_usd)) cur.mcap = num(d.mcap_usd);
      if (!cur.liq && num(d.liquidity_usd)) cur.liq = num(d.liquidity_usd);
      if (kind === "screen") {
        const vol = d.volume_usd as { h1?: unknown } | undefined;
        const tx = d.txns_1h as { buys?: unknown; sells?: unknown } | undefined;
        cur.vol1h = num(vol?.h1);
        cur.buys = num(tx?.buys);
        cur.sells = num(tx?.sells);
      } else {
        const exit = d.exit_impact as { pool_supply_pct?: unknown } | undefined;
        const money = d.money_all_trades as { "1h"?: { buys?: unknown; sells?: unknown } } | undefined;
        cur.dead ||= !!d.drained_at_read || num(exit?.pool_supply_pct) > 90;
        if (!cur.buys) cur.buys = num(money?.["1h"]?.buys);
        if (!cur.sells) cur.sells = num(money?.["1h"]?.sells);
      }
      spots.set(key, cur);
    }
  }
  const outcomes = JSON.parse(readFileSync(path.join(quantDir, "outcomes.json"), "utf8")) as Record<string, { t0?: number; h24?: { end?: number } }>;
  const coinTrades: Record<string, Trade[]> = { all: [], age72: [] };
  for (const [key, o] of Object.entries(outcomes)) {
    if (key.startsWith("call:") || o.h24?.end == null || o.t0 == null) continue;
    const meta = spots.get(key);
    if (!meta || meta.dead || fakeMarket(meta) || meta.age == null || meta.age < 1 || meta.mcap == null || meta.mcap < 200_000) continue;
    const t = { day: dayOf(o.t0), id: key.split(":").slice(1).join(":"), ret: num(o.h24.end) };
    coinTrades.all.push(t);
    if (meta.age >= 72) coinTrades.age72.push(t);
  }
  const coinDays = [...new Set(coinTrades.all.map((t) => t.day))].sort();
  const coinSplit = splitDays(coinDays);

  const lp = JSON.parse(readFileSync(path.join(quantDir, "lp-outcomes.json"), "utf8")) as Record<string, {
    status?: string; address?: string; read_at?: number; p0?: number; h24?: { sol_below?: { pnl?: number } };
    features?: { tvl?: number; base_fee?: number };
  }>;
  const exits: ExitMode[] = ["hold", "stop75", "tp", "stop_tp"];
  const lpTrades: Record<string, Trade[]> = {};
  for (const id of exits) { lpTrades[`raw_${id}`] = []; lpTrades[`hair_${id}`] = []; }
  let matched = 0, compared = 0, absErr = 0;
  for (const row of Object.values(lp)) {
    if (row.status !== "ok" || !row.address || !row.read_at || !row.p0 || !row.h24?.sol_below) continue;
    const bars = loadBars(candleDir, row.address, row.read_at, 24).filter((k) => k.t < row.read_at! + 24 * 3600);
    if (bars.length < 12) continue;
    const tvl = num(row.features?.tvl), fee = num(row.features?.base_fee);
    for (const exit of exits) {
      const sim = simulate(bars, row.p0, tvl, fee, exit).sol_below;
      const day = dayOf(row.read_at);
      lpTrades[`raw_${exit}`].push({ day, id: row.address, ret: sim.pnl });
      lpTrades[`hair_${exit}`].push({ day, id: row.address, ret: haircutRet(sim.position, sim.fees) });
      if (exit === "hold") {
        compared++;
        absErr += Math.abs(sim.pnl - num(row.h24.sol_below.pnl));
        if (Math.abs(sim.pnl - num(row.h24.sol_below.pnl)) < 0.02) matched++;
      }
    }
  }
  const lpDays = [...new Set(lpTrades.raw_hold.map((t) => t.day))].sort();
  const lpSplit = splitDays(lpDays);

  const rules: RuleResult[] = [
    judge("coin:buy-every-read", "coin", coinTrades.all, coinDays, coinSplit.train, coinSplit.test),
    judge("coin:age-at-least-72h", "coin", coinTrades.age72, coinDays, coinSplit.train, coinSplit.test),
  ];
  for (const exit of exits) {
    rules.push(judge(`lp:sol-below-24h-${exit}-sim-fees`, "lp", lpTrades[`raw_${exit}`], lpDays, lpSplit.train, lpSplit.test));
    rules.push(judge(`lp:sol-below-24h-${exit}-fees-x${FEE_HAIRCUT}`, "lp", lpTrades[`hair_${exit}`], lpDays, lpSplit.train, lpSplit.test));
  }

  const adoptedCoin = rules.find((r) => r.sleeve === "coin" && r.adopted) ?? null;
  const adoptedLp = rules.find((r) => r.sleeve === "lp" && r.id.includes(`fees-x${FEE_HAIRCUT}`) && r.adopted) ?? null;
  const shadow = dailyBook(lpTrades.raw_hold, lpDays);
  const trail = shadow.slice(-7);
  const regime: "open" | "closed" = trail.length >= 5 && trail.reduce((a, b) => a + b, 0) < 0 ? "closed" : "open";

  let calls: { id?: string; note?: string; action?: string }[] = [];
  try { calls = JSON.parse(readFileSync(path.join(quantDir, "calls.json"), "utf8")); } catch { /* empty ledger */ }
  const retired = ["legacy-lookout", "legacy-sol-below"].map((id) => {
    const mine = calls.filter((c) => (c.note ?? "").includes(`rule:${id}`) || (id === "legacy-sol-below" && c.action === "sol_below") || (id === "legacy-lookout" && c.action === "buy"));
    const scored = mine.map((c) => outcomes[`call:${c.id}`]?.h24?.end).filter((x): x is number => typeof x === "number");
    const mean = scored.length ? scored.reduce((a, b) => a + b, 0) / scored.length : null;
    const r = retireAfterCalls(mean, scored.length);
    return { id, retired: r.retired, why: r.why };
  });

  const coinDaily = dailyBook(coinTrades.all, coinDays);
  const holdDaily = dailyBook(lpTrades.raw_hold, lpDays);
  const exitDaily = dailyBook(lpTrades.raw_stop_tp, lpDays);
  const hairDaily = dailyBook(lpTrades[`hair_hold`], lpDays);
  const before = {
    coin_every_read: preservationCard(coinDaily),
    lp_hold_24h: preservationCard(holdDaily),
    lp_stop_tp_24h: preservationCard(exitDaily),
    lp_hold_24h_haircut: preservationCard(hairDaily),
  };
  const afterLabel = (adoptedCoin || adoptedLp) && regime === "open" ? "adopted rule" : (adoptedCoin || adoptedLp) ? "adopted rule is off: the trailing week is a loss" : "sit in SOL";
  const afterCoin = adoptedCoin && regime === "open" ? preservationCard(applyGate(coinDaily)) : preservationCard(coinDays.map(() => 0));
  const hairExit = /sol-below-24h-(hold|stop75|tp|stop_tp)-fees-/.exec(adoptedLp?.id ?? "")?.[1] ?? "hold";
  const afterLp = adoptedLp && regime === "open" ? preservationCard(applyGate(dailyBook(lpTrades[`hair_${hairExit}`], lpDays))) : preservationCard(lpDays.map(() => 0));
  return {
    generated_at: new Date().toISOString(),
    north_star: "share of positive days, max drawdown, worst-decile loss, mean return per deployed day. Default is sit in SOL.",
    fee_haircut: FEE_HAIRCUT,
    regime,
    regime_why: regime === "closed" ? `trailing ${trail.length} days of SOL-below 24h hold sum to ${pct(trail.reduce((a, b) => a + b, 0))}` : "trailing week is not a loss",
    coin: { answer: adoptedCoin && regime === "open" ? "yes" : "no", rule: adoptedCoin?.id ?? null },
    lp: { answer: adoptedLp && regime === "open" ? "yes" : "no", rule: adoptedLp?.id ?? null, exit: "stop_tp" },
    rules,
    retired,
    before,
    after: { label: afterLabel, coin: afterCoin, lp: afterLp },
    odds: {
      coin_if_bought: preservationCard(dailyBook(coinTrades.all, coinSplit.test)),
      lp_if_held_24h: preservationCard(dailyBook(lpTrades.raw_hold, lpSplit.test)),
      lp_if_stop_tp_24h: preservationCard(dailyBook(lpTrades.raw_stop_tp, lpSplit.test)),
    },
    daily: {
      coin: coinDays.map((day, i) => ({ day, ret: +coinDaily[i].toFixed(4) })),
      lp_hold: lpDays.map((day, i) => ({ day, ret: +holdDaily[i].toFixed(4) })),
      lp_stop_tp: lpDays.map((day, i) => ({ day, ret: +exitDaily[i].toFixed(4) })),
    },
    counts: { coin_reads: coinTrades.all.length, lp_reads: lpTrades.raw_hold.length },
    replay: { hold_matches_stored: matched, hold_compared: compared, mean_abs_err: compared ? absErr / compared : null },
  };
}

export function formatPolicy(p: Policy): string {
  const lines = [
    `book: coin ${p.coin.answer} · LP ${p.lp.answer} · regime ${p.regime} (${p.regime_why})`,
    `BEFORE buy every universe read (${p.counts?.coin_reads ?? "?"} reads): ${formatCard(p.before.coin_every_read)}`,
    `AFTER coin (${p.after.label}): ${formatCard(p.after.coin)}`,
    `BEFORE hold SOL-below 24h, sim fees (${p.counts?.lp_reads ?? "?"} reads): ${formatCard(p.before.lp_hold_24h)}`,
    `BEFORE same book, stop at 75% or take profit above the open: ${formatCard(p.before.lp_stop_tp_24h)}`,
    `BEFORE hold, fees scaled to ${p.fee_haircut}x (real claims are about a tenth of the sim): ${formatCard(p.before.lp_hold_24h_haircut)}`,
    `AFTER LP (${p.after.label}): ${formatCard(p.after.lp)}`,
    `out of sample, if you bought anyway: ${p.odds.coin_if_bought ? formatCard(p.odds.coin_if_bought) : "no 24h paths"}`,
    `out of sample, if you held SOL-below to 24h anyway: ${p.odds.lp_if_held_24h ? formatCard(p.odds.lp_if_held_24h) : "no LP paths"}`,
    `out of sample, stop or take-profit: ${p.odds.lp_if_stop_tp_24h ? formatCard(p.odds.lp_if_stop_tp_24h) : "n/a"}`,
  ];
  for (const r of p.rules) lines.push(`${r.adopted ? "ADOPT" : "reject"} ${r.id}: test ${formatCard(r.test)} · ${r.why}`);
  for (const r of p.retired) lines.push(`learning loop ${r.id}: ${r.retired ? "RETIRE" : "keep watching"} · ${r.why}`);
  if (p.replay) lines.push(`replay check: ${p.replay.hold_matches_stored}/${p.replay.hold_compared} holds within 2pp of the stored sim, mean abs err ${p.replay.mean_abs_err == null ? "n/a" : (p.replay.mean_abs_err * 100).toFixed(2)}pp`);
  return lines.join("\n");
}

const DEFAULT_POLICY = path.join(path.dirname(fileURLToPath(import.meta.url)), "policy.default.json");

export function loadPolicy(): Policy {
  for (const f of [path.join(process.cwd(), "data", "quant", "policy.json"), DEFAULT_POLICY]) {
    try { return JSON.parse(readFileSync(f, "utf8")) as Policy; } catch { /* next */ }
  }
  return {
    generated_at: "",
    north_star: "sit in SOL until a rule has out-of-sample positive expectancy and a bounded loss",
    fee_haircut: FEE_HAIRCUT,
    regime: "closed",
    regime_why: "no policy file yet",
    coin: { answer: "no", rule: null },
    lp: { answer: "no", rule: null, exit: "stop_tp" },
    rules: [],
    retired: [],
    before: { coin_every_read: preservationCard([]), lp_hold_24h: preservationCard([]), lp_stop_tp_24h: preservationCard([]), lp_hold_24h_haircut: preservationCard([]) },
    after: { label: "sit in SOL", coin: preservationCard([]), lp: preservationCard([]) },
    odds: { coin_if_bought: null, lp_if_held_24h: null, lp_if_stop_tp_24h: null },
    daily: { coin: [], lp_hold: [], lp_stop_tp: [] },
    counts: { coin_reads: 0, lp_reads: 0 },
  };
}

export function answerLines(p: Policy = loadPolicy()): string[] {
  const loss = (c: Card | null) => (c ? `expected path ${formatCard(c)}` : "no historical path yet");
  return [
    `coin ${p.coin.answer}. Sit in SOL unless a rule is adopted and the week is not a loss. ${loss(p.odds.coin_if_bought)}`,
    `LP ${p.lp.answer}. ${p.lp.rule ? `Rule ${p.lp.rule}.` : "No SOL-below rule cleared the bound."} Hard exit if a position is ever open: stop at 75% of entry or take profit when price trades back above the open, and do not reopen. Hold path: ${loss(p.odds.lp_if_held_24h)}. Exit path: ${loss(p.odds.lp_if_stop_tp_24h)}.`,
    `regime ${p.regime}. ${p.regime_why}`,
  ];
}

export function runPreserve(quantDir = process.env.QUANT_DIR ?? path.join(process.cwd(), "data", "quant"), candleDir = process.env.LP_CANDLE_DIR ?? "/tmp/lp-candles") {
  const policy = evaluate(quantDir, candleDir);
  const dir = path.join(process.cwd(), "data", "quant");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "policy.json"), JSON.stringify(policy, null, 1));
  writeFileSync(DEFAULT_POLICY, JSON.stringify(policy, null, 1));
  console.log(formatPolicy(policy));
  console.log(`saved ${path.join(dir, "policy.json")}`);
  return policy;
}

if (path.basename(process.argv[1] ?? "") === "preserve.ts") runPreserve();
