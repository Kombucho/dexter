import { db } from "./db";

/**
 * Wallet memory: every wallet Karma sees doing something telling is written down, per wallet, so the next
 * coin, launch or caller it turns up in can say "seen before". One coin scan sees a cluster; memory sees the
 * same wallets coming back.
 *
 * Rows live in wallet_facts under `seen:<wallet>` (no expiry), one array of sightings per wallet, deduped by
 * kind + coin. Every sighting carries the transaction or account that proves it, so anything shown from here
 * links straight to Solscan. Defensive like db.ts: no store → no-op, never a broken page.
 */

export type SightingKind =
  /** Bought in a launch's creation block alongside the dev (launch check). */
  | "bundle"
  /** Bought in the creation block and was fully out within seconds. */
  | "fast_exit"
  /** Bought before a caller's call and sold into the hour after it. `with` = the caller. */
  | "front_run"
  /** Proven side wallet of a caller: funded by them, or moved SOL to or from them. `with` = the caller. */
  | "side_wallet"
  /** First funded a wallet that then bought a launch's creation block. `with` = the bundle wallet it seeded.
   *  The fresh-wallet bundle: the buyers are new every launch, the purse behind them isn't. */
  | "seeded"
  /** Drove a dip: among the biggest sellers while the price fell 20%+ inside an hour (coin dissection). */
  | "dip_seller"
  /** Drove a pump: among the biggest buyers while the price rose 25%+ inside an hour (coin dissection). */
  | "pump_buyer"
  /** Bought the same odd SOL amount as 3+ other wallets within minutes. `with` = the group's id (amount@time). */
  | "buy_cluster";

export interface Sighting {
  kind: SightingKind;
  mint: string;
  symbol?: string | null;
  /** Unix seconds of the act. */
  at: number;
  /** The other party: the dev for bundles, the caller for front-runs and side wallets. */
  with?: string | null;
  /** Share of supply (bundles), or SOL taken out (front-runs). */
  pct?: number | null;
  sol?: number | null;
  exited_s?: number | null;
  /** The signature that proves it (a buy, a sell, a transfer). Solscan-linkable. */
  sig?: string | null;
  /** The block it happened in (bundles: the creation block, solscan.io/block/<slot>). */
  slot?: number | null;
}

const KEY = (wallet: string) => `seen:${wallet}`;
const MAX_PER_WALLET = 200;
const same = (a: Sighting, b: Sighting) => a.kind === b.kind && a.mint === b.mint && (a.with ?? null) === (b.with ?? null);

/** What memory holds for each wallet (absent = never seen). One query for up to a few hundred wallets. */
export async function getSightings(wallets: string[]): Promise<Map<string, Sighting[]>> {
  const out = new Map<string, Sighting[]>();
  const c = db();
  if (!c || !wallets.length) return out;
  try {
    for (let i = 0; i < wallets.length; i += 150) {
      const chunk = wallets.slice(i, i + 150);
      const { data, error } = await c.from("wallet_facts").select("key, v").in("key", chunk.map(KEY));
      if (error) return out;
      for (const r of data ?? []) out.set(String(r.key).slice(5), (r.v as { sightings: Sighting[] }).sightings ?? []);
    }
  } catch {}
  return out;
}

/** Add sightings (merged into what's on file, deduped). Best effort: a failed write never breaks a scan. */
export async function recordSightings(items: Array<{ wallet: string; s: Sighting }>): Promise<number> {
  const c = db();
  if (!c || !items.length) return 0;
  const byWallet = new Map<string, Sighting[]>();
  for (const { wallet, s } of items) byWallet.set(wallet, [...(byWallet.get(wallet) ?? []), s]);
  try {
    const existing = await getSightings([...byWallet.keys()]);
    const rows = [];
    for (const [wallet, fresh] of byWallet) {
      const list = [...(existing.get(wallet) ?? [])];
      let changed = false;
      for (const s of fresh) {
        const i = list.findIndex((x) => same(x, s));
        if (i < 0) { list.push(s); changed = true; }
        else if (!list[i].sig && s.sig) { list[i] = { ...list[i], ...s }; changed = true; }
      }
      if (!changed) continue;
      list.sort((a, b) => b.at - a.at);
      rows.push({ key: KEY(wallet), v: { wallet, sightings: list.slice(0, MAX_PER_WALLET) }, exp: null, updated_at: new Date().toISOString() });
    }
    for (let i = 0; i < rows.length; i += 200) {
      const { error } = await c.from("wallet_facts").upsert(rows.slice(i, i + 200), { onConflict: "key" });
      if (error) return 0;
    }
    return rows.length;
  } catch {
    return 0;
  }
}

/** Every wallet in memory with at least `min` sightings of a kind, for the proof page and the backfill. */
export async function listSightings(): Promise<Map<string, Sighting[]>> {
  const out = new Map<string, Sighting[]>();
  const c = db();
  if (!c) return out;
  for (let from = 0; ; from += 1000) {
    const { data, error } = await c.from("wallet_facts").select("key, v").like("key", "seen:%").order("key").range(from, from + 999);
    if (error) break;
    for (const r of data ?? []) out.set(String(r.key).slice(5), (r.v as { sightings: Sighting[] }).sightings ?? []);
    if (!data || data.length < 1000) break;
  }
  return out;
}

/** Distinct launches a wallet bundled, excluding one (the launch being looked at). */
export function bundleCount(sightings: Sighting[] | undefined, exceptMint?: string): number {
  return new Set((sightings ?? []).filter((s) => (s.kind === "bundle" || s.kind === "fast_exit") && s.mint !== exceptMint).map((s) => s.mint)).size;
}
