import type { KV } from "./cache";
import { MemoryCache } from "./cache";
import { db } from "./db";

/**
 * The engine's cache with a durable tier for facts that never change once known: when a wallet was born,
 * who funded it, what a finalized transaction did. Those are the expensive reads (history at ~1 call/s on a
 * keyless RPC) and the same wallets recur across coins, so a scan that runs out of time leaves its work here
 * and the next pass, cron or visitor, starts from it. Everything else (prices, pools, balances) stays
 * in-process, where staleness is bounded by its TTL.
 *
 * Table: wallet_facts (db/schema.sql). Missing table or any DB error turns the durable tier off for the
 * process and the cache behaves exactly like MemoryCache.
 */
const DURABLE = /^(wsetup|origin|funder|clfunder|entrytx|hbledger1|delta2|wtrades|launcht|gkline|gtag|dexread|wsends|lcoin):/;

/** Reads and writes arriving within BATCH_MS go to the table as one query: a coin scan asks for a few hundred facts
 *  at once (measured 23 Oct 2026: 328 one-row reads, 60-70 in flight, the scan's first 45 s gone before any RPC). */
const BATCH_MS = 8;
const READ_CHUNK = 80; // keys ride in the URL: ~5 kB a query
const WRITE_CHUNK = 200;

type Row = { key: string; v: unknown; exp: string | null; updated_at: string };

export class FactCache implements KV {
  private readonly mem = new MemoryCache();
  private off = false;
  private reads = new Map<string, Array<(v: unknown) => void>>();
  private readTimer: ReturnType<typeof setTimeout> | null = null;
  private writes = new Map<string, { row: Row; done: Array<() => void> }>();
  private writeTimer: ReturnType<typeof setTimeout> | null = null;

  async get<T>(key: string): Promise<T | undefined> {
    const hit = await this.mem.get<T>(key);
    if (hit !== undefined || this.off || !DURABLE.test(key)) return hit;
    if (!db()) return undefined;
    // A write for this key still queued is the freshest value.
    const queued = this.writes.get(key);
    if (queued) return queued.row.v as T;
    return new Promise<T | undefined>((resolve) => {
      const waiting = this.reads.get(key);
      if (waiting) waiting.push(resolve as (v: unknown) => void);
      else this.reads.set(key, [resolve as (v: unknown) => void]);
      this.readTimer ??= setTimeout(() => void this.flushReads(), BATCH_MS);
    });
  }

  private async flushReads(): Promise<void> {
    this.readTimer = null;
    const batch = this.reads;
    this.reads = new Map();
    const keys = [...batch.keys()];
    const found = new Map<string, unknown>();
    const c = db();
    for (let i = 0; c && i < keys.length; i += READ_CHUNK) {
      try {
        const { data, error } = await c.from("wallet_facts").select("key, v, exp").in("key", keys.slice(i, i + READ_CHUNK));
        if (error) { this.fail(error.message); continue; }
        for (const r of (data ?? []) as Array<{ key: string; v: unknown; exp: string | null }>) {
          if (r.exp && new Date(r.exp).getTime() < Date.now()) continue;
          found.set(r.key, r.v);
        }
      } catch (e) {
        this.fail(String(e));
      }
    }
    for (const [key, resolvers] of batch) {
      const v = found.get(key);
      if (v !== undefined) await this.mem.set(key, v);
      for (const r of resolvers) r(v);
    }
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    await this.mem.set(key, value, ttlSeconds);
    if (this.off || !DURABLE.test(key) || !db()) return;
    const exp = ttlSeconds ? new Date(Date.now() + ttlSeconds * 1000).toISOString() : null;
    const row: Row = { key, v: value, exp, updated_at: new Date().toISOString() };
    return new Promise<void>((resolve) => {
      // One row per key per upsert (Postgres refuses the same row twice): the later value wins.
      const prev = this.writes.get(key);
      this.writes.set(key, { row, done: [...(prev?.done ?? []), resolve] });
      this.writeTimer ??= setTimeout(() => void this.flushWrites(), BATCH_MS);
    });
  }

  private async flushWrites(): Promise<void> {
    this.writeTimer = null;
    const batch = [...this.writes.values()];
    this.writes = new Map();
    const c = db();
    for (let i = 0; c && i < batch.length; i += WRITE_CHUNK) {
      try {
        const { error } = await c.from("wallet_facts").upsert(batch.slice(i, i + WRITE_CHUNK).map((b) => b.row), { onConflict: "key" });
        if (error) this.fail(error.message);
      } catch (e) {
        this.fail(String(e));
      }
    }
    for (const b of batch) for (const d of b.done) d();
  }

  /**
   * Only a missing table turns the durable tier off. A scan fires dozens of reads and writes at once, and on
   * the free tier a few time out: those just miss this one fact (6 Oct: a blanket off-switch kept 2 facts
   * from a whole cron run).
   */
  private fail(why: string): undefined {
    if (/could not find the table|relation .* does not exist|PGRST205|42P01/i.test(why)) {
      if (!this.off) console.warn(`[fact-cache] durable tier off: ${why.slice(0, 120)}`);
      this.off = true;
    }
    return undefined;
  }
}

/**
 * Karma remembers: no fact ages out, and an old holder ledger (hbledger1:) is kept even past its exp. Only the
 * throwaway caches go once expired: 5-minute coin snapshots (coinnow:) and read markers (read:). A grading round's
 * scratch rows (wsetup:) are trimExpiredPumpRows' job. For the daily cron; 0 on no-op/error.
 */
export async function trimExpiredFacts(): Promise<number> {
  const c = db();
  if (!c) return 0;
  let n = 0;
  for (const prefix of ["coinnow:%", "read:%"]) {
    const { count } = await c.from("wallet_facts").delete({ count: "exact" }).like("key", prefix).lt("exp", new Date().toISOString()).then((r) => r, () => ({ count: 0 }));
    n += count ?? 0;
  }
  return n;
}
