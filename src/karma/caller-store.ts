import { db } from "./db";
import type { CallerReport } from "./callouts";

/**
 * Every wallet anyone looks up gets its callouts scored live, and the report is kept here: each visit grows
 * the corpus instead of being thrown away. Rows live in wallet_facts under `callrep:<wallet>` (no expiry), so
 * no migration was needed; `npm run pull-live` folds them into validation/ for the boards.
 *
 * Defensive like the rest of db.ts: unconfigured or erroring → null / no-op, never a broken page.
 */
const KEY = (wallet: string) => `callrep:${wallet}`;

export async function getStoredCallerReport(wallet: string): Promise<CallerReport | null> {
  const c = db();
  if (!c) return null;
  try {
    const { data, error } = await c.from("wallet_facts").select("v").eq("key", KEY(wallet)).maybeSingle();
    if (error || !data) return null;
    return data.v as CallerReport;
  } catch {
    return null;
  }
}

export async function putStoredCallerReport(report: CallerReport): Promise<boolean> {
  const c = db();
  if (!c) return false;
  try {
    const { error } = await c
      .from("wallet_facts")
      .upsert({ key: KEY(report.wallet), v: report, exp: null, updated_at: new Date().toISOString() }, { onConflict: "key" });
    return !error;
  } catch {
    return false;
  }
}

/** Every stored report, oldest-updated first, paged. For the pull script. */
export async function listStoredCallerReports(): Promise<CallerReport[]> {
  const c = db();
  if (!c) return [];
  const out: CallerReport[] = [];
  for (let from = 0; ; from += 500) {
    const { data, error } = await c
      .from("wallet_facts")
      .select("v")
      .like("key", "callrep:%")
      .order("key")
      .range(from, from + 499);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []).map((r) => r.v as CallerReport));
    if (!data || data.length < 500) break;
  }
  return out;
}

/**
 * Just what a board row needs from every stored report (no token receipts), so merging the whole live
 * corpus into the board is one light query. Null when the store is unconfigured or erroring.
 */
export async function listStoredBoardReports(): Promise<Array<{ wallet: string; handle: string | null; computed_at: number; trust: unknown; score: unknown }> | null> {
  const c = db();
  if (!c) return null;
  try {
    const out: Array<{ wallet: string; handle: string | null; computed_at: number; trust: unknown; score: unknown }> = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await c
        .from("wallet_facts")
        .select("wallet:v->>wallet, handle:v->>handle, computed_at:v->computed_at, trust:v->trust, dumps:v->score->dumps, rugs:v->score->rugs, wins:v->score->wins, verdict:v->score->>verdict, kind:v->>kind")
        .like("key", "callrep:%")
        .order("key")
        .range(from, from + 999);
      if (error) return null;
      for (const r of (data ?? []) as Array<Record<string, unknown>>) {
        // The board ranks callers; wallets graded on their own buys (apes) live on their cards only.
        if (r.kind === "apes") continue;
        out.push({
          wallet: r.wallet as string,
          handle: (r.handle as string | null) ?? null,
          computed_at: Number(r.computed_at),
          trust: r.trust ?? undefined,
          score: { dumps: r.dumps, rugs: r.rugs, wins: r.wins, verdict: r.verdict },
        });
      }
      if (!data || data.length < 1000) break;
    }
    return out;
  } catch {
    return null;
  }
}

/** The board projection for just these wallets (one query), keyed by wallet. Empty when unconfigured or erroring. */
export async function getStoredBoardReportsFor(wallets: string[]): Promise<Map<string, { wallet: string; handle: string | null; computed_at: number; trust: unknown; score: unknown }>> {
  const out = new Map<string, { wallet: string; handle: string | null; computed_at: number; trust: unknown; score: unknown }>();
  const c = db();
  if (!c || !wallets.length) return out;
  try {
    const { data, error } = await c
      .from("wallet_facts")
      .select("wallet:v->>wallet, handle:v->>handle, computed_at:v->computed_at, trust:v->trust, dumps:v->score->dumps, rugs:v->score->rugs, wins:v->score->wins, verdict:v->score->>verdict, kind:v->>kind")
      .in("key", wallets.map((w) => `callrep:${w}`));
    if (error) return out;
    for (const r of (data ?? []) as Array<Record<string, unknown>>) {
      out.set(r.wallet as string, {
        wallet: r.wallet as string,
        handle: (r.handle as string | null) ?? null,
        computed_at: Number(r.computed_at),
        trust: r.trust ?? undefined,
        score: { dumps: r.dumps, rugs: r.rugs, wins: r.wins, verdict: r.verdict },
      });
    }
  } catch {
    // board falls back to the committed corpus
  }
  return out;
}
