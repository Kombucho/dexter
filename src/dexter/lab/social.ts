import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * The social layer from pump.fun callouts (Karma's infrastructure: frontend-api-v3 mint-positions, the per-coin
 * callout feed). pump.fun geo-blocks this machine, so this runs with Pedro's VPN on.
 *
 * Every callout carries calloutTimestamp and calledOutAtMcap, so only callouts made BEFORE a zone ended count:
 * leak-safe by construction. Unlike Karma's validation corpus (733 callers partly harvested from top earners),
 * this counts EVERY caller on the coin, which removes the selection-on-outcome caveat.
 *
 * Pacing: Cloudflare bans an IP after ~1,000 requests in an hour (Karma memory), so ≥ PACE_MS between requests
 * and a long pause on 429/1015. Resumable: coins already harvested are skipped.
 */
const LAB = path.join(process.cwd(), "data", "lab");
const OUT = path.join(LAB, "social_callouts.jsonl");
const PACE_MS = 2_000;
const PAGE = 50;
const MAX_PAGES = 40;
const HEADERS = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36", Origin: "https://pump.fun", Referer: "https://pump.fun/" };

export interface Callout {
  t: number;
  wallet: string;
  user: string | null;
  x: string | null;
  mcap: number | null;
}

let last = 0;
async function get(url: string): Promise<{ positions?: { walletAddress: string; userName?: string; xUsername?: string | null; callout?: { calloutTimestamp?: string; calledOutAtMcap?: number } }[]; hasMore?: boolean } | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = last + PACE_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (r?.status === 429 || r?.status === 403) {
      await new Promise((res) => setTimeout(res, 60_000 * (attempt + 1)));
      continue;
    }
    if (!r?.ok) return null;
    return (await r.json().catch(() => null)) as never;
  }
  return null;
}

/** Callouts on `mint`, newest first, back to `since` (unix s). */
export async function coinCallouts(mint: string, since: number): Promise<Callout[] | null> {
  const out: Callout[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const j = await get(`https://frontend-api-v3.pump.fun/mint-positions/${mint}?sortBy=LATEST&withThesis=true&limit=${PAGE}&page=${page}`);
    if (!j) return page === 0 ? null : out;
    // pump.fun ignores `offset`; `page` is 0-indexed and pages are disjoint, newest first (checked 27 Sep).
    for (const p of j.positions ?? []) {
      const ts = p.callout?.calloutTimestamp ? Math.floor(Date.parse(p.callout.calloutTimestamp) / 1000) : null;
      if (ts === null) continue;
      out.push({ t: ts, wallet: p.walletAddress, user: p.userName ?? null, x: p.xUsername ?? null, mcap: p.callout?.calledOutAtMcap ?? null });
    }
    const oldest = Math.min(...out.map((c) => c.t));
    if (!j.hasMore || !(j.positions ?? []).length || oldest < since) break;
  }
  return out;
}

/** Karma grades by wallet (validation/*.json), for splitting callers into clean vs dumpers. */
let grades: Map<string, string> | null = null;
function karmaGrades(): Map<string, string> {
  if (grades) return grades;
  grades = new Map();
  try {
    const dir = path.join(process.env.HOME ?? "", "Desktop", "03_Code", "Karma", "validation");
    for (const f of readdirSync(dir))
      if (f.endsWith(".json"))
        try {
          const j = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
          if (j.wallet && j.trust?.grade) grades.set(j.wallet, j.trust.grade);
        } catch {}
  } catch {}
  return grades;
}

let cache: Map<string, Callout[]> | null = null;
export function socialFeatures(mint: string, zoneTo: number): Record<string, number | null> {
  if (!cache) {
    cache = new Map();
    if (existsSync(OUT)) for (const l of readFileSync(OUT, "utf8").trim().split("\n").filter(Boolean)) {
      const j = JSON.parse(l);
      cache.set(j.mint, j.callouts);
    }
  }
  const all = cache.get(mint);
  if (!all) return { s_callouts_24h: null, s_callouts_72h: null, s_callers_24h: null, s_x_callers_24h: null, s_first_call_h: null, s_clean_callers_72h: null, s_dumper_callers_72h: null };
  const before = all.filter((c) => c.t < zoneTo);
  const within = (h: number) => before.filter((c) => c.t >= zoneTo - h * 3600);
  const g = karmaGrades();
  const w72 = within(72);
  return {
    s_callouts_24h: within(24).length,
    s_callouts_72h: w72.length,
    s_callers_24h: new Set(within(24).map((c) => c.wallet)).size,
    s_x_callers_24h: new Set(within(24).filter((c) => c.x).map((c) => c.wallet)).size,
    s_first_call_h: before.length ? +((zoneTo - Math.min(...before.map((c) => c.t))) / 3600).toFixed(1) : null,
    s_clean_callers_72h: new Set(w72.filter((c) => ["S", "A", "B"].includes(g.get(c.wallet) ?? "")).map((c) => c.wallet)).size,
    s_dumper_callers_72h: new Set(w72.filter((c) => ["D", "F"].includes(g.get(c.wallet) ?? "")).map((c) => c.wallet)).size,
  };
}

async function main() {
  // Coins in the blind population, and how far back each needs callouts (earliest zone − 72h).
  const need = new Map<string, number>();
  for (const f of ["blind3_features.jsonl", "blind2_features.jsonl"]) {
    const p = path.join(LAB, f);
    if (!existsSync(p)) continue;
    for (const l of readFileSync(p, "utf8").trim().split("\n")) {
      const j = JSON.parse(l);
      const zf = Number(j.key.split(":")[2]);
      need.set(j.mint, Math.min(need.get(j.mint) ?? Infinity, zf - 72 * 3600));
    }
    break;
  }
  const done = new Set(existsSync(OUT) ? readFileSync(OUT, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).mint) : []);
  const todo = [...need].filter(([m]) => !done.has(m) && m.endsWith("pump"));
  console.log(`social layer: ${todo.length} pump.fun coins to harvest (${done.size} done; non-pump mints have no pump.fun callouts)`);
  let i = 0;
  let calls = 0;
  for (const [mint, since] of todo) {
    const cs = await coinCallouts(mint, since);
    if (cs === null) {
      console.log(`  ${mint.slice(0, 8)} unreadable (VPN off? rate-limited?)`);
      continue;
    }
    appendFileSync(OUT, JSON.stringify({ mint, callouts: cs }) + "\n");
    calls += cs.length;
    if (++i % 25 === 0) console.log(`  ${i}/${todo.length} coins · ${calls} callouts`);
  }
  console.log(`done: ${i} coins, ${calls} callouts`);
}

if (process.argv[1]?.endsWith("social.ts")) main();
