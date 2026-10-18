import type { KV } from "./cache";
import { db } from "./db";
import type { SolanaRpc } from "./sources/solana";
import { terminalName, terminalOf } from "./sources/terminals";

/**
 * Platform memory: every trade Karma reads, anywhere (a launch block, a wallet graded on its buys, a top holder's
 * sell, a front-run in a hunt), is classified to the trading platform that placed it (sources/terminals.ts) and
 * tallied per wallet under `plat:<wallet>`. One cached getTransaction per trade, deduplicated by signature, so
 * reading the same trade twice never double-counts. The hourly snapshot cron rolls the tallies up into
 * `platstats:<day>` for /proof.
 */

export type PlatformContext = "launch" | "buy" | "sell" | "front_run";
export interface PlatformTally {
  wallet: string;
  /** Trades seen per platform id ("fomo", "term-FLASH", "direct", …). */
  counts: Record<string, number>;
  names: Record<string, string | null>;
  /** Own-built bots: trades per transaction shape. */
  groups: Record<string, number>;
  by_context: Record<string, number>;
  last: { id: string; sig: string; at: number; context: PlatformContext } | null;
  /** Recent signatures already counted (dedupe), newest last. */
  sigs: string[];
}

const KEY = (w: string) => `plat:${w}`;
const KEEP_SIGS = 60;

async function read(wallets: string[]): Promise<Map<string, PlatformTally>> {
  const out = new Map<string, PlatformTally>();
  const c = db();
  if (!c || !wallets.length) return out;
  for (let i = 0; i < wallets.length; i += 150) {
    const { data } = await c.from("wallet_facts").select("key, v").in("key", wallets.slice(i, i + 150).map(KEY));
    for (const r of data ?? []) out.set(String(r.key).slice(5), r.v as PlatformTally);
  }
  return out;
}

/** The platform tally for each wallet Karma has seen trade (absent = never classified). */
export async function platformsOf(wallets: string[]): Promise<Map<string, PlatformTally>> {
  return read(wallets).catch(() => new Map());
}

/** The platform a wallet trades through most, with its share of the trades seen. */
export function dominantPlatform(t: PlatformTally | undefined): { id: string; name: string | null; share: number; n: number } | null {
  if (!t) return null;
  const total = Object.values(t.counts).reduce((a, b) => a + b, 0);
  const top = Object.entries(t.counts).sort((a, b) => b[1] - a[1])[0];
  return top && total ? { id: top[0], name: t.names[top[0]] ?? null, share: top[1] / total, n: total } : null;
}

/** A readable label for a platform id: its proven name, "own-built bot", or the fingerprint prefix. */
export const platformLabel = (id: string, name: string | null) =>
  terminalName(id) ?? name ?? (id === "direct" ? "own-built bot" : `unnamed (${id.replace(/^term-/, "")}…)`);

/**
 * Classify and tally trades. Best effort: a failed read or write never breaks the scan that called it.
 * Returns how many trades were newly counted.
 */
export async function trackPlatforms(
  rpc: SolanaRpc,
  cache: KV,
  items: Array<{ wallet: string; sig: string | null | undefined; at: number; context: PlatformContext }>,
): Promise<number> {
  const c = db();
  const todo = items.filter((x): x is { wallet: string; sig: string; at: number; context: PlatformContext } => !!x.sig);
  if (!c || !todo.length) return 0;
  try {
    const tallies = await read([...new Set(todo.map((x) => x.wallet))]);
    let counted = 0;
    for (const x of todo) {
      const t: PlatformTally = tallies.get(x.wallet) ?? { wallet: x.wallet, counts: {}, names: {}, groups: {}, by_context: {}, last: null, sigs: [] };
      if (t.sigs.includes(x.sig)) continue;
      const p = await terminalOf(rpc, x.sig, cache, x.wallet).catch(() => null);
      if (!p) continue;
      t.counts[p.id] = (t.counts[p.id] ?? 0) + 1;
      t.names[p.id] = p.name;
      if (p.group) t.groups[p.group] = (t.groups[p.group] ?? 0) + 1;
      t.by_context[x.context] = (t.by_context[x.context] ?? 0) + 1;
      if (!t.last || x.at >= t.last.at) t.last = { id: p.id, sig: x.sig, at: x.at, context: x.context };
      t.sigs = [...t.sigs, x.sig].slice(-KEEP_SIGS);
      tallies.set(x.wallet, t);
      counted++;
    }
    const rows = [...tallies.values()].map((v) => ({ key: KEY(v.wallet), v, exp: null, updated_at: new Date().toISOString() }));
    for (let i = 0; i < rows.length; i += 200) await c.from("wallet_facts").upsert(rows.slice(i, i + 200), { onConflict: "key" });
    return counted;
  } catch {
    return 0;
  }
}

export interface PlatformStats {
  at: string;
  wallets: number;
  trades: number;
  /** Wallets whose dominant platform is each id, and trades per id. */
  by_wallets: Record<string, number>;
  by_trades: Record<string, number>;
  names: Record<string, string | null>;
  by_context: Record<string, number>;
}

/** Roll every wallet's tally up into one row (`platstats:<day>` and `platstats:latest`). */
export async function rollupPlatforms(): Promise<PlatformStats | null> {
  const c = db();
  if (!c) return null;
  const s: PlatformStats = { at: new Date().toISOString(), wallets: 0, trades: 0, by_wallets: {}, by_trades: {}, names: {}, by_context: {} };
  for (let from = 0; ; from += 1000) {
    const { data, error } = await c.from("wallet_facts").select("v").like("key", "plat:%").order("key").range(from, from + 999);
    if (error) return null;
    for (const r of data ?? []) {
      const t = r.v as PlatformTally;
      const d = dominantPlatform(t);
      if (!d) continue;
      s.wallets++;
      s.by_wallets[d.id] = (s.by_wallets[d.id] ?? 0) + 1;
      for (const [id, n] of Object.entries(t.counts)) {
        s.by_trades[id] = (s.by_trades[id] ?? 0) + n;
        s.trades += n;
        s.names[id] = t.names[id] ?? null;
      }
      for (const [k, n] of Object.entries(t.by_context ?? {})) s.by_context[k] = (s.by_context[k] ?? 0) + n;
    }
    if (!data || data.length < 1000) break;
  }
  const day = s.at.slice(0, 10);
  const now = new Date().toISOString();
  await c.from("wallet_facts").upsert(
    [
      { key: `platstats:${day}`, v: s, exp: null, updated_at: now },
      { key: "platstats:latest", v: s, exp: null, updated_at: now },
    ],
    { onConflict: "key" },
  );
  return s;
}

/** The latest rollup and the daily ones before it (oldest first), for /proof. */
export async function platformStats(days = 30): Promise<{ latest: PlatformStats | null; daily: PlatformStats[] }> {
  const c = db();
  if (!c) return { latest: null, daily: [] };
  try {
    const { data } = await c.from("wallet_facts").select("key, v").like("key", "platstats:%").order("key", { ascending: false }).limit(days + 1);
    const rows = (data ?? []).map((r) => ({ key: String(r.key), v: r.v as PlatformStats }));
    return { latest: rows.find((r) => r.key === "platstats:latest")?.v ?? null, daily: rows.filter((r) => r.key !== "platstats:latest").map((r) => r.v).reverse() };
  } catch {
    return { latest: null, daily: [] };
  }
}
