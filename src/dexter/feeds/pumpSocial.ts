import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { cache } from "../rpc";

/**
 * THE PUMP.FUN SOCIAL FEED of a coin, with the karma of its BIG callers (Pedro, 3 Oct: "include pump social feed and
 * karma of callers, only like big callers not small ones").
 *
 * Feed: frontend-api-v3 /mint-positions/<mint> lists every callout on the coin as a position (who, X handle, USD
 * bought, still held, P&L, the call's mcap, multiple since, thesis, likes/views). Answers without the VPN on 3 Oct.
 *
 * Big caller: bought >= BIG_USD, or Karma-graded (n >= 8), or a verified account with an X handle. Small callers
 * only count in the totals (3 Oct: DUST's median callout was a $35 position).
 *
 * Karma: Karma's graded validation corpus (733 callers, 316 with n >= 8) when the wallet is in it; it covered 0 of
 * DUST's 121 callers and 7 of $AI's 185. So every big caller also gets a LIVE track record from their last 30 calls
 * (/callout/list/<wallet>), counting only calls older than RECORD_MIN_AGE_H: 2x rate (max multiple >= 2), median max
 * multiple, collapse rate (multiple now < 0.3). That is a raw record, not Karma's graded score, and it is labelled so.
 *
 * Pacing: pump.fun's Cloudflare bans past ~1,000 requests an hour, so >= PACE_MS between calls, records cached 6h.
 */
const API = "https://frontend-api-v3.pump.fun";
const HEADERS = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36", Origin: "https://pump.fun", Referer: "https://pump.fun/" };
const PACE_MS = 1_200;
const BIG_USD = 1_000;
const MAX_PAGES = 3; // newest first, stop at the window's edge
/** Only callouts of the last WINDOW_H hours (Pedro, 4 Oct: "for the pumpfun calls apply a last 2 hours only filter"). */
const WINDOW_H = 2;
const RECORD_MIN_AGE_H = 6;
const KARMA_DIR = process.env.KARMA_DIR ?? path.join(process.env.HOME ?? "", "Desktop", "03_Code", "Karma");

type P = Record<string, any>;
let next = 0;
// 28 Oct: pump.fun answers 403 (Cloudflare, since 23 Oct) in 0.2 s, and the 429 backoff below turned that into ~31 s of
// every deep read for nothing. A 403 is a block, not a throttle: stop asking for the rest of the run
let blocked = false;
async function get<T>(p: string): Promise<T | null> {
  if (blocked) return null;
  for (let a = 0; a < 3; a++) {
    const wait = next - Date.now();
    next = Math.max(next, Date.now()) + PACE_MS;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const r = await fetch(API + p, { headers: HEADERS, signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (r?.ok) return (await r.json().catch(() => null)) as T | null;
    if (r && r.status === 404) return null;
    if (r && r.status === 403) { blocked = true; return null; }
    next = Math.max(next, Date.now() + 10_000 * (a + 1)); // 429 / Cloudflare: back off everyone
  }
  return null;
}

let karmaIndex: Map<string, P> | null = null;
function karmaOf(wallet: string) {
  if (!karmaIndex) {
    karmaIndex = new Map();
    try {
      for (const f of readdirSync(path.join(KARMA_DIR, "validation"))) {
        if (!f.endsWith(".json")) continue;
        try { const j = JSON.parse(readFileSync(path.join(KARMA_DIR, "validation", f), "utf8")); if (j.wallet) karmaIndex.set(j.wallet, { handle: j.handle, ...(j.trust ?? {}) }); } catch {}
      }
    } catch {}
  }
  const t = karmaIndex.get(wallet);
  return t ? { grade: t.grade ?? null, karma: t.karma ?? null, karma_low: t.karma_low ?? null, n: t.n ?? null, graded: (t.n ?? 0) >= 8 } : null;
}

/** A caller's raw record from their last 30 calls, the ones old enough to have played out. */
async function liveRecord(wallet: string) {
  const key = `pump:record:${wallet}`;
  const hit = await cache.get<P>(key);
  if (hit) return hit;
  const j = await get<{ callouts?: P[] }>(`/callout/list/${wallet}?limit=30&offset=0&sortBy=TIMESTAMP&sortOrder=DESC`);
  if (!j) return null;
  const now = Date.now();
  const ts = (c: P) => Date.parse(c.calloutTimestamp ?? c.createdAt ?? "") || Number(c.createdAt) || 0;
  const done = (j.callouts ?? []).filter((c) => now - ts(c) >= RECORD_MIN_AGE_H * 3600_000);
  const mx = done.map((c) => Number(c.maxMultiplier) || 0).sort((a, b) => a - b);
  const rec = {
    calls_scored: done.length, calls_last_30: (j.callouts ?? []).length,
    two_x_rate: done.length ? +(done.filter((c) => Number(c.maxMultiplier) >= 2).length / done.length).toFixed(2) : null,
    median_max_multiple: mx.length ? +mx[mx.length >> 1].toFixed(2) : null,
    collapse_rate: done.length ? +(done.filter((c) => Number(c.multiple) < 0.3).length / done.length).toFixed(2) : null,
  };
  await cache.set(key, rec, 6 * 3600);
  return rec;
}

export async function pumpSocial(mint: string) {
  const seen = new Map<string, P>();
  let ok = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const j = await get<{ positions?: P[]; hasMore?: boolean }>(`/mint-positions/${mint}?sortBy=LATEST&withThesis=true&limit=50&page=${page}`);
    if (!j) break;
    ok = true;
    let older = false;
    for (const p of j.positions ?? []) {
      if (!p.callout) continue;
      if (Date.now() - (Date.parse(p.callout.calloutTimestamp ?? "") || 0) > WINDOW_H * 3600_000) { older = true; continue; }
      seen.set(p.callout.calloutId ?? `${p.walletAddress}:${page}`, p);
    }
    if (!j.hasMore || older) break;
  }
  if (!ok) return null;
  const calls = [...seen.values()], now = Date.now();
  const at = (p: P) => Date.parse(p.callout.calloutTimestamp ?? "") || 0;
  const mc = calls.map((p) => Number(p.callout.calledOutAtMcap) || 0).sort((a, b) => a - b);
  const bigs = calls.filter((p) => (p.amountBoughtUsd ?? 0) >= BIG_USD || karmaOf(p.walletAddress)?.graded || (p.isVerified && p.xUsername))
    .sort((a, b) => (b.amountBoughtUsd ?? 0) - (a.amountBoughtUsd ?? 0)).slice(0, 10);
  const RECORDS = 5; // live track records for the 5 biggest only (each is a pump.fun call)
  const big_callers = [];
  for (const p of bigs) big_callers.push({
    name: p.userName ?? null, x: p.xUsername ?? null, verified: !!p.isVerified, wallet: p.walletAddress,
    bought_usd: Math.round(p.amountBoughtUsd ?? 0), still_holding: (p.amountHeld ?? 0) > 0, pnl_pct: Math.round(p.pnlPercentage ?? 0),
    called_at_mcap: Math.round(p.callout.calledOutAtMcap ?? 0), minutes_ago: Math.round((now - at(p)) / 60_000),
    thesis: String(p.callout.thesis ?? "").replace(/\s+/g, " ").slice(0, 120),
    karma: karmaOf(p.walletAddress), live_record: big_callers.length < RECORDS ? await liveRecord(p.walletAddress) : null,
  });
  return {
    window_h: WINDOW_H, callouts: calls.length,
    callouts_last_15m: calls.filter((p) => now - at(p) <= 15 * 60_000).length, callouts_last_1h: calls.filter((p) => now - at(p) <= 3600_000).length,
    callers_with_x: calls.filter((p) => p.xUsername).length, verified: calls.filter((p) => p.isVerified).length,
    still_holding_pct: calls.length ? Math.round((calls.filter((p) => (p.amountHeld ?? 0) > 0).length / calls.length) * 100) : null,
    median_call_mcap: mc.length ? Math.round(mc[mc.length >> 1]) : null, median_bought_usd: Math.round([...calls.map((p) => p.amountBoughtUsd ?? 0)].sort((a, b) => a - b)[calls.length >> 1] ?? 0),
    likes: calls.reduce((a, p) => a + (Number(p.callout.likes) || 0), 0), views: calls.reduce((a, p) => a + (Number(p.callout.viewCount) || 0), 0),
    big_callers_holding: big_callers.filter((b) => b.still_holding).length, big_callers_exited: big_callers.filter((b) => !b.still_holding).length,
    big_callers,
  };
}
