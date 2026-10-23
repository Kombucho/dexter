import { db } from "./db";

/**
 * Relationships between wallets, as records of their own. Sightings (wallet-memory.ts) say what one wallet did;
 * a relation says how two wallets are tied, how sure we are, and what it rests on. Every edge is written on both
 * wallets (`dir` out on the actor, in on the other), so either side reads the tie with one key.
 *
 * Rows live in wallet_facts under `rel:<wallet>` (no expiry). They are rebuilt whole by scripts/relations.ts from
 * the lead-up rounds, the deep funder reads, /proof's crews and wallet memory; nothing on a page writes them.
 */

export type RelationKind =
  /** Trades in the 30 minutes before the other wallet (a caller) apes, past chance. out = the early wallet. */
  | "precedes"
  /** Buys within seconds of the other wallet's buy, past chance: a copy bot or a shadow. out = the follower. */
  | "follows"
  /** Arrives with the other wallet before the same caller, call after call (a lead-up peer group). Symmetric. */
  | "peer"
  /** Paid the other wallet's first SOL. out = the funder. Never written for an exchange or service funder. */
  | "funded"
  /** Proven side wallet of a caller: funded by them, or moved SOL to or from them. out = the side wallet. */
  | "side_wallet"
  /** Bundled the same launches as the other wallet (a /proof crew). Symmetric. */
  | "crew";

/** pattern: a statistical tie (past a Bonferroni bar, against a shuffled null). proven: an on-chain transaction. */
export type RelationTier = "pattern" | "proven";

export interface Relation {
  kind: RelationKind;
  other: string;
  /** Who acts: out = this wallet did it to `other`; in = `other` did it to this wallet; null = symmetric. */
  dir: "out" | "in" | null;
  tier: RelationTier;
  /** What the edge stands on: conclusion ids, `call:<caller>:<mint>`, transaction signatures, launch mints. */
  premises: string[];
  /** The role the round assigned (front_runner, early_holder, seller...), when there is one. */
  role?: string | null;
  /** The numbers behind it (k of n calls, p, SOL), small and flat. */
  stats?: Record<string, number | string | null>;
  source: "lead-up" | "funder" | "proof" | "memory";
}

const KEY = (wallet: string) => `rel:${wallet}`;
const MAX_PREMISES = 20;
const MAX_PER_WALLET = 300;
const same = (a: Relation, b: Relation) => a.kind === b.kind && a.other === b.other && a.dir === b.dir;

/** A wallet's relations (absent = none known). Page reader: a failed read is an empty answer, never an error. */
export async function getRelations(wallets: string[]): Promise<Map<string, Relation[]>> {
  const out = new Map<string, Relation[]>();
  const c = db();
  if (!c || !wallets.length) return out;
  try {
    for (let i = 0; i < wallets.length; i += 150) {
      const { data, error } = await c.from("wallet_facts").select("key, v").in("key", wallets.slice(i, i + 150).map(KEY));
      if (error) return out;
      for (const r of data ?? []) out.set(String(r.key).slice(4), (r.v as { relations: Relation[] }).relations ?? []);
    }
  } catch {}
  return out;
}

/** Every relation row, for the rebuild. Throws on a failed or partial read (the /proof lesson, 18 Oct). */
export async function listRelations(): Promise<Map<string, Relation[]>> {
  const out = new Map<string, Relation[]>();
  const c = db();
  if (!c) throw new Error("relations: no store configured");
  for (let from = 0; ; from += 1000) {
    const { data, error } = await c.from("wallet_facts").select("key, v").like("key", "rel:%").order("key").range(from, from + 999);
    if (error) throw new Error(`relations read failed at row ${from}: ${error.message}`);
    for (const r of data ?? []) out.set(String(r.key).slice(4), (r.v as { relations: Relation[] }).relations ?? []);
    if (!data || data.length < 1000) break;
  }
  return out;
}

/**
 * One edge, both ends: `a` acts on `b` (or, symmetric, they share it). Returns the two half-edges keyed by wallet,
 * for `writeRelations`.
 */
export function edge(
  a: string,
  b: string,
  e: Omit<Relation, "other" | "dir">,
  symmetric = false,
): Array<{ wallet: string; r: Relation }> {
  const premises = [...new Set(e.premises)].slice(0, MAX_PREMISES);
  return [
    { wallet: a, r: { ...e, premises, other: b, dir: symmetric ? null : "out" } },
    { wallet: b, r: { ...e, premises, other: a, dir: symmetric ? null : "in" } },
  ];
}

/**
 * Replace every wallet's relations with `items`, keeping nothing from before: the rebuild owns the whole set.
 * Wallets that had relations and now have none get an empty row, so a dropped edge disappears. Duplicate half-edges
 * merge: the proven tier wins, premises union. Throws on a failed write.
 */
export async function writeRelations(items: Array<{ wallet: string; r: Relation }>, before: Map<string, Relation[]>): Promise<number> {
  const c = db();
  if (!c) throw new Error("relations: no store configured");
  const byWallet = new Map<string, Relation[]>();
  for (const { wallet, r } of items) {
    if (wallet === r.other) continue;
    const list = byWallet.get(wallet) ?? [];
    const i = list.findIndex((x) => same(x, r));
    if (i < 0) list.push(r);
    else {
      const x = list[i];
      list[i] = {
        ...x,
        tier: x.tier === "proven" || r.tier === "proven" ? "proven" : "pattern",
        premises: [...new Set([...x.premises, ...r.premises])].slice(0, MAX_PREMISES),
        role: x.role ?? r.role ?? null,
        stats: { ...(r.stats ?? {}), ...(x.stats ?? {}) },
        source: x.tier === "proven" ? x.source : r.source,
      };
    }
    byWallet.set(wallet, list);
  }
  for (const w of before.keys()) if (!byWallet.has(w)) byWallet.set(w, []);
  const rank = (r: Relation) => (r.tier === "proven" ? 0 : 1);
  const now = new Date().toISOString();
  const rows = [...byWallet].map(([wallet, list]) => ({
    key: KEY(wallet),
    v: { wallet, relations: list.sort((a, b) => rank(a) - rank(b)).slice(0, MAX_PER_WALLET) },
    exp: null,
    updated_at: now,
  }));
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await c.from("wallet_facts").upsert(rows.slice(i, i + 200), { onConflict: "key" });
    if (error) throw new Error(`relations write failed at row ${i}: ${error.message}`);
  }
  return rows.length;
}
