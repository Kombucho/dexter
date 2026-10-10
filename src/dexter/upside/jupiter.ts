/**
 * Jupiter Tokens API v2: organic score, the sus flag, and mint/freeze authority.
 * Pattern follows the public lite-api search used by hypebiscus-quickdraw (MIT).
 * This is a reimplementation; no source from that project is copied.
 * A failed or blocked response is a null audit, never a throw.
 */

export interface JupiterAudit {
  organic_score: number | null;
  is_sus: boolean | null;
  mint_disabled: boolean | null;
  freeze_disabled: boolean | null;
  error: string | null;
}

const EMPTY = (error: string | null): JupiterAudit => ({ organic_score: null, is_sus: null, mint_disabled: null, freeze_disabled: null, error });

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
    error: null,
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
