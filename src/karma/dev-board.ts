import { readCorpus } from "./corpus";
import { db } from "./db";
import { devTrust, type DevReport } from "./dev-karma";
import type { Grade } from "./types";

/**
 * The devs board: every dev Karma has graded, as devs (their launches), not callers. Two sources:
 *   - every dev anyone has looked up (wallet_facts `devrep:<wallet>`, written by /api/dev), newest record wins;
 *   - the dev-norm sample (seed/dev_sample.json, the devs the priors were measured on), graded from their stored
 *     launches with the same devTrust, for devs nobody has looked up yet.
 */

export interface DevRow {
  wallet: string;
  grade: Grade;
  title: string;
  karma: number;
  launches: number;
  capped: boolean;
  settled: number;
  dumps: number;
  bought: number;
  graduated: number;
  bundles: number;
  checked: number;
  verdict: string;
  last_launch: number | null;
  source: "looked up" | "dev norm sample";
}

type SampleDev = { wallet: string; launches: number; capped: boolean; detail: Array<{ created: number; settled: boolean; graduated: boolean; dev_bought: boolean; dumped: boolean; bundled: boolean | null }> };

function fromSample(): DevRow[] {
  try {
    const d = JSON.parse(readCorpus("seed", "dev_sample.json")) as { devs: SampleDev[] };
    return d.devs.flatMap((v) => {
      const s = v.detail.filter((l) => l.settled);
      const counts = {
        settled: s.length,
        graduated: v.detail.filter((l) => l.graduated).length,
        dumps: s.filter((l) => l.dumped).length,
        bought: s.filter((l) => l.dev_bought).length,
        bundles: v.detail.filter((l) => l.bundled === true).length,
        checked: v.detail.filter((l) => l.bundled !== null).length,
      };
      const t = devTrust(counts);
      if (!t || counts.settled < 3) return [];
      return [{
        wallet: v.wallet, grade: t.grade, title: t.title, karma: t.karma, launches: v.launches, capped: v.capped, ...counts,
        verdict: t.verdict, last_launch: Math.max(...v.detail.map((l) => l.created)), source: "dev norm sample" as const,
      }];
    });
  } catch {
    return [];
  }
}

async function fromStore(): Promise<DevRow[]> {
  const c = db();
  if (!c) return [];
  const { data } = await c.from("wallet_facts").select("v").like("key", "devrep:%").limit(5000).then((r) => r, () => ({ data: null }));
  return ((data ?? []) as Array<{ v: DevReport | { not_a_dev: true } }>).flatMap(({ v }) => {
    if (!v || "not_a_dev" in v || !v.trust) return [];
    return [{
      wallet: v.wallet, grade: v.trust.grade, title: v.trust.title, karma: v.trust.karma, launches: v.launches, capped: v.capped,
      settled: v.settled, dumps: v.dumps, bought: v.bought, graduated: v.graduated, bundles: v.bundles, checked: v.checked,
      verdict: v.trust.verdict, last_launch: v.recent?.[0]?.created ?? null, source: "looked up" as const,
    }];
  });
}

let _cache: { at: number; rows: DevRow[] } | null = null;

/** Looked-up devs first (fresher), then sample devs nobody has looked up. Kept 5 minutes per instance. */
export async function devBoard(): Promise<DevRow[]> {
  if (_cache && Date.now() - _cache.at < 300_000) return _cache.rows;
  const stored = await fromStore();
  const seen = new Set(stored.map((r) => r.wallet));
  const rows = [...stored, ...fromSample().filter((r) => !seen.has(r.wallet))];
  _cache = { at: Date.now(), rows };
  return rows;
}
