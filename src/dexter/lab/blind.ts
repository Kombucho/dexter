import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { series, tradeZone, type Trade } from "./backtest";
import { zoneFeatures } from "./zonefeatures";
import { socialFeatures } from "./social";
import type { Zone } from "./zones";
import { readdirSync } from "node:fs";

/**
 * THE BLIND TEST: would Dexter have found the pre-pump zones without knowing the outcome, and what would it
 * have earned trading its own flags, wrong ones included?
 *
 * Population: the GeckoTerminal-verified pre-pump zones + a uniform random sample of ALL sideways 6h windows on
 * the same coins (whatever came next). Every label is re-read from GeckoTerminal (best close in the next 6h
 * ÷ close at window end ≥ 3x), because GMGN's candles print phantom pumps.
 *
 * Blindness: features use only the 6h window (pool trades, who absorbed, Karma), and the model is fitted with
 * whole COINS held out, so every window is scored by a model that never saw its coin or outcome.
 *
 * Real-world odds: the sample over-represents pumps (~25 in ~440 vs ~0.5% of 61k windows in the population).
 * Every window is reweighted to its population share before precision and P&L are computed, otherwise the
 * model would look ~10x better than it would be live.
 */
const LAB = path.join(process.cwd(), "data", "lab");
const FEAT = path.join(LAB, process.env.BLIND_FEATURES ?? "blind3_features.jsonl");
const PUMP_X = 3;

type W = Zone & { key: string; source: "verified_pump" | "window"; label?: number; fwd_gt?: number | null };

async function gtForward(mint: string, zoneTo: number): Promise<number | null> {
  const cs = await series(mint, zoneTo - 3600, zoneTo + 6 * 3600);
  const at = cs.filter((k) => k.t < zoneTo).at(-1);
  const after = cs.filter((k) => k.t >= zoneTo && k.t < zoneTo + 6 * 3600);
  if (!at || !after.length) return null;
  return Math.max(...after.map((k) => k.c)) / at.c;
}

/** Population from the 30-day scale-up (lab/gtzones.ts): on-chain-confirmed pumps + a random sample of all quiet
 *  windows (hourly grid). Unconfirmed / can't-tell pumps are left out entirely, never labelled either way. */
const SAMPLE_WINDOWS = Number(process.env.BLIND_WINDOWS ?? 500);
function population(): { rows: W[]; totalWindows: number; estPumpWindows: number } {
  const coins = readFileSync(path.join(LAB, "gt_zones.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const pumps: W[] = [];
  const windows: W[] = [];
  let total = 0;
  let pumpWins = 0;
  for (const c of coins) {
    total += c.windows;
    pumpWins += c.windows_before_pump;
    for (const e of c.events)
      if (e.verified)
        pumps.push({ mint: c.mint, kind: "pre_pump", zone_from: e.zone_from, zone_to: e.zone_to, onset_t: e.onset_t, peak_t: e.peak_t, pump_x: e.pump_x, next_x: e.pump_x, zone_range_x: e.zone_range_x, zone_usd: e.zone_usd, mcap_at_zone_end: 0, age_h_at_zone_end: 0, key: `P:${c.mint}:${e.zone_from}`, source: "verified_pump" });
    for (const w of c.sample) windows.push({ mint: c.mint, kind: "control", zone_from: w.zone_from, zone_to: w.zone_to, next_x: w.fwd_x, zone_range_x: 0, zone_usd: 0, mcap_at_zone_end: 0, age_h_at_zone_end: 0, key: `W:${c.mint}:${w.zone_from}`, source: "window", fwd_gt: w.fwd_x });
  }
  // Seeded shuffle, then keep SAMPLE_WINDOWS.
  let r = 99;
  const rnd = () => ((r = (r * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const sample = windows.sort(() => rnd() - 0.5).slice(0, SAMPLE_WINDOWS);
  // Confirmed share of detected pumps scales the candle-based pump-window count to a confirmed one.
  const detected = coins.reduce((s: number, c: { events: unknown[] }) => s + c.events.length, 0);
  return { rows: [...pumps, ...sample], totalWindows: total, estPumpWindows: Math.round(pumpWins * (pumps.length / Math.max(1, detected))) };
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "boolean" ? (v ? 1 : 0) : null);
let seed = 11;
const rand = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);

function groupedOof(rows: { mint: string; f: Record<string, unknown>; y: number }[], feats: string[], folds = 5, repeats = 5): number[] {
  const X = rows.map((r) => feats.map((k) => num(r.f[k])));
  const coins = [...new Set(rows.map((r) => r.mint))];
  const sum = new Array(rows.length).fill(0);
  for (let rep = 0; rep < repeats; rep++) {
    const foldOf = new Map([...coins].sort(() => rand() - 0.5).map((m, i) => [m, i % folds]));
    for (let k = 0; k < folds; k++) {
      const tr = rows.map((_, i) => i).filter((i) => foldOf.get(rows[i].mint) !== k);
      const te = rows.map((_, i) => i).filter((i) => foldOf.get(rows[i].mint) === k);
      if (!te.length || !tr.some((i) => rows[i].y === 1)) continue;
      const mu = feats.map((_, j) => {
        const v = tr.map((i) => X[i][j]).filter((x): x is number => x !== null);
        return v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0;
      });
      const sd = feats.map((_, j) => {
        const v = tr.map((i) => X[i][j]).filter((x): x is number => x !== null);
        return Math.sqrt(v.reduce((s, x) => s + (x - mu[j]) ** 2, 0) / Math.max(1, v.length)) || 1;
      });
      const z = (i: number) => X[i].map((x, j) => ((x ?? mu[j]) - mu[j]) / sd[j]);
      // Class-balanced weights inside training so 25 pumps aren't drowned by 400 windows.
      const pos = tr.filter((i) => rows[i].y === 1).length;
      const wPos = (tr.length - pos) / Math.max(1, pos);
      const w = new Array(feats.length).fill(0);
      let b = 0;
      for (let it = 0; it < 500; it++) {
        const gw = new Array(feats.length).fill(0);
        let gb = 0;
        let wsum = 0;
        for (const i of tr) {
          const zi = z(i);
          const cw = rows[i].y === 1 ? wPos : 1;
          const e = (1 / (1 + Math.exp(-(b + zi.reduce((s, x, j) => s + x * w[j], 0)))) - rows[i].y) * cw;
          zi.forEach((x, j) => (gw[j] += e * x));
          gb += e;
          wsum += cw;
        }
        for (let j = 0; j < w.length; j++) w[j] -= 0.1 * (gw[j] / wsum + 0.05 * w[j]);
        b -= 0.1 * (gb / wsum);
      }
      for (const i of te) sum[i] += b + z(i).reduce((s, x, j) => s + x * w[j], 0);
    }
  }
  return sum.map((s) => s / repeats);
}

async function main() {
  const { rows, totalWindows, estPumpWindows } = population();
  const done = new Map<string, { f: Record<string, unknown>; fwd: number | null }>();
  if (existsSync(FEAT)) for (const l of readFileSync(FEAT, "utf8").trim().split("\n").filter(Boolean)) {
    const j = JSON.parse(l);
    done.set(j.key, { f: j.features, fwd: j.fwd_gt });
  }
  console.log(`blind population: ${rows.filter((r) => r.source === "verified_pump").length} verified pumps + ${rows.filter((r) => r.source === "window").length} random quiet windows · universe ${totalWindows} windows, ~${estPumpWindows} before a real ≥3x`);
  let i = 0;
  for (const r of rows) {
    i++;
    if (done.has(r.key)) continue;
    try {
      const [f, fwd] = await Promise.all([zoneFeatures(r), Promise.resolve(r.source === "window" ? (r.fwd_gt ?? null) : (r.pump_x ?? null))]);
      appendFileSync(FEAT, JSON.stringify({ key: r.key, mint: r.mint, source: r.source, fwd_gt: fwd, features: f }) + "\n");
      done.set(r.key, { f, fwd });
      if (i % 20 === 0) console.log(`  features ${i}/${rows.length}`);
    } catch (e) {
      console.log(`  ${r.key.slice(0, 14)} skipped: ${(e as Error).message.slice(0, 80)}`);
    }
  }

  // Labels: verified pumps are 1; a random window is 1 only if GeckoTerminal shows ≥3x after it.
  const data = rows
    .filter((r) => done.has(r.key))
    .map((r) => {
      const d = done.get(r.key)!;
      const y = r.source === "verified_pump" ? 1 : (d.fwd ?? 0) >= PUMP_X ? 1 : 0;
      return { r, mint: r.mint, f: d.f, y, fwd: d.fwd };
    })
    // A random window whose forward path GeckoTerminal couldn't read has no label: leave it out.
    .filter((d) => d.r.source === "verified_pump" || d.fwd !== null);
  // ATTENTION (round 4b): Karma's tracked callers (validation/*.json, timestamped calls, grades). Only calls made
  // BEFORE the zone ended count. Zones ending after Karma's last recorded call have no coverage → null, not 0.
  // Caveat kept in the report: Karma's caller list was partly harvested from pump.fun top earners, so callers of
  // these pumps may be over-represented (selection on outcome).
  const kCalls = new Map<string, { t: number; grade: string | null; karma: number | null }[]>();
  let kLast = 0;
  try {
    const dir = path.join(process.env.HOME ?? "", "Desktop", "03_Code", "Karma", "validation");
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const j = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
        for (const c of j.tokens ?? [])
          if (c.mint && c.entry_time) {
            kCalls.set(c.mint, [...(kCalls.get(c.mint) ?? []), { t: c.entry_time, grade: j.trust?.grade ?? null, karma: j.trust?.karma ?? null }]);
            kLast = Math.max(kLast, c.entry_time);
          }
      } catch {}
    }
  } catch {}
  for (const d of data) {
    const zoneTo = d.r.zone_to;
    if (!kLast || zoneTo > kLast) {
      for (const k of ["k_calls_24h", "k_calls_72h", "k_good_72h", "k_bad_72h"]) d.f[k] = null;
      continue;
    }
    const cs = (kCalls.get(d.mint) ?? []).filter((c) => c.t < zoneTo);
    const within = (h: number) => cs.filter((c) => c.t >= zoneTo - h * 3600);
    d.f.k_calls_24h = within(24).length;
    d.f.k_calls_72h = within(72).length;
    d.f.k_good_72h = within(72).filter((c) => c.grade && ["S", "A", "B"].includes(c.grade)).length;
    d.f.k_bad_72h = within(72).filter((c) => c.grade && ["D", "F"].includes(c.grade)).length;
  }
  // SOCIAL LAYER (round 4c): every pump.fun callout on the coin before the zone ended (lab/social.ts).
  for (const d of data) Object.assign(d.f, socialFeatures(d.mint, d.r.zone_to));
  console.log(`Karma callouts: ${[...kCalls.values()].reduce((s, v) => s + v.length, 0)} calls, coverage until ${new Date(kLast * 1000).toISOString().slice(0, 10)}; zones covered ${data.filter((d) => d.f.k_calls_24h !== null).length}/${data.length}`);

  // Repeat loaders, leave-one-coin-out: top net buyers who were top net buyers before a pump on ANOTHER coin.
  const pumpBuyers = new Map<string, Set<string>>();
  for (const d of data) if (d.y === 1) for (const [w] of (d.f.top_net_buyers as [string, number][]) ?? []) pumpBuyers.set(w, new Set([...(pumpBuyers.get(w) ?? []), d.mint]));
  for (const d of data) d.f.zone_repeat_loaders = ((d.f.top_net_buyers as [string, number][]) ?? []).filter(([w]) => [...(pumpBuyers.get(w) ?? [])].some((m) => m !== d.mint)).length;

  // LEAK GUARD. Only features measured the same way for every row may enter:
  //   z_range_x / z_mcap / z_age_h were copied from zone metadata, which exists for pump rows and was a 0
  //   placeholder for random windows: z_range_x alone scored AUC 0.96 in the first blind run (bookkeeping, not
  //   market behaviour). zone_repeat_loaders counts pumps on other coins INCLUDING test-fold coins and later
  //   times, so it can see test labels; it returns only when computed from earlier, training-fold pumps.
  const LEAKY = new Set(["top_net_buyers", "z_mcap", "z_age_h", "z_range_x", "z_volume_per_move", "zone_repeat_loaders"]);
  const feats = [...new Set(data.flatMap((d) => Object.keys(d.f)))].filter((k) => !LEAKY.has(k) && (k.startsWith("k_") || k.startsWith("s_") || data.filter((d) => num(d.f[k]) !== null).length >= data.length * 0.7));
  console.log(`features used: ${feats.join(", ")}`);
  const oof = groupedOof(data, feats);

  // Population weights: pumps stand for ~estPumpWindows, random non-pumps for the rest of the universe.
  const nPumpS = data.filter((d) => d.y === 1).length;
  const nNonS = data.length - nPumpS;
  const wPump = estPumpWindows / Math.max(1, nPumpS);
  const wNon = (totalWindows - estPumpWindows) / Math.max(1, nNonS);
  const weight = (y: number) => (y === 1 ? wPump : wNon);

  const out: string[] = [];
  const say = (s: string) => (out.push(s), console.log(s));
  say(`# Blind test: find pre-pump zones without the outcome, then trade the flags`);
  say(`${data.length} windows scored out-of-sample (coins held out) · ${nPumpS} pumps · features: ${feats.length}`);
  say(`population base rate: ${((estPumpWindows / totalWindows) * 100).toFixed(2)}% of quiet windows precede a real ≥3x`);

  // Weighted AUC.
  let num_ = 0;
  let den = 0;
  for (const a of data) if (a.y === 1) for (const b of data) if (b.y === 0) {
    const w = weight(1) * weight(0);
    den += w;
    num_ += w * (oof[data.indexOf(a)] > oof[data.indexOf(b)] ? 1 : oof[data.indexOf(a)] === oof[data.indexOf(b)] ? 0.5 : 0);
  }
  say(`out-of-sample AUC: ${(num_ / den).toFixed(3)} (0.5 = coin flip)`);

  // Trade the flags at several thresholds (by weighted population quantile of the score).
  const order = data.map((_, i) => i).sort((a, b) => oof[b] - oof[a]);
  const totalW = data.reduce((s, d) => s + weight(d.y), 0);
  const trades = new Map<number, Trade>();
  const tradeOf = async (i: number) => {
    if (!trades.has(i)) trades.set(i, await tradeZone(data[i].r.mint, data[i].r.zone_from, data[i].r.zone_to).catch(() => ({ filled: false })));
    return trades.get(i)!;
  };
  const results: Record<string, unknown>[] = [];
  for (const topFrac of [0.2, 0.1, 0.05, 0.02]) {
    let acc = 0;
    const flagged: number[] = [];
    for (const i of order) {
      if (acc >= topFrac * totalW) break;
      acc += weight(data[i].y);
      flagged.push(i);
    }
    const wF = flagged.reduce((s, i) => s + weight(data[i].y), 0);
    const prec = flagged.reduce((s, i) => s + weight(data[i].y) * data[i].y, 0) / wF;
    const recall = flagged.filter((i) => data[i].y === 1).length / nPumpS;
    let pw = 0;
    let pnl = 0;
    let fills = 0;
    for (const i of flagged) {
      const t = await tradeOf(i);
      if (!t.filled) continue;
      fills++;
      pw += weight(data[i].y);
      pnl += weight(data[i].y) * (t.pnl ?? 0);
    }
    const mean = pw ? pnl / pw : null;
    say(`flag top ${(topFrac * 100).toFixed(0)}%: precision ${(prec * 100).toFixed(2)}% (base ${((estPumpWindows / totalWindows) * 100).toFixed(2)}% → lift ${(prec / (estPumpWindows / totalWindows)).toFixed(1)}x) · catches ${(recall * 100).toFixed(0)}% of pumps · channel-rule P&L per trade ${mean === null ? "?" : (mean * 100).toFixed(1) + "%"} after costs (${fills} fills)`);
    results.push({ top_frac: topFrac, precision: +prec.toFixed(4), lift: +(prec / (estPumpWindows / totalWindows)).toFixed(2), recall: +recall.toFixed(3), pnl_per_trade: mean === null ? null : +mean.toFixed(4), fills });
  }
  // Baseline: trade every quiet window (no model).
  let bw = 0;
  let bp = 0;
  for (let i = 0; i < data.length; i += Math.max(1, Math.floor(data.length / 120))) {
    const t = await tradeOf(i);
    if (!t.filled) continue;
    bw += weight(data[i].y);
    bp += weight(data[i].y) * (t.pnl ?? 0);
  }
  say(`baseline, no model (trade every quiet window): P&L per trade ${bw ? ((bp / bw) * 100).toFixed(1) + "%" : "?"} after costs`);
  writeFileSync(path.join(LAB, "blind_report.md"), out.join("\n") + "\n");
  writeFileSync(
    path.join(LAB, "summary.json"),
    JSON.stringify(
      {
        generated_t: Math.floor(Date.now() / 1000),
        study: "BLIND test: model scores 6h quiet windows without the outcome (coins held out), flags top-k, trades Pedro's channel rule (entry ≤ floor+20%, trailing 30%, hard −35%, 3% costs) on GeckoTerminal paths; population-weighted to real odds",
        coins: new Set(data.map((d) => d.mint)).size,
        contrasts: [
          {
            name: "blind",
            n: data.length,
            pumps: nPumpS,
            base_rate: +(estPumpWindows / totalWindows).toFixed(4),
            out_of_sample_auc: +(num_ / den).toFixed(3),
            thresholds: results,
            baseline_pnl_every_window: bw ? +(bp / bw).toFixed(4) : null,
            analysed: true,
            pass_test: { rule: "a threshold with P&L per trade > 0 after costs AND lift ≥ 3x", pass: results.some((r) => (r.pnl_per_trade as number) > 0 && (r.lift as number) >= 3) },
          },
        ],
        quality: { verified_pumps: nPumpS, gmgn_phantom_rate: 22 / 47, windows_scored: data.length },
      },
      null,
      2,
    ),
  );
}

if (process.argv[1]?.endsWith("blind.ts")) main();
