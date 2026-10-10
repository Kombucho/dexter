/**
 * Shadow upside book. Hunt records one t0 per coin per trigger. Collect fills
 * features from data at or before t0. Grade resolves the hour from that coin's
 * own trades or minute closes, including rugs. Nothing here sends an order.
 */

import { askJev } from "../../karma/quant/jev";
import { RUBRIC_V1 } from "../../karma/quant/rubric-v1";
import { curveAddress, readCurves } from "../chain/curve";
import { dumpRead, loadingScore } from "../lp/loading";
import { db, now } from "../store";
import { aggregateCa, classifyPost, socialSourceFromEnv, type CaJudgment } from "./ca";
import { quoteFill } from "./fill";
import { flowFeatures, momentumFeatures, rulesScore, type FlowTrade } from "./features";
import { calibrationAllowsGate, calibrationStats, checkQuestion, checkState, gateJevAction } from "./hygiene";
import { fetchTokenSafety } from "./jupiter";
import { labelMinuteSeries, labelTrades, labelUnsellable, type PricedFrom, type TradePrint, type UpsideLabel } from "./label";
import { assembleEval, type Assembly, type SignalView } from "./report";
import { fetchBarsBefore, fetchPath } from "./sources";
import { killSwitch } from "./threshold";

export const UPSIDE_KEY = "upside_60m";

export function upsideOpts() {
  const n = (k: string, d: number) => {
    const v = Number(process.env[k]);
    return Number.isFinite(v) && v > 0 ? v : d;
  };
  return {
    targetHit: n("UPSIDE_TARGET_HIT", 0.45),
    minPicks: Math.round(n("UPSIDE_MIN_PICKS", 20)),
    tradeSizeSol: n("UPSIDE_TRADE_SOL", 0.5),
    priorityFeeSol: Number(process.env.UPSIDE_PRIORITY_FEE_SOL ?? 0.001),
    feeBps: n("UPSIDE_FEE_BPS", 100),
  };
}

interface Row {
  mint: string;
  trigger: string;
  t0: number;
  launch_t: number | null;
  features: string | null;
  rules_score: number | null;
  dump_pctl: number | null;
  dump_gate: number | null;
  p_jev: number | null;
  latency_ms: number | null;
  depth_sol: number | null;
  depth_tokens: number | null;
  depth_t: number | null;
  real_sol: number | null;
  fill_price: number | null;
  cost_frac: number | null;
  priceable: number | null;
  y: number | null;
  outcome: string | null;
  time_to_hit_s: number | null;
  mfe: number | null;
  mae: number | null;
  end_multiple: number | null;
  priced_from: string | null;
  path_json: string | null;
  rules_selected: number | null;
  jev_selected: number | null;
  ca_json: string | null;
}

const SELECT = `select mint, trigger, t0, launch_t, features, rules_score, dump_pctl, dump_gate, p_jev, latency_ms,
  depth_sol, depth_tokens, depth_t, real_sol, fill_price, cost_frac, priceable, y, outcome, time_to_hit_s, mfe, mae,
  end_multiple, priced_from, path_json, rules_selected, jev_selected, ca_json from upside_signals`;

function rows(): Row[] {
  return db().prepare(SELECT).all() as unknown as Row[];
}

/** Record the signal. The first t0 for this mint and trigger is kept. */
export function noteUpsideSignal(mint: string, trigger: string, t0 = now()): void {
  try {
    const coin = db().prepare("select created_t from coins where mint = ?").get(mint) as { created_t: number | null } | undefined;
    db().prepare("insert or ignore into upside_signals (mint, trigger, t0, launch_t) values (?, ?, ?, ?)").run(mint, trigger, t0, coin?.created_t ?? null);
  } catch (e) {
    console.error(`upside shadow: ${(e as Error).message}`);
  }
}

/** Curve depth at the signal. Ignored if the read lands more than three minutes late. */
export async function captureDepth(mint: string, trigger: string, t0: number): Promise<void> {
  try {
    if (!mint.endsWith("pump")) return;
    const curve = await curveAddress(mint);
    const state = (await readCurves([curve])).get(curve);
    const seen = now();
    if (!state || state.complete || !(state.virtual_sol > 0) || seen - t0 > 180) return;
    db()
      .prepare("update upside_signals set depth_sol = ?, depth_tokens = ?, depth_t = ?, real_sol = ? where mint = ? and trigger = ? and depth_t is null")
      .run(state.virtual_sol, state.virtual_tokens, seen, state.real_sol, mint, trigger);
  } catch {
    /* a missed depth snapshot leaves the fill uncosted; it does not throw into hunt */
  }
}

export function captureUpside(mint: string, trigger: string, t0 = now()): void {
  noteUpsideSignal(mint, trigger, t0);
  void captureDepth(mint, trigger, t0);
}

interface Policy {
  rules_threshold: number | null;
  jev_threshold: number | null;
  confirmed: number;
  target_hit: number;
  min_picks: number;
  jev_calibrated: number;
}

function policy(): Policy | null {
  return (db().prepare("select * from upside_policy where id = 1").get() as Policy | undefined) ?? null;
}

function recentSelected(column: "rules_selected" | "jev_selected", beforeT: number): { y: 0 | 1 }[] {
  return db()
    .prepare(`select y from upside_signals where ${column} = 1 and y is not null and t0 < ? order by t0 desc limit 20`)
    .all(beforeT) as { y: 0 | 1 }[];
}

function jevIsCalibrated(beforeT: number): boolean {
  const pairs = db().prepare("select p_jev as p, y from upside_signals where p_jev is not null and y is not null and t0 < ?").all(beforeT) as { p: number; y: 0 | 1 }[];
  return calibrationAllowsGate(calibrationStats(pairs));
}

function writeIntents(mint: string, trigger: string, t0: number, rulesScore: number, dumpGate: boolean | null, pJev: number | null): { rules: number; jev: number } {
  const p = policy();
  const opts = upsideOpts();
  const targetHit = p?.target_hit ?? opts.targetHit;
  const open = !!p && p.confirmed === 1;
  const rulesSelected = open && p !== null && p.rules_threshold !== null && rulesScore >= p.rules_threshold && dumpGate !== false;
  const jevGate = gateJevAction(jevIsCalibrated(t0));
  const jevSelected = open && p !== null && jevGate.shadowTake && p.jev_threshold !== null && pJev !== null && pJev >= p.jev_threshold;
  const rulesPaused = killSwitch(recentSelected("rules_selected", t0), { targetHit }).paused;
  const jevPaused = killSwitch(recentSelected("jev_selected", t0), { targetHit }).paused;
  const rulesIntent = rulesSelected && !rulesPaused ? 1 : 0;
  const jevIntent = jevSelected && !jevPaused ? 1 : 0;
  db()
    .prepare("update upside_signals set rules_selected = ?, jev_selected = ?, rules_intent = ?, jev_intent = ? where mint = ? and trigger = ?")
    .run(rulesSelected ? 1 : 0, jevSelected ? 1 : 0, rulesIntent, jevIntent, mint, trigger);
  return { rules: rulesIntent, jev: jevIntent };
}

function depthOf(row: Row) {
  if (row.depth_sol === null || row.depth_tokens === null || row.depth_t === null) return null;
  if (row.depth_t < row.t0 - 5 || row.depth_t - row.t0 > 180) return null;
  if (!(row.depth_sol > 0) || !(row.depth_tokens > 0)) return null;
  return { sol: row.depth_sol, tokens: row.depth_tokens };
}

/** Fill features and scores for signals that do not have them yet. Shadow only. */
export async function enrichPending(log: (m: string) => void = console.log): Promise<{ enriched: number; skipped: number }> {
  const pending = rows().filter((r) => r.rules_score === null);
  let enriched = 0;
  for (const row of pending) {
    const t0 = row.t0;
    const started = Date.now();
    const note: string[] = [];
    const bars = await fetchBarsBefore(row.mint, t0);
    if (!bars.ok) note.push(bars.error ?? "bars unavailable");
    const early = await fetchPath(row.mint, t0 - 3600, t0);
    if (!early.ok) note.push(early.error ?? "flow unavailable");
    const flowTrades: FlowTrade[] = early.flow.filter((t) => t.t <= t0);
    const jup = await fetchTokenSafety(row.mint);
    if (jup.error) note.push(`jupiter: ${jup.error}`);
    if (jup.is_sus === null) note.push("jupiter isSus absent; using mint/freeze, top holders, rugcheck");
    const social = socialSourceFromEnv();
    let ca: ReturnType<typeof aggregateCa> | null = null;
    if (!social) note.push("no X source (set X_BEARER_TOKEN or DEXTER_X_POSTS_JSONL)");
    else {
      const posts = await social.posts(row.mint, t0);
      if (posts.length > 8) note.push(`ca posts capped at 8 of ${posts.length}`);
      const judged: { t: number; judgment: CaJudgment }[] = [];
      for (const post of posts.slice(0, 8)) {
        const judgment = await classifyPost(post, row.mint, async (state, questions) => {
          const bad = [...checkState(state), ...Object.entries(questions).flatMap(([k, q]) => checkQuestion(k, q))];
          if (bad.length) return null;
          return askJev(state, questions);
        });
        judged.push({ t: post.t, judgment });
      }
      ca = aggregateCa(judged, t0);
    }
    let dump = null;
    if (now() - t0 <= 15 * 60) {
      const loading = await loadingScore("", row.mint).catch(() => null);
      dump = loading ? dumpRead(loading.features) : null;
      if (!dump) note.push("dump score unavailable");
    } else note.push("dump score skipped (signal is no longer fresh)");
    const momentum = momentumFeatures(bars.bars, t0);
    const flow = early.ok ? flowFeatures(flowTrades, t0, row.real_sol) : null;
    const rules = rulesScore({
      momentum,
      flow,
      organicScore: jup.organic_score,
      isSus: jup.is_sus,
      mintDisabled: jup.mint_disabled,
      freezeDisabled: jup.freeze_disabled,
      topHoldersPct: jup.top_holders_pct,
      rugcheckNorm: jup.rugcheck_score_normalised,
      dump,
    });
    const features = { momentum, flow, jupiter: jup, ca, dump, rules };
    const state = { mint: row.mint, age_s: row.launch_t ? t0 - row.launch_t : null, features, dump_pctl: dump && !dump.imputed ? dump.pctl : null, rules_score: rules.score };
    const question = RUBRIC_V1.questions[UPSIDE_KEY];
    let pJev: number | null = null;
    let jevCost: number | null = null;
    const qErrors = question ? checkQuestion(UPSIDE_KEY, question) : ["missing upside question"];
    const sErrors = checkState(state);
    if (!qErrors.length && !sErrors.length && question) {
      const jev = await askJev(state, { [UPSIDE_KEY]: question });
      const noul = jev?.answers?.[UPSIDE_KEY]?.noul;
      pJev = typeof noul === "number" && Number.isFinite(noul) ? Math.min(1, Math.max(0, noul)) : null;
      jevCost = jev?.cost_usd ?? null;
      if (pJev === null) note.push(process.env.JEV_API_KEY ? "jev did not answer" : "JEV_API_KEY unset");
    } else note.push(...qErrors, ...sErrors);
    const latency = Date.now() - started;
    db()
      .prepare(
        `update upside_signals set features = ?, rules_score = ?, dump_pctl = ?, dump_gate = ?, p_jev = ?, jev_cost_usd = ?,
         latency_ms = ?, ca_json = ?, note = ? where mint = ? and trigger = ?`,
      )
      .run(
        JSON.stringify(features),
        rules.score,
        dump && !dump.imputed ? dump.pctl : null,
        rules.dump_gate === null ? null : rules.dump_gate ? 1 : 0,
        pJev,
        jevCost,
        latency,
        ca ? JSON.stringify(ca) : null,
        note.join("; ") || null,
        row.mint,
        row.trigger,
      );
    const intents = writeIntents(row.mint, row.trigger, t0, rules.score, rules.dump_gate, pJev);
    enriched++;
    log(`upside ${row.mint.slice(0, 6)} score ${rules.score.toFixed(3)} gate ${rules.dump_gate} p ${pJev ?? "-"} intent r${intents.rules}/j${intents.jev}${note.length ? ` (${note.join("; ")})` : ""}`);
  }
  return { enriched, skipped: rows().length - pending.length };
}

function rebuild(row: Row): UpsideLabel | null {
  if (row.y === null || row.end_multiple === null || !row.priced_from) return null;
  return {
    y: row.y === 1 ? 1 : 0,
    outcome: row.outcome === "up" || row.outcome === "down" || row.outcome === "flat" ? row.outcome : "flat",
    time_to_hit_s: row.time_to_hit_s,
    mfe: row.mfe ?? 0,
    mae: row.mae ?? 0,
    end_multiple: row.end_multiple,
    entry: row.fill_price && row.fill_price > 0 ? row.fill_price : 1,
    priced_from: row.priced_from as PricedFrom,
  };
}

export function toView(row: Row): SignalView {
  let trades: TradePrint[] = [];
  if (row.path_json) {
    try {
      trades = JSON.parse(row.path_json) as TradePrint[];
    } catch {
      trades = [];
    }
  }
  return {
    mint: row.mint,
    trigger: row.trigger,
    t0: row.t0,
    launchT: row.launch_t ?? row.t0,
    rulesScore: row.rules_score,
    dumpGate: row.dump_gate === null || row.dump_gate === undefined ? null : row.dump_gate === 1,
    pJev: row.p_jev,
    y: row.y === 0 || row.y === 1 ? row.y : null,
    endMultiple: row.end_multiple,
    costFrac: row.cost_frac,
    priceable: row.priceable === 1,
    latencyMs: row.latency_ms,
    label: rebuild(row),
    trades,
    depth: depthOf(row),
  };
}

/** Resolve every signal whose hour has elapsed and which has no label yet. */
export async function gradePending(log: (m: string) => void = console.log): Promise<{ graded: number; waiting: number; retry: number }> {
  const opts = upsideOpts();
  let graded = 0;
  let waiting = 0;
  let retry = 0;
  for (const row of rows()) {
    if (row.y !== null) continue;
    if (now() < row.t0 + 3600) {
      waiting++;
      continue;
    }
    const path = await fetchPath(row.mint, row.t0, row.t0 + 3600);
    if (!path.ok) {
      retry++;
      log(`upside grade retry ${row.mint.slice(0, 6)}: ${path.error}`);
      continue;
    }
    const depth = depthOf(row);
    const quote = quoteFill({ signalT: row.t0, delayS: 0, trades: path.trades, depth, tradeSizeSol: opts.tradeSizeSol, feeBps: opts.feeBps, priorityFeeSol: opts.priorityFeeSol });
    let label: UpsideLabel | null = null;
    if (path.rugged) label = labelUnsellable(quote.fill_price, "rugged");
    else if (quote.fill_price && quote.fill_t !== null) {
      label = labelTrades(path.trades, quote.fill_t, quote.fill_price, row.t0 + 3600 - quote.fill_t);
      if (!label && path.bars.length) label = labelMinuteSeries(path.bars.map((b) => ({ t: b.t + 60, price: b.c })), quote.fill_t, quote.fill_price, "minute_close", row.t0 + 3600 - quote.fill_t);
      // The fill itself printed and nothing after it moved. That is a flat hour, not a missing coin.
      if (!label) label = { y: 0, outcome: "flat", time_to_hit_s: null, mfe: 0, mae: 0, end_multiple: 1, entry: quote.fill_price, priced_from: path.source === "pump" ? "minute_close" : path.trades.length ? "trades" : "minute_close" };
      if (path.source === "pump" && label.priced_from === "trades") label = { ...label, priced_from: "minute_close" };
    } else if (path.bars.length) {
      const entryBar = path.bars.find((b) => b.t > row.t0);
      if (entryBar) label = labelMinuteSeries(path.bars.map((b) => ({ t: b.t + 60, price: b.c })), row.t0, entryBar.c, "minute_close");
    }
    if (!label && path.error) {
      retry++;
      log(`upside grade retry ${row.mint.slice(0, 6)}: ${path.error}`);
      continue;
    }
    if (!label) label = labelUnsellable(quote.fill_price, "no_prints");
    const priceable = quote.priceable ? 1 : 0;
    db()
      .prepare(
        `update upside_signals set fill_price = ?, fill_t = ?, cost_frac = ?, priceable = ?, y = ?, outcome = ?, time_to_hit_s = ?,
         mfe = ?, mae = ?, end_multiple = ?, priced_from = ?, path_json = ?, resolved_t = ? where mint = ? and trigger = ?`,
      )
      .run(
        quote.fill_price,
        quote.fill_t,
        quote.cost_frac,
        priceable,
        label.y,
        label.outcome,
        label.time_to_hit_s,
        label.mfe,
        label.mae,
        label.end_multiple,
        label.priced_from,
        JSON.stringify(path.trades.slice(0, 3000)),
        now(),
        row.mint,
        row.trigger,
      );
    graded++;
    log(`upside grade ${row.mint.slice(0, 6)} ${label.priced_from} y=${label.y} end ${label.end_multiple.toFixed(3)} priceable ${priceable}`);
  }
  return { graded, waiting, retry };
}

export function loadAssembly(opts?: { targetHit?: number; minPicks?: number; primary?: "jev" | "rules"; bootstrap?: number }): Assembly {
  const o = upsideOpts();
  return assembleEval(rows().map(toView), {
    targetHit: opts?.targetHit ?? o.targetHit,
    minPicks: opts?.minPicks ?? o.minPicks,
    primary: opts?.primary,
    bootstrap: opts?.bootstrap,
  });
}

/** Pick thresholds on validation and keep them only when the test slice confirms. */
export function trainPolicy(log: (m: string) => void = console.log): Assembly {
  const asm = loadAssembly();
  const o = upsideOpts();
  const rulesThreshold = asm.rules.confirmed ? asm.rules.threshold : null;
  const jevThreshold = asm.jev.confirmed && asm.jevCalibrated ? asm.jev.threshold : null;
  const confirmed = rulesThreshold !== null || jevThreshold !== null ? 1 : 0;
  const detail = JSON.stringify({
    rules: asm.rules,
    jev: asm.jev,
    jevCalibrated: asm.jevCalibrated,
    jevStatus: asm.jevStatus,
    verdict: asm.report.verdict,
  });
  db()
    .prepare(
      `insert into upside_policy (id, rules_threshold, jev_threshold, confirmed, target_hit, min_picks, jev_calibrated, updated_t, detail)
       values (1, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set rules_threshold = excluded.rules_threshold, jev_threshold = excluded.jev_threshold,
         confirmed = excluded.confirmed, target_hit = excluded.target_hit, min_picks = excluded.min_picks,
         jev_calibrated = excluded.jev_calibrated, updated_t = excluded.updated_t, detail = excluded.detail`,
    )
    .run(rulesThreshold, jevThreshold, confirmed, o.targetHit, o.minPicks, asm.jevCalibrated ? 1 : 0, now(), detail);
  log(`upside train confirmed=${confirmed} rules ${rulesThreshold ?? "-"} jev ${asm.jevStatus === "missing" ? "MISSING" : jevThreshold ?? "-"} verdict ${asm.report.verdict}`);
  return asm;
}

export function formatAssembly(asm: Assembly): string {
  const r = asm.report;
  const line = (name: "rules" | "jev" | "hold", p = r.policies[name]) =>
    `${name.padEnd(5)} per-candidate ${p.perCandidateMean.toFixed(4)}  per-trade ${p.perTradeMean === null ? "-" : p.perTradeMean.toFixed(4)}  take ${(p.takeRate * 100).toFixed(1)}%  cost ${p.meanCost === null ? "-" : p.meanCost.toFixed(4)}  latency ${p.meanLatencyMs === null ? "-" : Math.round(p.meanLatencyMs) + "ms"}  brier ${p.brier === null ? "-" : p.brier.toFixed(3)}  auc ${p.auc === null ? "-" : p.auc.toFixed(3)}  median end ${p.medianEndMultiple === null ? "-" : p.medianEndMultiple.toFixed(3)}`;
  const cis = Object.entries(r.vs)
    .map(([k, v]) => `${k} mean ${v.mean.toFixed(4)} CI [${v.lo.toFixed(4)}, ${v.hi.toFixed(4)}]`)
    .join("  ");
  const freeze = (name: string, f: Assembly["rules"]) =>
    `${name} threshold ${f.threshold ?? "-"} val-hit ${f.choice ? (f.choice.hitRate * 100).toFixed(1) + "%" : "-"} test-hit ${f.testHitRate === null ? "-" : (f.testHitRate * 100).toFixed(1) + "%"} picks ${f.testPicks} confirmed ${f.confirmed}`;
  const delays = asm.sweep.map((s) => `  ${s.delay_s}s priceable ${(s.priceable_share * 100).toFixed(0)}% costed ${(s.costed_share * 100).toFixed(0)}% per-candidate ${s.per_candidate_mean.toFixed(4)} takes ${s.takes}`).join("\n");
  const jevLine = asm.jevStatus === "missing"
    ? "jev   MISSING — no Jev answers on this set; the arm is not scored and is not a baseline"
    : line("jev");
  return [
    `upside ${r.primary} ${r.verdict}  test ${asm.nTest} (train ${asm.nTrain} / val ${asm.nVal})  priceable ${(asm.priceableShare * 100).toFixed(1)}%  jev ${asm.jevStatus}`,
    freeze("rules", asm.rules),
    asm.jevStatus === "missing" ? "jev   MISSING — threshold not fit" : freeze("jev", asm.jev),
    line("rules"),
    jevLine,
    line("hold"),
    `CI vs baselines: ${cis || "-"}`,
    `delay sweep (primary selected, before the fill):\n${delays}`,
  ].join("\n");
}
