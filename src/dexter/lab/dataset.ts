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
  outcome: {
    graduated: boolean;
    peak_usd_24h: number | null;
    win70: boolean;
    observed_h: number;
    /** Derived at load: market cap at the cutoff, peak ÷ that, and peak ≥ 7x. */
    cutoff_mcap_usd?: number | null;
    multiple?: number | null;
    win7x?: boolean;
  };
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
  // Wallet layer (lab/wallets.ts): w_* features per coin, merged in when present.
  const wfile = path.join(process.cwd(), "data", "lab", "wallets.jsonl");
  const wallet = new Map<string, Record<string, number | null>>();
  try {
    for (const l of readFileSync(wfile, "utf8").trim().split("\n").filter(Boolean)) {
      const j = JSON.parse(l);
      if (j.features && !j.features.error) wallet.set(j.mint, j.features);
    }
  } catch {}
  const seen = new Map<string, Row>();
  for (const r of rows) seen.set(r.mint, r); // last build wins
  const all = [...seen.values()].sort((a, b) => a.created_t - b.created_t);
  for (const r of all) Object.assign(r.features, wallet.get(r.mint) ?? {});

  const freq = new Map<string, number>();
  for (const r of all) for (const w of r.early_buyers) freq.set(w, (freq.get(w) ?? 0) + 1);
  const ubiq = Math.max(3, Math.ceil(all.length * 0.05));
  const bots = new Set([...freq].filter(([, n]) => n >= ubiq).map(([w]) => w));

  // Outcome as a MULTIPLE of the market cap at the cutoff, and the launch species.
  //   self-migrated: the dev bought ≥ 50% of supply in the create tx (79.31% = the whole curve), so the coin
  //   is born at ~$50k in a PumpSwap pool. "$70k" is a +40% wiggle for these, not a pump, so they are
  //   graded on win7x (peak ≥ 7x their starting cap) and kept out of the curve study.
  for (const r of all) {
    const f = r.features;
    const selfMig = typeof f.dev_buy_pct === "number" && f.dev_buy_pct >= 50;
    const real = Math.max(0, Number(f.sol_bought ?? 0) - Number(f.sol_sold ?? 0));
    const quoteUsd = (r as { sol_usd?: number; quote_usd?: number }).sol_usd ?? (r as { quote_usd?: number }).quote_usd ?? 0;
    const cutoffMcap = (r.chain ?? "solana") === "solana" && quoteUsd ? ((30 + real) ** 2 / 32.19) * quoteUsd : null;
    f.self_migrated = selfMig;
    r.outcome.cutoff_mcap_usd = cutoffMcap;
    r.outcome.multiple = cutoffMcap && r.outcome.peak_usd_24h ? r.outcome.peak_usd_24h / cutoffMcap : null;
    r.outcome.win7x = (r.outcome.multiple ?? 0) >= 7;
  }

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
