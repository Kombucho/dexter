import { readFileSync } from "node:fs";
import path from "node:path";
import { tradeFeatures } from "../lab/tradepop";

/**
 * 2h DUMP READ, live (the copy veto; lab/export_dump2h.py → dump2h_model.json). Same features as training
 * (lab/tradepop.ts tradeFeatures) from the pool's GeckoTerminal 5m candles, the same source and conventions.
 * Honest strength (29 Sep 2026, 76 coins): AUC 0.84 coin-held-out and on the last 6 days; base 5-6% of moments see
 * a ≤ -15% close within 2h, the top 5% of scores 30-38%.
 */
const M = JSON.parse(readFileSync(path.join(process.cwd(), "src", "dexter", "lp", "dump2h_model.json"), "utf8")) as {
  features: string[]; median: number[]; mu: number[]; sd: number[]; coef: number[]; intercept: number; neg_score_quantiles: number[];
  calibration_oof: { pctl_from: number; pctl_to: number; dumped_2h: number | null }[];
};
type C = { t: number; o: number; h: number; l: number; c: number; v: number };

let next = 0;
async function candles5m(pool: string): Promise<C[]> {
  const wait = next - Date.now();
  next = Math.max(Date.now(), next) + 2100; // Gecko's free pace, shared with nothing else in this process
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/minute?aggregate=5&limit=400&currency=usd&token=base`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`gecko ${r.status}`);
  const list = ((await r.json()) as { data?: { attributes?: { ohlcv_list?: number[][] } } }).data?.attributes?.ohlcv_list ?? [];
  const now = Date.now() / 1000;
  return list.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })).filter((k) => k.c > 0 && k.t + 300 <= now).sort((a, b) => a.t - b.t);
}

/** P-band of a ≤ -15% close within 2h for this pool now; null when there's too little history (< 24h of candles). */
export async function dump2h(pool: string, mint: string): Promise<{ pctl: number; dumped2h: number | null } | null> {
  const cs = await candles5m(pool);
  if (cs.length < 200) return null;
  const f = tradeFeatures(cs, cs.length - 1, mint) as Record<string, number | null>;
  let s = M.intercept;
  M.features.forEach((k, j) => {
    const v = f[k];
    const x = v === null || v === undefined || !Number.isFinite(v) ? M.median[j] : v;
    s += M.coef[j] * ((x - M.mu[j]) / M.sd[j]);
  });
  let pctl = 0;
  while (pctl < 100 && M.neg_score_quantiles[pctl + 1] <= s) pctl++;
  const band = M.calibration_oof.find((b) => pctl >= b.pctl_from && pctl < (b.pctl_to >= 100 ? 101 : b.pctl_to));
  return { pctl, dumped2h: band?.dumped_2h ?? null };
}
