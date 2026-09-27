import { writeFileSync } from "node:fs";
import path from "node:path";
import { loadDataset, num, numericFeatureNames, type Row } from "./dataset";

/**
 * What separates coins that reached $70k from coins that didn't, measured at the $10k moment.
 *
 * Per feature: AUC = the chance a random winner scores higher than a random non-winner (0.5 = coin flip,
 * 1 = perfect, 0 = perfectly reversed). A 95% bootstrap interval sits beside every AUC. With ~45 features,
 * about 2 will clear an interval excluding 0.5 by luck alone, so a lone modest AUC is a lead, not a finding.
 *
 * Then a small L2 logistic model on the strongest features, scored only on coins it wasn't fit on
 * (5-fold, repeated). If it can't beat the best single feature out of sample, there is no "combination".
 */
const contrasts: { name: string; note: string; pick: (r: Row) => boolean }[] = [
  { name: "all-10k", note: "every coin in the set that hit $10k (graduate-heavy: mixes the two sources)", pick: () => true },
  { name: "stream-10k", note: "stream only: unbiased, every launch that hit $10k", pick: (r) => r.source === "stream" },
  { name: "graduates", note: "graduated coins only: which graduates kept going to $70k+", pick: (r) => r.outcome.graduated },
];

function auc(pos: number[], neg: number[]): number {
  let s = 0;
  for (const p of pos) for (const n of neg) s += p > n ? 1 : p === n ? 0.5 : 0;
  return s / (pos.length * neg.length);
}

let seed = 42;
const rand = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);

function bootAuc(pos: number[], neg: number[], B = 400): [number, number] {
  const vals: number[] = [];
  for (let b = 0; b < B; b++) {
    const p = pos.map(() => pos[Math.floor(rand() * pos.length)]);
    const n = neg.map(() => neg[Math.floor(rand() * neg.length)]);
    vals.push(auc(p, n));
  }
  vals.sort((a, b) => a - b);
  return [vals[Math.floor(B * 0.025)], vals[Math.floor(B * 0.975)]];
}

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : NaN;
};

function logisticCv(rows: Row[], feats: string[], y: number[], folds = 5, repeats = 5): number {
  const X = rows.map((r) => feats.map((f) => num(r.features[f])));
  const aucs: number[] = [];
  for (let rep = 0; rep < repeats; rep++) {
    const idx = rows.map((_, i) => i).sort(() => rand() - 0.5);
    const pred = new Array(rows.length).fill(0);
    for (let k = 0; k < folds; k++) {
      const test = new Set(idx.filter((_, j) => j % folds === k));
      const train = idx.filter((i) => !test.has(i));
      // Standardise and impute from the training fold only.
      const mu = feats.map((_, j) => {
        const v = train.map((i) => X[i][j]).filter((x): x is number => x !== null);
        return v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0;
      });
      const sd = feats.map((_, j) => {
        const v = train.map((i) => X[i][j]).filter((x): x is number => x !== null);
        const m = mu[j];
        return Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, v.length)) || 1;
      });
      const z = (i: number) => X[i].map((x, j) => ((x ?? mu[j]) - mu[j]) / sd[j]);
      const w = new Array(feats.length).fill(0);
      let b = 0;
      const lr = 0.1;
      const l2 = 0.1;
      for (let it = 0; it < 400; it++) {
        const gw = new Array(feats.length).fill(0);
        let gb = 0;
        for (const i of train) {
          const zi = z(i);
          const p = 1 / (1 + Math.exp(-(b + zi.reduce((s, x, j) => s + x * w[j], 0))));
          const e = p - y[i];
          zi.forEach((x, j) => (gw[j] += e * x));
          gb += e;
        }
        for (let j = 0; j < w.length; j++) w[j] -= lr * (gw[j] / train.length + l2 * w[j]);
        b -= lr * (gb / train.length);
      }
      for (const i of test) pred[i] = b + z(i).reduce((s, x, j) => s + x * w[j], 0);
    }
    const pos = pred.filter((_, i) => y[i] === 1);
    const neg = pred.filter((_, i) => y[i] === 0);
    aucs.push(auc(pos, neg));
  }
  return aucs.reduce((s, a) => s + a, 0) / aucs.length;
}

const rows = loadDataset();
const feats = numericFeatureNames(rows);
/** Machine-readable summary: what Jev reviews (lab/review.ts). */
const summary: { generated_t: number; coins: number; sources: Record<string, number>; chains: string[]; contrasts: unknown[]; quality: Record<string, number> } = {
  generated_t: Math.floor(Date.now() / 1000),
  coins: rows.length,
  sources: Object.fromEntries([...new Set(rows.map((r) => r.source))].map((s) => [s, rows.filter((r) => r.source === s).length])),
  chains: [...new Set(rows.map((r) => (r as { chain?: string }).chain ?? "solana"))],
  contrasts: [],
  quality: {
    peak_over_10m: rows.filter((r) => (r.outcome.peak_usd_24h ?? 0) > 10_000_000).length,
    graduated_without_peak: rows.filter((r) => r.outcome.graduated && r.outcome.peak_usd_24h === null).length,
    mayhem_coins: rows.filter((r) => r.features.mayhem_mode === true).length,
    custom_curve_coins: rows.filter((r) => r.features.custom_curve === true).length,
    outcome_under_6h: rows.filter((r) => r.outcome.observed_h < 6).length,
  },
};
const out: string[] = [];
const say = (s = "") => {
  out.push(s);
  console.log(s);
};

say(`# Dexter lab: early signals of $70k coins`);
say(`${rows.length} coins built · cutoff = first moment 21 real SOL sat in the curve (≈$10k) · win = peak ≥ $70k within 24h`);
say(`sources: ${rows.filter((r) => r.source === "stream").length} stream, ${rows.filter((r) => r.source === "gecko-graduate").length} gecko graduates · generated ${new Date().toISOString()}`);

for (const c of contrasts) {
  // A graduate whose peak we couldn't read has an unknown outcome, not a losing one: leave it out.
  const set = rows.filter(c.pick).filter((r) => r.outcome.observed_h >= 2 && !(r.outcome.graduated && r.outcome.peak_usd_24h === null));
  const y = set.map((r) => (r.outcome.win70 ? 1 : 0));
  const nPos = y.filter((v) => v === 1).length;
  const nNeg = set.length - nPos;
  say(`\n## ${c.name}: ${c.note}`);
  say(`n = ${set.length}, winners ${nPos} (${set.length ? ((nPos / set.length) * 100).toFixed(0) : 0}%), others ${nNeg}`);
  if (nPos < 5 || nNeg < 5) {
    say(`too few on one side for anything but anecdotes (need ≥ 5 each; aim for ≥ 30).`);
    summary.contrasts.push({ name: c.name, note: c.note, n: set.length, winners: nPos, others: nNeg, analysed: false });
    continue;
  }
  const res = feats
    .map((f) => {
      const pos = set.filter((r) => r.outcome.win70).map((r) => num(r.features[f])).filter((x): x is number => x !== null);
      const neg = set.filter((r) => !r.outcome.win70).map((r) => num(r.features[f])).filter((x): x is number => x !== null);
      if (pos.length < 5 || neg.length < 5) return null;
      const a = auc(pos, neg);
      const [lo, hi] = bootAuc(pos, neg);
      return { f, a, lo, hi, mp: median(pos), mn: median(neg), n: pos.length + neg.length };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((x, y2) => Math.abs(y2.a - 0.5) - Math.abs(x.a - 0.5));
  say(`\nfeature                         AUC   95% CI        winners median   others median   n`);
  for (const r of res.slice(0, 25)) {
    const sig = r.lo > 0.5 || r.hi < 0.5 ? " *" : "  ";
    say(`${r.f.padEnd(30)} ${r.a.toFixed(2)}${sig} [${r.lo.toFixed(2)}, ${r.hi.toFixed(2)}]   ${String(+r.mp.toFixed(3)).padStart(12)}   ${String(+r.mn.toFixed(3)).padStart(12)}   ${r.n}`);
  }
  say(`(* = interval excludes 0.5. Expect ~${Math.round(res.length * 0.05)} of ${res.length} by chance.)`);
  const top = res.filter((r) => r.lo > 0.5 || r.hi < 0.5).slice(0, 8).map((r) => r.f);
  const pick = top.length >= 2 ? top : res.slice(0, 6).map((r) => r.f);
  const cvAuc = logisticCv(set, pick, y);
  say(`\ncombined (L2 logistic on ${pick.join(", ")}): out-of-sample AUC ${cvAuc.toFixed(2)} vs best single ${res[0] ? Math.max(res[0].a, 1 - res[0].a).toFixed(2) : "?"} (in-sample)`);
  summary.contrasts.push({
    name: c.name,
    note: c.note,
    n: set.length,
    winners: nPos,
    others: nNeg,
    analysed: true,
    features_tested: res.length,
    expected_false_positives: Math.round(res.length * 0.05),
    top_features: res.slice(0, 12).map((r) => ({
      feature: r.f,
      auc: +r.a.toFixed(3),
      ci_low: +r.lo.toFixed(3),
      ci_high: +r.hi.toFixed(3),
      interval_excludes_coin_flip: r.lo > 0.5 || r.hi < 0.5,
      winners_median: +r.mp.toFixed(4),
      others_median: +r.mn.toFixed(4),
      n: r.n,
    })),
    combined_model: { features: pick, out_of_sample_auc: +cvAuc.toFixed(3) },
  });
}

const file = path.join(process.cwd(), "data", "lab", "report.md");
writeFileSync(file, out.join("\n") + "\n");
writeFileSync(path.join(process.cwd(), "data", "lab", "summary.json"), JSON.stringify(summary, null, 2));
console.log(`\nwrote ${file}`);
