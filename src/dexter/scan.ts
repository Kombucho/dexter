import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { kline } from "./feeds/gmgn";
import { zoneFeatures } from "./lab/zonefeatures";

/**
 * `npm run zones`: which coins are in a pre-pump-shaped quiet zone RIGHT NOW, ranked by the zone model.
 *
 *   candidates  GMGN trending (pump.fun platform = the movers board, pump.fun itself is geo-blocked here; plus
 *               general trending), ≥ MIN_LIQ liquidity
 *   quiet?      last ZONE_H hours of 15m candles: range ≤ SIDEWAYS_X and ≥ MIN_ZONE_USD traded
 *   score       zone features (lab/zonefeatures.ts) through an L2 logistic fitted on every labelled lab zone
 *               (confirmed pre-pump vs random quiet windows), with the same leak guard as the blind test
 *   percentile  where the score sits among the lab's random quiet windows (99th = top 1% of ordinary windows)
 *   plan        Pedro's channel rule: entry ≤ zone low × 1.20, hard stop −35% from entry, trailing stop 30%
 *
 * The model's blind score is what it is (round 3: AUC 0.734, lift 2-4x): until a round passes, this is a
 * ranked WATCHLIST, not a set of calls. The model version and its blind AUC are printed with every scan.
 */
const ZONE_H = 6;
const SIDEWAYS_X = 1.8;
const MIN_ZONE_USD = 2_000;
const MIN_LIQ = 10_000;
const LAB = path.join(process.cwd(), "data", "lab");
const LEAKY = new Set(["top_net_buyers", "z_mcap", "z_age_h", "z_range_x", "z_volume_per_move", "zone_repeat_loaders"]);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "boolean" ? (v ? 1 : 0) : null);

function gmgnTrending(args: string[]): Promise<{ address: string; symbol?: string; market_cap?: number; liquidity?: number; launchpad_platform?: string }[]> {
  return new Promise((resolve) => {
    execFile("gmgn-cli", ["market", "trending", "--chain", "sol", "--limit", "100", "--min-liquidity", String(MIN_LIQ), ...args, "--raw"], { timeout: 30_000, maxBuffer: 20 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve([]);
      try {
        const j = JSON.parse(stdout);
        resolve(j.data?.rank ?? j.rank ?? []);
      } catch {
        resolve([]);
      }
    });
  });
}

/** Fit the zone model on every labelled lab zone. Returns a scorer and the reference scores of random windows. */
function trainModel() {
  const file = ["blind3_features.jsonl", "blind2_features.jsonl"].map((f) => path.join(LAB, f)).find((f) => existsSync(f))!;
  const last = new Map<string, { source: string; fwd_gt: number | null; features: Record<string, unknown> }>();
  for (const l of readFileSync(file, "utf8").trim().split("\n")) {
    const j = JSON.parse(l);
    last.set(j.key, j);
  }
  const rows = [...last.values()].filter((r) => r.source === "verified_pump" || r.fwd_gt !== null);
  const y = rows.map((r) => (r.source === "verified_pump" || (r.fwd_gt ?? 0) >= 3 ? 1 : 0));
  const feats = [...new Set(rows.flatMap((r) => Object.keys(r.features)))].filter((k) => !LEAKY.has(k) && rows.filter((r) => num(r.features[k]) !== null).length >= rows.length * 0.7);
  const X = rows.map((r) => feats.map((k) => num(r.features[k])));
  const mu = feats.map((_, j) => {
    const v = X.map((x) => x[j]).filter((x): x is number => x !== null);
    return v.reduce((s, x) => s + x, 0) / Math.max(1, v.length);
  });
  const sd = feats.map((_, j) => {
    const v = X.map((x) => x[j]).filter((x): x is number => x !== null);
    return Math.sqrt(v.reduce((s, x) => s + (x - mu[j]) ** 2, 0) / Math.max(1, v.length)) || 1;
  });
  const z = (x: (number | null)[]) => x.map((v, j) => ((v ?? mu[j]) - mu[j]) / sd[j]);
  const pos = y.filter(Boolean).length;
  const wPos = (y.length - pos) / Math.max(1, pos);
  const w = new Array(feats.length).fill(0);
  let b = 0;
  for (let it = 0; it < 600; it++) {
    const gw = new Array(feats.length).fill(0);
    let gb = 0;
    let ws = 0;
    X.forEach((x, i) => {
      const zi = z(x);
      const cw = y[i] ? wPos : 1;
      const e = (1 / (1 + Math.exp(-(b + zi.reduce((s, v, j) => s + v * w[j], 0)))) - y[i]) * cw;
      zi.forEach((v, j) => (gw[j] += e * v));
      gb += e;
      ws += cw;
    });
    for (let j = 0; j < w.length; j++) w[j] -= 0.1 * (gw[j] / ws + 0.05 * w[j]);
    b -= 0.1 * (gb / ws);
  }
  const score = (f: Record<string, unknown>) => b + z(feats.map((k) => num(f[k]))).reduce((s, v, j) => s + v * w[j], 0);
  const reference = rows.filter((_, i) => y[i] === 0).map((r) => score(r.features)).sort((a, c) => a - c);
  const top = feats.map((k, j) => [k, w[j]] as const).sort((a, c) => Math.abs(c[1]) - Math.abs(a[1])).slice(0, 5);
  return { score, reference, feats, top, trainedOn: rows.length, file: path.basename(file) };
}

async function main() {
  const model = trainModel();
  const report = (() => {
    try {
      return JSON.parse(readFileSync(path.join(LAB, "summary.json"), "utf8")).contrasts?.[0]?.out_of_sample_auc ?? null;
    } catch {
      return null;
    }
  })();
  console.log(`model: L2 logistic on ${model.feats.length} zone features, trained on ${model.trainedOn} lab zones (${model.file}) · last blind AUC ${report ?? "?"}`);
  console.log(`strongest weights: ${model.top.map(([k, v]) => `${k} ${v > 0 ? "+" : ""}${v.toFixed(2)}`).join(" · ")}`);

  const lists = await Promise.all([
    gmgnTrending(["--interval", "1h", "--platform", "Pump.fun", "--order-by", "change1h"]),
    gmgnTrending(["--interval", "6h", "--platform", "Pump.fun"]),
    gmgnTrending(["--interval", "1h"]),
    gmgnTrending(["--interval", "24h", "--order-by", "volume"]),
  ]);
  const meta = new Map<string, { symbol?: string; market_cap?: number; launchpad_platform?: string }>();
  for (const l of lists) for (const t of l) if (!meta.has(t.address)) meta.set(t.address, t);
  console.log(`candidates: ${meta.size} coins from GMGN trending (pump.fun movers + general)`);

  const now = Math.floor(Date.now() / 1000);
  const from = now - ZONE_H * 3600;
  const quiet: { mint: string; low: number; high: number; last: number; usd: number }[] = [];
  for (const mint of meta.keys()) {
    const cs = (await kline(mint, "15m", from, now).catch(() => [])).map((c) => ({ c: Number(c.close), h: Number(c.high), l: Number(c.low), v: Number(c.volume) })).filter((c) => c.c > 0);
    if (cs.length < ZONE_H * 3) continue;
    const closes = cs.map((c) => c.c);
    const range = Math.max(...closes) / Math.min(...closes);
    const usd = cs.reduce((s, c) => s + c.v, 0); // GMGN kline: volume = USD
    if (range <= SIDEWAYS_X && usd >= MIN_ZONE_USD) quiet.push({ mint, low: Math.min(...cs.map((c) => c.l)), high: Math.max(...cs.map((c) => c.h)), last: closes.at(-1)!, usd });
  }
  console.log(`in a quiet zone now (last ${ZONE_H}h range ≤ ${SIDEWAYS_X}x, ≥ $${MIN_ZONE_USD / 1000}k traded): ${quiet.length}\n`);

  const out: Record<string, unknown>[] = [];
  for (const q of quiet) {
    const f = await zoneFeatures({ mint: q.mint, kind: "control", zone_from: from, zone_to: now, next_x: 0, zone_range_x: 0, zone_usd: 0, mcap_at_zone_end: 0, age_h_at_zone_end: 0 }).catch(() => null);
    if (!f) continue;
    const s = model.score(f as Record<string, unknown>);
    const pct = (model.reference.filter((r) => r < s).length / model.reference.length) * 100;
    const m = meta.get(q.mint)!;
    const entry = Math.min(q.last, q.low * 1.2);
    out.push({
      symbol: m.symbol ?? "?",
      mint: q.mint,
      mcap: m.market_cap ?? null,
      platform: m.launchpad_platform ?? "",
      score: +s.toFixed(3),
      pct: +pct.toFixed(1),
      zone_range: +(q.high / q.low).toFixed(2),
      zone_usd: Math.round(q.usd),
      price: q.last,
      entry,
      hard_stop: entry * 0.65,
      absorb_top10_pct: (f as Record<string, unknown>).z_top10_net_pct_supply,
      traders: (f as Record<string, unknown>).z_traders,
    });
  }
  out.sort((a, c) => (c.score as number) - (a.score as number));
  const fmt = (n: unknown) => (typeof n === "number" ? (n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : `$${(n / 1e3).toFixed(0)}k`) : "?");
  console.log("rank  pctl   symbol        mcap      zone   top10 absorb  traders  entry≤        CA");
  out.forEach((r, i) =>
    console.log(
      `${String(i + 1).padStart(3)}  ${String(r.pct).padStart(5)}  ${String(r.symbol).slice(0, 12).padEnd(12)}  ${fmt(r.mcap).padStart(7)}  ${String(r.zone_range).padStart(5)}x  ${String(r.absorb_top10_pct ?? "?").padStart(9)}%  ${String(r.traders).padStart(7)}  ${(r.entry as number).toPrecision(3).padEnd(11)}  ${r.mint}${(r.mint as string).endsWith("pump") ? "  pump.fun/coin/" + r.mint : ""}`,
    ),
  );
  writeFileSync(path.join(process.cwd(), "data", "zones_now.json"), JSON.stringify({ t: now, model: { feats: model.feats.length, blind_auc: report }, coins: out }, null, 2));
  // FORWARD COLLECTION: every scan is kept, so labels can mature (lab/forward.ts grades them once 6h have passed).
  mkdirSync(path.join(process.cwd(), "data", "forward"), { recursive: true });
  appendFileSync(path.join(process.cwd(), "data", "forward", "scans.jsonl"), JSON.stringify({ t: now, blind_auc: report, coins: out }) + "\n");
  console.log(`\nplan per coin: buy ≤ entry (zone low × 1.20), hard stop −35% from entry, then trail 30% under the highest high.`);
  console.log(`WATCHLIST, not calls: the model has not passed a round yet (needs lift 12-40x; last blind lift 2-4x).`);
}

main();
