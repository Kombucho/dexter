import { readFileSync } from "node:fs";
import path from "node:path";

export interface Row {
  mint: string;
  source: "stream" | "gecko-graduate" | "pons";
  /** Absent on Solana rows (written before chains existed). */
  chain?: "solana" | "robinhood";
  created_t: number;
  cutoff_t: number;
  features: Record<string, number | boolean | string | null>;
  early_buyers: string[];
  creator: string | null;
  outcome: { graduated: boolean; peak_usd_24h: number | null; win70: boolean; observed_h: number };
}

/**
 * Loads the dataset and adds the cross-coin features, which only exist in relation to other coins:
 *   prior_overlap_buyers   early buyers of this coin who were early buyers of any coin launched before it
 *   prior_winner_buyers    ...of a coin launched ≥ 6h before it that reached $70k (roughly: known by then)
 *   creator_prior_coins    earlier coins in the set by the same creator wallet
 * Ubiquitous wallets (early on ≥ 5% of all coins, i.e. sniper/copy bots) are ignored: they sit in every
 * early window and would make every coin look "connected". That's the trap Karma's sibling lens names.
 */
export function loadDataset(): Row[] {
  const file = path.join(process.cwd(), "data", "lab", "dataset.jsonl");
  const rows = readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
  const seen = new Map<string, Row>();
  for (const r of rows) seen.set(r.mint, r); // last build wins
  const all = [...seen.values()].sort((a, b) => a.created_t - b.created_t);

  const freq = new Map<string, number>();
  for (const r of all) for (const w of r.early_buyers) freq.set(w, (freq.get(w) ?? 0) + 1);
  const ubiq = Math.max(3, Math.ceil(all.length * 0.05));
  const bots = new Set([...freq].filter(([, n]) => n >= ubiq).map(([w]) => w));

  for (let i = 0; i < all.length; i++) {
    const r = all[i];
    const mine = new Set(r.early_buyers.filter((w) => !bots.has(w)));
    const before = all.slice(0, i);
    const overlap = new Set<string>();
    const winners = new Set<string>();
    for (const p of before) {
      const known = p.created_t <= r.created_t - 6 * 3600 && p.outcome.win70;
      for (const w of p.early_buyers)
        if (mine.has(w)) {
          overlap.add(w);
          if (known) winners.add(w);
        }
    }
    r.features.prior_overlap_buyers = overlap.size;
    r.features.prior_winner_buyers = winners.size;
    r.features.creator_prior_coins = before.filter((p) => p.creator && p.creator === r.creator).length;
    r.features.bot_wallets_in_early_buyers = r.early_buyers.filter((w) => bots.has(w)).length;
  }
  return all;
}

export const numericFeatureNames = (rows: Row[]) =>
  [...new Set(rows.flatMap((r) => Object.keys(r.features)))].filter((k) => rows.some((r) => typeof r.features[k] === "number" || typeof r.features[k] === "boolean")).sort();

export const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "boolean" ? (v ? 1 : 0) : null);
