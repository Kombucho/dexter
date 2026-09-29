import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * COPY QUALITY, live (lab/copyquality.py --export-net → copyquality_model.json): at the moment a listed wallet opens
 * a position, how likely is a copy of it to make money after costs? LightGBM trained on 289k harvest positions; on
 * held-out days, among list-quality wallets, its top fifth netted +2.6% mean / +3.1% median with 76% winners (median
 * hold ~61 min: the genuine setups), its bottom two fifths lost (the loopers and repeat-pool scalps).
 * Features are rebuilt EXACTLY as in training from the harvest (data/lp/positions.jsonl on the volume, refreshed
 * every 6h by lp/harvest.ts refresh): the wallet's fast positions closed before now, its opens in the last 1h/24h,
 * its own record in this pool, and this position's shape.
 */
type Node = { split_feature?: number; threshold?: number; decision_type?: string; default_left?: boolean; missing_type?: string; left_child?: Node; right_child?: Node; leaf_value?: number };
const M = JSON.parse(readFileSync(path.join(process.cwd(), "src", "dexter", "lp", "copyquality_model.json"), "utf8")) as {
  features: string[];
  bands: { from: number; to: number; positions: number; win_after_cost: number; mean_after_cost: number; median_after_cost: number; crash_share: number; median_hold_min: number }[];
  model: { tree_info: { tree_structure: Node }[] };
};
const MAJORS = new Set(["JitoSOL", "USDC", "USDT", "JUP", "cbBTC", "mSOL", "bSOL", "jupSOL", "WBTC", "ETH", "INF", "SOL"]);
const MIN_PRIOR = 10;

function leaf(n: Node, x: number[]): number {
  while (n.leaf_value === undefined) {
    let v = x[n.split_feature!];
    let left: boolean;
    if (!Number.isFinite(v)) {
      if (n.missing_type === "NaN") left = !!n.default_left;
      else {
        v = 0;
        left = n.missing_type === "Zero" ? !!n.default_left : v <= n.threshold!;
      }
    } else if (n.missing_type === "Zero" && v === 0) left = !!n.default_left;
    else left = v <= n.threshold!;
    n = (left ? n.left_child : n.right_child)!;
  }
  return n.leaf_value;
}
const predict = (x: number[]) => 1 / (1 + Math.exp(-M.model.tree_info.reduce((s, t) => s + leaf(t.tree_structure, x), 0)));

type Row = { pool: string; opened: number; closed: number; hold: number; ret: number };
let index: { mtime: number; by: Map<string, Row[]> } | null = null;
/** Fast memecoin positions per wallet from the harvest, re-read when the file changes (6-hourly refresh). */
function harvest(dir: string): Map<string, Row[]> {
  const f = path.join(dir, "positions.jsonl");
  if (!existsSync(f)) return new Map();
  const mtime = statSync(f).mtimeMs;
  if (index && index.mtime === mtime) return index.by;
  const by = new Map<string, Row[]>();
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (!line) continue;
    const r = JSON.parse(line) as { owner: string; pool: string; symbol: string; opened: number; closed: number | null; hold_h: number; dep_sol: number; pnl_sol: number | null };
    if (!r.closed || r.pnl_sol === null || r.dep_sol < 0.2 || r.hold_h > 3 || MAJORS.has(r.symbol)) continue;
    (by.get(r.owner) ?? by.set(r.owner, []).get(r.owner)!).push({ pool: r.pool, opened: r.opened, closed: r.closed, hold: r.hold_h, ret: Math.min(5, Math.max(-1, r.pnl_sol / r.dep_sol)) });
  }
  index = { mtime, by };
  return by;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
};

/** Parity with LightGBM on the exported test vectors (max abs difference in P). */
export function parity(): number {
  const tv = (M as unknown as { test_vectors?: { x: (number | null)[]; p: number }[] }).test_vectors ?? [];
  return Math.max(0, ...tv.map((v) => Math.abs(predict(v.x.map((z) => (z === null ? NaN : z))) - v.p)));
}

/** Score a position a wallet just opened; null when the harvest knows < MIN_PRIOR of its closed fast positions. */
export function copyQuality(dir: string, p: { wallet: string; pool: string; t: number; depSol: number; tokShare: number; bins: number; minPrice: number; maxPrice: number; binStep: number; baseFee: number }) {
  const rows = harvest(dir).get(p.wallet) ?? [];
  const prior = rows.filter((r) => r.closed < p.t);
  if (prior.length < MIN_PRIOR) return null;
  const rets = prior.map((r) => r.ret);
  const holds = prior.map((r) => r.hold);
  const same = prior.filter((r) => r.pool === p.pool);
  const f: Record<string, number> = {
    w_n_log: Math.log10(prior.length),
    w_mean: rets.reduce((a, b) => a + b, 0) / rets.length,
    w_median: median(rets),
    w_win: rets.filter((x) => x > 0).length / rets.length,
    w_med_hold: median(holds),
    w_fast_share: holds.filter((h) => h < 2 / 60).length / holds.length,
    w_open_1h: rows.filter((r) => r.opened >= p.t - 3600 && r.opened < p.t).length,
    w_open_24h: rows.filter((r) => r.opened >= p.t - 86400 && r.opened < p.t).length,
    w_pool_n: same.length,
    w_pool_mean: same.length ? same.reduce((a, r) => a + r.ret, 0) / same.length : NaN,
    dep_log: Math.log10(p.depSol),
    tok_share: p.tokShare,
    bins: p.bins,
    width_log: p.minPrice > 0 && p.maxPrice > 0 ? Math.log10(p.maxPrice / p.minPrice) : NaN,
    bin_step: p.binStep,
    base_fee: p.baseFee,
    hour: new Date(p.t * 1000).getUTCHours(),
  };
  const score = predict(M.features.map((k) => f[k]));
  const band = M.bands.findIndex((b, i) => score <= b.to || i === M.bands.length - 1);
  return { score: +score.toFixed(3), fifth: band + 1, band: M.bands[band], wallet_prior: prior.length, wallet_in_pool: same.length };
}
