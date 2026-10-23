import { db } from "./db";

/**
 * Wallet memory: every wallet Karma sees doing something telling is written down, per wallet, so the next
 * coin, launch or caller it turns up in can say "seen before". One coin scan sees a cluster; memory sees the
 * same wallets coming back.
 *
 * One row per sighting in memory_sightings (db/schema.sql, never trimmed), unique on wallet + kind + coin + the other
 * party, so a write is one insert and two scans writing the same wallet can't lose each other's sightings (the old
 * `seen:<wallet>` blob in wallet_facts was read-merge-write). Every sighting carries the transaction or account
 * that proves it, so anything shown from here links straight to Solscan. Defensive like db.ts: no store → no-op,
 * never a broken page.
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

type Row = { wallet: string; kind: SightingKind; mint: string; with_wallet: string; at: number | string; symbol: string | null; pct: number | null; sol: number | null; exited_s: number | null; sig: string | null; slot: number | string | null };
const COLS = "wallet, kind, mint, with_wallet, at, symbol, pct, sol, exited_s, sig, slot";

function toSighting(r: Row): Sighting {
  const s: Sighting = { kind: r.kind, mint: r.mint, at: Number(r.at) };
  if (r.with_wallet) s.with = r.with_wallet;
  if (r.symbol != null) s.symbol = r.symbol;
  if (r.pct != null) s.pct = r.pct;
  if (r.sol != null) s.sol = r.sol;
  if (r.exited_s != null) s.exited_s = r.exited_s;
  if (r.sig != null) s.sig = r.sig;
  if (r.slot != null) s.slot = Number(r.slot);
  return s;
}

function group(rows: Row[], out: Map<string, Sighting[]>): void {
  for (const r of rows) out.set(r.wallet, [...(out.get(r.wallet) ?? []), toSighting(r)]);
}

const newestFirst = (m: Map<string, Sighting[]>) => { for (const l of m.values()) l.sort((a, b) => b.at - a.at); return m; };

/** What memory holds for each wallet (absent = never seen), newest first. Up to a few hundred wallets. */
export async function getSightings(wallets: string[]): Promise<Map<string, Sighting[]>> {
  const out = new Map<string, Sighting[]>();
  const c = db();
  if (!c || !wallets.length) return out;
  try {
    for (let i = 0; i < wallets.length; i += 150) {
      // Paged: the API returns at most 1,000 rows a request, and 150 busy wallets can hold more.
      for (let from = 0; ; from += 1000) {
        const { data, error } = await c.from("memory_sightings").select(COLS).in("wallet", wallets.slice(i, i + 150))
          .order("wallet").order("kind").order("mint").order("with_wallet").range(from, from + 999);
        if (error) return out;
        group((data ?? []) as Row[], out);
        if (!data || data.length < 1000) break;
      }
    }
  } catch {}
  return newestFirst(out);
}

/**
 * Add sightings. New ones are inserted; a known one only changes when it gains the signature that proves it
 * (record_sightings in db/schema.sql). Returns rows written. Best effort: a failed write never breaks a scan.
 */
export async function recordSightings(items: Array<{ wallet: string; s: Sighting }>): Promise<number> {
  const c = db();
  if (!c || !items.length) return 0;
  // One row per key per call: Postgres refuses an upsert that hits the same row twice. A signed copy wins.
  const byKey = new Map<string, { wallet: string; s: Sighting }>();
  for (const x of items) {
    const k = `${x.wallet}|${x.s.kind}|${x.s.mint}|${x.s.with ?? ""}`;
    const prev = byKey.get(k);
    if (!prev || (!prev.s.sig && x.s.sig)) byKey.set(k, x);
  }
  let written = 0;
  try {
    const rows = [...byKey.values()].map(({ wallet, s }) => ({ wallet, ...s }));
    for (let i = 0; i < rows.length; i += 500) {
      const { data, error } = await c.rpc("record_sightings", { p: rows.slice(i, i + 500) });
      if (error) return written;
      written += Number(data) || 0;
    }
  } catch {}
  return written;
}

/**
 * All of memory, for the scripts that rebuild /proof and the crews. Unlike the page readers this one throws: a
 * failed or partial read must stop the rebuild, not publish "0 crews" (18 Oct: a network blip wiped /proof).
 */
export async function listSightings(): Promise<Map<string, Sighting[]>> {
  const out = new Map<string, Sighting[]>();
  const c = db();
  if (!c) throw new Error("wallet memory: no store configured");
  for (let from = 0; ; from += 1000) {
    const { data, error } = await c.from("memory_sightings").select(COLS).order("wallet").order("kind").order("mint").order("with_wallet").range(from, from + 999);
    if (error) throw new Error(`wallet memory read failed at row ${from}: ${error.message}`);
    group((data ?? []) as Row[], out);
    if (!data || data.length < 1000) break;
  }
  return newestFirst(out);
}

/** Distinct launches a wallet bundled, excluding one (the launch being looked at). */
export function bundleCount(sightings: Sighting[] | undefined, exceptMint?: string): number {
  return new Set((sightings ?? []).filter((s) => (s.kind === "bundle" || s.kind === "fast_exit") && s.mint !== exceptMint).map((s) => s.mint)).size;
}
