import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Zone analysis: quiet-then-pump vs quiet-then-nothing. Each row is one zone (lab/zonefeatures.ts).
 *
 *   per feature   AUC (chance a pre-pump zone scores higher than a control) with a 95% bootstrap interval.
 *   repeat        zone_repeat_loaders: this zone's top net buyers who were ALSO top net buyers in a pre-pump
 *                 zone of a DIFFERENT coin. Leave-one-coin-out by construction (the coin's own zones never count).
 *   combined      L2 logistic, cross-validated with whole COINS held out (grouped folds): zones of one coin share
 *                 wallets and market, so random folds would leak the answer between train and test.
 *   pass          out-of-sample AUC whose 90% bootstrap interval stays above 0.60, on ≥ 15 pre-pump zones.
 *                 (Pre-pump vs control proportions are set by our sampling, so AUC, not lift, is the honest score.)
 *
 * Writes data/lab/summary.json in the shape lab/review.ts gives Jev.
 */
interface ZRow {
  key: string;
  mint: string;
  kind: "pre_pump" | "control";
  pump_x?: number;
  features: Record<string, unknown> & { top_net_buyers?: [string, number][] };
}

const LAB = path.join(process.cwd(), "data", "lab");
const rows = new Map<string, ZRow>();
for (const l of readFileSync(path.join(LAB, "zone_features.jsonl"), "utf8").trim().split("\n").filter(Boolean)) {
  const r = JSON.parse(l) as ZRow;
  rows.set(r.key, r);
}
const all = [...rows.values()];

// Repeat loaders, leave-one-coin-out.
const preBuyers = new Map<string, Set<string>>(); // wallet → coins where it was a top net buyer in a pre-pump zone
for (const r of all)
  if (r.kind === "pre_pump") for (const [w] of r.features.top_net_buyers ?? []) preBuyers.set(w, new Set([...(preBuyers.get(w) ?? []), r.mint]));
for (const r of all) {
  const ws = (r.features.top_net_buyers ?? []).map(([w]) => w);
  r.features.zone_repeat_loaders = ws.filter((w) => [...(preBuyers.get(w) ?? [])].some((m) => m !== r.mint)).length;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "boolean" ? (v ? 1 : 0) : null);
const featNames = [...new Set(all.flatMap((r) => Object.keys(r.features)))].filter((k) => k !== "top_net_buyers" && all.some((r) => num(r.features[k]) !== null)).sort();

let seed = 7;
const rand = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const auc = (p: number[], n: number[]) => {
  let s = 0;
  for (const a of p) for (const b of n) s += a > b ? 1 : a === b ? 0.5 : 0;
  return s / (p.length * n.length);
};
const boot = (p: number[], n: number[], B = 400): [number, number] => {
  const v: number[] = [];
  for (let b = 0; b < B; b++) v.push(auc(p.map(() => p[Math.floor(rand() * p.length)]), n.map(() => n[Math.floor(rand() * n.length)])));
  v.sort((a, c) => a - c);
  return [v[Math.floor(B * 0.025)], v[Math.floor(B * 0.975)]];
};
const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)];

function groupedCv(set: ZRow[], feats: string[], y: number[], folds = 5, repeats = 5) {
  const X = set.map((r) => feats.map((f) => num(r.features[f])));
  const coins = [...new Set(set.map((r) => r.mint))];
  const oofSum = new Array(set.length).fill(0);
  const aucs: number[] = [];
  for (let rep = 0; rep < repeats; rep++) {
    const order = [...coins].sort(() => rand() - 0.5);
    const foldOf = new Map(order.map((m, i) => [m, i % folds]));
    const pred = new Array(set.length).fill(0);
    for (let k = 0; k < folds; k++) {
      const train = set.map((_, i) => i).filter((i) => foldOf.get(set[i].mint) !== k);
      const test = set.map((_, i) => i).filter((i) => foldOf.get(set[i].mint) === k);
      if (!test.length || !train.length) continue;
      const mu = feats.map((_, j) => {
        const v = train.map((i) => X[i][j]).filter((x): x is number => x !== null);
        return v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0;
      });
      const sd = feats.map((_, j) => {
        const v = train.map((i) => X[i][j]).filter((x): x is number => x !== null);
        return Math.sqrt(v.reduce((s, x) => s + (x - mu[j]) ** 2, 0) / Math.max(1, v.length)) || 1;
      });
      const z = (i: number) => X[i].map((x, j) => ((x ?? mu[j]) - mu[j]) / sd[j]);
      const w = new Array(feats.length).fill(0);
      let b = 0;
      for (let it = 0; it < 400; it++) {
        const gw = new Array(feats.length).fill(0);
        let gb = 0;
        for (const i of train) {
          const zi = z(i);
          const e = 1 / (1 + Math.exp(-(b + zi.reduce((s, x, j) => s + x * w[j], 0)))) - y[i];
          zi.forEach((x, j) => (gw[j] += e * x));
          gb += e;
        }
        for (let j = 0; j < w.length; j++) w[j] -= 0.1 * (gw[j] / train.length + 0.1 * w[j]);
        b -= 0.1 * (gb / train.length);
      }
      for (const i of test) pred[i] = b + z(i).reduce((s, x, j) => s + x * w[j], 0);
    }
    aucs.push(auc(pred.filter((_, i) => y[i] === 1), pred.filter((_, i) => y[i] === 0)));
    pred.forEach((p, i) => (oofSum[i] += p));
  }
  const oof = oofSum.map((v) => v / repeats);
  const bs: number[] = [];
  for (let b = 0; b < 400; b++) {
    const idx = set.map(() => Math.floor(rand() * set.length));
    const p = idx.filter((i) => y[i] === 1).map((i) => oof[i]);
    const n = idx.filter((i) => y[i] === 0).map((i) => oof[i]);
    if (p.length && n.length) bs.push(auc(p, n));
  }
  bs.sort((a, c) => a - c);
  return { auc: aucs.reduce((s, a) => s + a, 0) / aucs.length, ci90: [bs[Math.floor(bs.length * 0.05)], bs[Math.floor(bs.length * 0.95)]] as [number, number] };
}

const out: string[] = [];
const say = (s = "") => (out.push(s), console.log(s));
const summary: { generated_t: number; coins: number; study: string; contrasts: unknown[]; quality: Record<string, number> } = {
  generated_t: Math.floor(Date.now() / 1000),
  coins: new Set(all.map((r) => r.mint)).size,
  study: "accumulation zones: 6h sideways windows followed by a pump (pre_pump) vs followed by nothing (control), Solana coins ≥2d old from GMGN trending",
  contrasts: [],
  quality: {
    zones: all.length,
    truncated_zones: all.filter((r) => r.features.z_truncated === true).length,
    zones_without_trades: all.filter((r) => (num(r.features.z_txs) ?? 0) === 0).length,
    karma_graded_buyers_total: all.reduce((s, r) => s + (num(r.features.w_karma_graded) ?? 0), 0),
  },
};

say(`# Dexter lab: accumulation zones before pumps`);
say(`${all.length} zones from ${summary.coins} coins · generated ${new Date().toISOString()}`);
for (const bar of [2, 3]) {
  const set = all.filter((r) => r.kind === "control" || (r.pump_x ?? 0) >= bar);
  const y = set.map((r) => (r.kind === "pre_pump" ? 1 : 0));
  const nP = y.filter(Boolean).length;
  say(`\n## pump ≥ ${bar}x in 6h: ${nP} pre-pump zones (${new Set(set.filter((r) => r.kind === "pre_pump").map((r) => r.mint)).size} coins) vs ${set.length - nP} controls`);
  if (nP < 8) {
    say("too few pre-pump zones to say anything");
    summary.contrasts.push({ name: `zones-${bar}x`, n: set.length, pre_pump: nP, controls: set.length - nP, analysed: false });
    continue;
  }
  const res = featNames
    .map((f) => {
      const p = set.filter((r) => r.kind === "pre_pump").map((r) => num(r.features[f])).filter((x): x is number => x !== null);
      const n = set.filter((r) => r.kind === "control").map((r) => num(r.features[f])).filter((x): x is number => x !== null);
      if (p.length < 5 || n.length < 5) return null;
      const a = auc(p, n);
      const [lo, hi] = boot(p, n);
      return { f, a, lo, hi, mp: median(p), mn: median(n), n: p.length + n.length };
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .sort((x, z) => Math.abs(z.a - 0.5) - Math.abs(x.a - 0.5));
  say(`\nfeature                         AUC   95% CI        pre-pump median   control median   n`);
  for (const r of res.slice(0, 22))
    say(`${r.f.padEnd(30)} ${r.a.toFixed(2)}${r.lo > 0.5 || r.hi < 0.5 ? " *" : "  "} [${r.lo.toFixed(2)}, ${r.hi.toFixed(2)}]   ${String(+r.mp.toFixed(3)).padStart(14)}   ${String(+r.mn.toFixed(3)).padStart(13)}   ${r.n}`);
  say(`(* = interval excludes 0.5; expect ~${Math.round(res.length * 0.05)} of ${res.length} by chance)`);
  const pick = res.filter((r) => r.lo > 0.5 || r.hi < 0.5).slice(0, 8).map((r) => r.f);
  const feats = pick.length >= 2 ? pick : res.slice(0, 6).map((r) => r.f);
  const cv = groupedCv(set, feats, y);
  const pass = nP >= 15 && cv.ci90[0] > 0.6;
  say(`combined (${feats.join(", ")}): out-of-sample AUC ${cv.auc.toFixed(2)}, 90% CI [${cv.ci90[0].toFixed(2)}, ${cv.ci90[1].toFixed(2)}], coins held out together → ${pass ? "PASS" : "not yet"}`);
  summary.contrasts.push({
    name: `zones-${bar}x`,
    note: `6h quiet zone followed by ≥${bar}x within 6h, vs quiet zone followed by < 1.3x`,
    n: set.length,
    pre_pump: nP,
    controls: set.length - nP,
    analysed: true,
    features_tested: res.length,
    expected_false_positives: Math.round(res.length * 0.05),
    top_features: res.slice(0, 12).map((r) => ({ feature: r.f, auc: +r.a.toFixed(3), ci_low: +r.lo.toFixed(3), ci_high: +r.hi.toFixed(3), interval_excludes_coin_flip: r.lo > 0.5 || r.hi < 0.5, pre_pump_median: +r.mp.toFixed(4), control_median: +r.mn.toFixed(4) })),
    combined_model: { features: feats, out_of_sample_auc: +cv.auc.toFixed(3), auc_ci90: cv.ci90.map((x) => +x.toFixed(3)), validation: "grouped by coin" },
    pass_test: { rule: "≥15 pre-pump zones AND grouped-CV AUC 90% CI lower bound > 0.60", pass },
  });
}
writeFileSync(path.join(LAB, "zones_report.md"), out.join("\n") + "\n");
writeFileSync(path.join(LAB, "summary.json"), JSON.stringify(summary, null, 2));
