import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * SMART LPs: Karma for liquidity providers. The most CONSISTENT wallets in the real-position harvest
 * (data/lp/positions.jsonl) are ranked, and where they sit right now becomes a picker signal.
 *
 *   rank      wallets with ≥30 positions over ≥5 days, scored by share of green days × log(active days), with
 *             positive net ROI. Measured 28 Sep 2026: the top 12 were green on 86-97% of days; vs the bottom 12
 *             they run wider ranges (116 vs 69 bins), hold longer (7.3h vs 1h), stay SOL-sided (98%), and
 *             return to the same pools (75 vs 29 positions per pool).
 *   presence  pools where those wallets hold open positions now (Meteora /portfolio/open, cached 5 min)
 * The list is committed (src/dexter/lp/top_lps.json: public on-chain wallets) so the Fly machine has it without
 * the harvest; `npm run lp:toplps` re-ranks it from a fresh harvest at the weekly review.
 */
const LIST = path.join(process.cwd(), "src", "dexter", "lp", "top_lps.json");
const API = "https://dlmm.datapi.meteora.ag";
const TTL_MS = 5 * 60_000;

export function topLps(): string[] {
  return existsSync(LIST) ? (JSON.parse(readFileSync(LIST, "utf8")) as { wallets: string[] }).wallets : [];
}

let cache: { t: number; map: Map<string, number> } | null = null;
/** pool address → how many top LPs hold a position there now. */
export async function presence(): Promise<Map<string, number>> {
  if (cache && Date.now() - cache.t < TTL_MS) return cache.map;
  const map = new Map<string, number>();
  for (const w of topLps()) {
    const r = await fetch(`${API}/portfolio/open?user=${w}&page_size=100`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (!r?.ok) continue;
    const j = (await r.json()) as { pools?: { poolAddress: string }[] };
    for (const p of j.pools ?? []) map.set(p.poolAddress, (map.get(p.poolAddress) ?? 0) + 1);
  }
  cache = { t: Date.now(), map };
  return map;
}

function rank(n = 12) {
  type R = { owner: string; position: string; closed: number | null; dep_sol: number; pnl_sol: number | null };
  const seen = new Set<string>();
  const by = new Map<string, R[]>();
  for (const l of readFileSync(path.join(process.cwd(), "data", "lp", "positions.jsonl"), "utf8").split("\n")) {
    if (!l) continue;
    const r = JSON.parse(l) as R;
    if (seen.has(r.position) || !r.closed || r.pnl_sol === null || r.dep_sol < 0.05) continue;
    seen.add(r.position);
    by.set(r.owner, [...(by.get(r.owner) ?? []), r]);
  }
  const scored = [...by].flatMap(([owner, xs]) => {
    const days = new Map<number, number>();
    for (const x of xs) days.set(Math.floor(x.closed! / 86400), (days.get(Math.floor(x.closed! / 86400)) ?? 0) + x.pnl_sol!);
    const net = xs.reduce((s, x) => s + x.pnl_sol!, 0);
    if (xs.length < 30 || days.size < 5 || net <= 0) return [];
    const green = [...days.values()].filter((v) => v > 0).length / days.size;
    return [{ owner, score: green * Math.log1p(days.size), green, days: days.size, n: xs.length, net }];
  });
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, n);
  writeFileSync(LIST, JSON.stringify({ ranked_at: new Date().toISOString().slice(0, 10), rule: "≥30 positions, ≥5 days, net > 0; score = green-day share × ln(1+days)", wallets: top.map((t) => t.owner), stats: top }, null, 1));
  for (const t of top) console.log(`${t.owner.slice(0, 8)} green ${(t.green * 100).toFixed(0)}% of ${t.days} days · ${t.n} positions · net ${t.net.toFixed(1)} SOL`);
}

if (process.argv[1]?.endsWith("smartlp.ts")) {
  if (process.argv.includes("rank")) rank();
  else presence().then((m) => console.log([...m].sort((a, b) => b[1] - a[1]).slice(0, 20)));
}
