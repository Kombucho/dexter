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
/**
 * A report built from pump.fun's Developer API (callouts or positions read live, `scan.pump_live`) lives under
 * `callrep24:` (the name is from when it expired after 24h; kept for good since 3 Nov 2026: Karma reworks it and keeps
 * it for the record). `callrep:` rows written before the key (30 Oct 2026) stay as they were beside it, never rewritten
 * from API data. Pages, the board and pull-live read both, the newer report winning.
 */
const LIVE_KEY = (wallet: string) => `callrep24:${wallet}`;
/**
 * Every settled call Karma ever graded for a wallet, one per coin, newest read winning (`callarch:<wallet>`). A report
 * only carries calls inside its 90-day window, so without this a caller's older calls would drop off on each refresh.
 */
const ARCHIVE_KEY = (wallet: string) => `callarch:${wallet}`;
const unexpired = (exp: string | null | undefined) => !exp || new Date(exp).getTime() > Date.now();

export async function getStoredCallerReport(wallet: string): Promise<CallerReport | null> {
  const c = db();
  if (!c) return null;
  try {
    const { data, error } = await c.from("wallet_facts").select("key, v, exp").in("key", [LIVE_KEY(wallet), KEY(wallet)]);
    if (error || !data) return null;
    const live = data.find((r) => r.key === LIVE_KEY(wallet) && unexpired(r.exp))?.v as CallerReport | undefined;
    const kept = data.find((r) => r.key === KEY(wallet))?.v as CallerReport | undefined;
    // Both kept for good: the newer report wins.
    return (live && kept ? (Number(live.computed_at) >= Number(kept.computed_at) ? live : kept) : live ?? kept) ?? null;
  } catch {
    return null;
  }
}

export async function putStoredCallerReport(report: CallerReport): Promise<boolean> {
  const c = db();
  if (!c) return false;
  try {
    const now = new Date();
    await archiveCalls(report);
    if ((report.scan as { pump_live?: number } | undefined)?.pump_live) {
      const { error } = await c.from("wallet_facts").upsert(
        { key: LIVE_KEY(report.wallet), v: report, exp: null, updated_at: now.toISOString() },
        { onConflict: "key" },
      );
      return !error;
    }
    const { error } = await c
      .from("wallet_facts")
      .upsert({ key: KEY(report.wallet), v: report, exp: null, updated_at: now.toISOString() }, { onConflict: "key" });
    return !error;
  } catch {
    return false;
  }
}

/** Merge a report's settled calls into the wallet's archive. Best effort: a failure never blocks the report's own write. */
async function archiveCalls(report: CallerReport): Promise<void> {
  const c = db();
  const settled = report.tokens.filter((t) => t.status === "scored");
  if (!c || !settled.length) return;
  try {
    const key = ARCHIVE_KEY(report.wallet);
    const { data } = await c.from("wallet_facts").select("v").eq("key", key).maybeSingle();
    const byMint = new Map(((data?.v as { tokens?: CallerReport["tokens"] } | null)?.tokens ?? []).map((t) => [t.mint, t]));
    for (const t of settled) byMint.set(t.mint, t);
    await c.from("wallet_facts").upsert(
      { key, v: { wallet: report.wallet, kind: report.kind, tokens: [...byMint.values()] }, exp: null, updated_at: new Date().toISOString() },
      { onConflict: "key" },
    );
  } catch {
    // the report itself still saves
  }
}

/** Deletes the caller-grading scratch rows past their time (wsetup:, a round's setup kept 15 minutes). For the daily cron. */
export async function trimExpiredPumpRows(): Promise<number> {
  const c = db();
  if (!c) return 0;
  const { count } = await c.from("wallet_facts").delete({ count: "exact" }).like("key", "wsetup:%").lt("exp", new Date().toISOString()).then((r) => r, () => ({ count: 0 }));
  return count ?? 0;
}

/** Every stored report, oldest-updated first, paged. For the pull script. */
export async function listStoredCallerReports(): Promise<CallerReport[]> {
  const c = db();
  if (!c) return [];
  // A wallet with a live report and a frozen pre-key one: the newer report wins.
  const byWallet = new Map<string, CallerReport>();
  for (const prefix of ["callrep:%", "callrep24:%"]) for (let from = 0; ; from += 500) {
    const { data, error } = await c
      .from("wallet_facts")
      .select("v")
      .like("key", prefix)
      .order("key")
      .range(from, from + 499);
    if (error) throw new Error(error.message);
    for (const r of (data ?? []) as Array<{ v: CallerReport }>) {
      const prev = byWallet.get(r.v.wallet);
      if (!prev || Number(prev.computed_at) < Number(r.v.computed_at)) byWallet.set(r.v.wallet, r.v);
    }
    if (!data || data.length < 500) break;
  }
  return [...byWallet.values()];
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
    for (const prefix of ["callrep:%", "callrep24:%"]) for (let from = 0; ; from += 1000) {
      const { data, error } = await c
        .from("wallet_facts")
        .select("exp, wallet:v->>wallet, handle:v->>handle, computed_at:v->computed_at, trust:v->trust, dumps:v->score->dumps, rugs:v->score->rugs, wins:v->score->wins, verdict:v->score->>verdict, kind:v->>kind")
        .like("key", prefix)
        .order("key")
        .range(from, from + 999);
      if (error) return null;
      for (const r of (data ?? []) as Array<Record<string, unknown>>) {
        // The board ranks callers; wallets graded on their own buys (apes) live on their cards only.
        if (r.kind === "apes" || !unexpired(r.exp as string | null)) continue;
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
    // A wallet with a live (24h) row and a lasting one: the newer read wins.
    const byWallet = new Map<string, (typeof out)[number]>();
    for (const r of out) if ((byWallet.get(r.wallet)?.computed_at ?? -1) < r.computed_at) byWallet.set(r.wallet, r);
    return [...byWallet.values()];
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
      .select("exp, wallet:v->>wallet, handle:v->>handle, computed_at:v->computed_at, trust:v->trust, dumps:v->score->dumps, rugs:v->score->rugs, wins:v->score->wins, verdict:v->score->>verdict, kind:v->>kind")
      .in("key", wallets.flatMap((w) => [`callrep:${w}`, LIVE_KEY(w)]));
    if (error) return out;
    for (const r of (data ?? []) as Array<Record<string, unknown>>) {
      if (!unexpired(r.exp as string | null) || (out.get(r.wallet as string)?.computed_at ?? -1) >= Number(r.computed_at)) continue;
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
