import { db } from "./db";
import { DEV_PRIORS } from "./scoring.config";
import type { DevReport, DevStanding } from "./dev-karma";
import type { Grade } from "./types";

/**
 * The devs board: every dev Karma has graded, as devs (their launches), not callers: every dev anyone has looked up
 * (wallet_facts `devrep:<wallet>`, written by /api/dev). Only reports on the current model are listed; an older one
 * comes back once it's re-scored (scripts/dev-rescore.ts, or anyone opening that dev). The v1 calibration sample
 * isn't listed: it has no all-time highs, so it can't say which launches drew buyers.
 */

export interface DevRow {
  wallet: string;
  /** Null when the dev has a standing instead of a letter. */
  grade: Grade | null;
  title: string;
  karma: number | null;
  launches: number;
  capped: boolean;
  settled: number;
  drew: number;
  dumps: number;
  bought: number;
  graduated: number;
  bundles: number;
  checked: number;
  /** No letter: launchpad, factory, service, too_few. Null when graded. */
  standing: DevStanding["kind"] | null;
  verdict: string;
  last_launch: number | null;
}

async function fromStore(): Promise<DevRow[]> {
  const c = db();
  if (!c) return [];
  const { data } = await c.from("wallet_facts").select("v").like("key", "devrep:%").limit(5000).then((r) => r, () => ({ data: null }));
  return ((data ?? []) as Array<{ v: DevReport | { not_a_dev: true } }>).flatMap(({ v }) => {
    if (!v || "not_a_dev" in v || v.model !== DEV_PRIORS.version || !(v.trust || v.standing)) return [];
    const t = v.trust;
    return [{
      wallet: v.wallet, grade: t?.grade ?? null, title: t?.title ?? v.standing!.label, karma: t?.karma ?? null, launches: v.launches, capped: v.capped,
      settled: v.settled, drew: v.drew ?? 0, dumps: v.dumps, bought: v.bought, graduated: v.graduated, bundles: v.bundles, checked: v.checked,
      standing: v.standing?.kind ?? null, verdict: t?.verdict ?? v.standing!.text, last_launch: v.recent?.[0]?.created ?? null,
    }];
  });
}

let _cache: { at: number; rows: DevRow[] } | null = null;

/** Kept 5 minutes per instance. */
export async function devBoard(): Promise<DevRow[]> {
  if (_cache && Date.now() - _cache.at < 300_000) return _cache.rows;
  const rows = await fromStore();
  _cache = { at: Date.now(), rows };
  return rows;
}
