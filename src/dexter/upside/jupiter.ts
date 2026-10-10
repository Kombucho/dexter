/**
 * Jupiter Tokens API v2: organic score, the sus flag, and mint/freeze authority.
 * Pattern follows the public lite-api search used by hypebiscus-quickdraw (MIT).
 * This is a reimplementation; no source from that project is copied.
 * A failed or blocked response is a null audit, never a throw.
 */

export interface JupiterAudit {
  organic_score: number | null;
  /** Jupiter `audit.isSus` when the field is present. Omitted on the v2 search payloads checked 2026-10-10, so this stays null. It is never inferred. */
  is_sus: boolean | null;
  mint_disabled: boolean | null;
  freeze_disabled: boolean | null;
  /** Jupiter `audit.topHoldersPercentage`, 0–100. Present on the same payloads that omit isSus. */
  top_holders_pct: number | null;
  dev_mints: number | null;
  dev_balance_pct: number | null;
  /** RugCheck summary `score` (raw). Null when that call did not answer. */
  rugcheck_score: number | null;
  /** RugCheck summary `score_normalised`. Higher is worse. BONK read 7 on 2026-10-10. */
  rugcheck_score_normalised: number | null;
  rugcheck_risks: number | null;
  error: string | null;
}

/** Signals used in place of isSus. None of these is renamed to isSus. */
export interface SusSubstitute {
  is_sus: boolean | null;
  mint_authority_disabled: boolean | null;
  freeze_authority_disabled: boolean | null;
  top_holders_pct: number | null;
  dev_balance_pct: number | null;
  dev_mints: number | null;
  rugcheck_score: number | null;
  rugcheck_score_normalised: number | null;
  rugcheck_risks: number | null;
  sources: string[];
}

const EMPTY = (error: string | null): JupiterAudit => ({
  organic_score: null,
  is_sus: null,
  mint_disabled: null,
  freeze_disabled: null,
  top_holders_pct: null,
  dev_mints: null,
  dev_balance_pct: null,
  rugcheck_score: null,
  rugcheck_score_normalised: null,
  rugcheck_risks: null,
  error,
});

const asBool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
const asNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function parseJupiter(body: unknown, mint: string): JupiterAudit {
  const rows = Array.isArray(body) ? body : body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data) ? (body as { data: unknown[] }).data : null;
  if (!rows) return EMPTY("unexpected shape");
  const hit = rows.find((r) => r && typeof r === "object" && ((r as { id?: string }).id === mint || (r as { address?: string }).address === mint)) ?? rows[0];
  if (!hit || typeof hit !== "object") return EMPTY("no token");
  const o = hit as Record<string, unknown>;
  const audit = (o.audit && typeof o.audit === "object" ? o.audit : {}) as Record<string, unknown>;
  return {
    organic_score: asNum(o.organicScore),
    is_sus: asBool(audit.isSus),
    mint_disabled: asBool(audit.mintAuthorityDisabled),
    freeze_disabled: asBool(audit.freezeAuthorityDisabled),
    top_holders_pct: asNum(audit.topHoldersPercentage),
    dev_mints: asNum(audit.devMints),
    dev_balance_pct: asNum(audit.devBalancePercentage),
    rugcheck_score: null,
    rugcheck_score_normalised: null,
    rugcheck_risks: null,
    error: null,
  };
}

/** RugCheck `/report/summary`. The full report is not required for the score. */
export function parseRugCheck(body: unknown): Pick<JupiterAudit, "rugcheck_score" | "rugcheck_score_normalised" | "rugcheck_risks"> | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const o = body as Record<string, unknown>;
  if (!("score" in o) && !("score_normalised" in o)) return null;
  const risks = Array.isArray(o.risks) ? o.risks.length : null;
  return { rugcheck_score: asNum(o.score), rugcheck_score_normalised: asNum(o.score_normalised), rugcheck_risks: risks };
}

export function susSubstitutes(a: JupiterAudit): SusSubstitute {
  const sources: string[] = [];
  if (a.mint_disabled !== null || a.freeze_disabled !== null || a.top_holders_pct !== null || a.dev_mints !== null || a.dev_balance_pct !== null) sources.push("jupiter_audit");
  if (a.rugcheck_score !== null || a.rugcheck_score_normalised !== null) sources.push("rugcheck_summary");
  return {
    is_sus: a.is_sus,
    mint_authority_disabled: a.mint_disabled,
    freeze_authority_disabled: a.freeze_disabled,
    top_holders_pct: a.top_holders_pct,
    dev_balance_pct: a.dev_balance_pct,
    dev_mints: a.dev_mints,
    rugcheck_score: a.rugcheck_score,
    rugcheck_score_normalised: a.rugcheck_score_normalised,
    rugcheck_risks: a.rugcheck_risks,
    sources,
  };
}

export async function fetchJupiterAudit(mint: string, timeoutMs = 8_000): Promise<JupiterAudit> {
  try {
    const res = await fetch(`https://lite-api.jup.ag/tokens/v2/search?query=${encodeURIComponent(mint)}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return EMPTY(`http ${res.status}`);
    const body = await res.json().catch(() => null);
    return parseJupiter(body, mint);
  } catch (e) {
    return EMPTY(e instanceof Error ? e.message : "unreachable");
  }
}

export async function fetchRugCheck(mint: string, timeoutMs = 8_000): Promise<Pick<JupiterAudit, "rugcheck_score" | "rugcheck_score_normalised" | "rugcheck_risks"> | null> {
  try {
    const res = await fetch(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(mint)}/report/summary`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    return parseRugCheck(body);
  } catch {
    return null;
  }
}

/** Jupiter search plus RugCheck summary. A failure of either leaves that side null. */
export async function fetchTokenSafety(mint: string, timeoutMs = 8_000): Promise<JupiterAudit> {
  const [jup, rug] = await Promise.all([fetchJupiterAudit(mint, timeoutMs), fetchRugCheck(mint, timeoutMs)]);
  if (!rug) return jup;
  return { ...jup, rugcheck_score: rug.rugcheck_score, rugcheck_score_normalised: rug.rugcheck_score_normalised, rugcheck_risks: rug.rugcheck_risks };
}
