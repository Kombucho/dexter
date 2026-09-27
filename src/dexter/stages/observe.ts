import { readCurves } from "../chain/curve";
import { solUsd } from "../feeds/dexscreener";
import { db, now } from "../store";

/**
 * Stage 1, near-free: price every live pump.fun curve we know, 100 per keyless call, and decide which
 * coins have earned an expensive read. Nothing here knows WHO is buying, only that real SOL is going in.
 *
 * Triggers (priors, to be tuned against the ledger):
 *   curve     : the coin put on real weight early: ≥ CURVE_TRIGGER_SOL in the curve within its first hour.
 *               Most launches never pass ~5 SOL; the ones a group is loading do, while still tiny.
 *   graduated : it left the curve. Migration is the first public "moment", so the loading is done by now.
 *   dev-heavy : the dev took ≥ DEV_HEAVY_PCT of supply in the create tx (the KNOTS/GTA6 shape).
 * A coin with no new SOL for DEAD_AFTER_S is dropped from polling.
 */
const LIVE_WINDOW_S = 6 * 3600;
const DEAD_AFTER_S = 45 * 60;
const CURVE_TRIGGER_SOL = 20;
const CURVE_TRIGGER_WINDOW_S = 3600;
const DEV_HEAVY_PCT = 10;

export interface Trigger {
  mint: string;
  trigger: string;
  priority: number;
  /** Unix s before which the read would be premature (a fresh pool DexScreener hasn't priced yet). */
  not_before?: number;
}

export async function observe(log: (m: string) => void = () => {}): Promise<Trigger[]> {
  const d = db();
  const t = now();
  const live = d
    .prepare("select mint, curve, created_t, last_mcap_sol, last_t, first_seen_t, dev_buy_pct from coins where dead = 0 and graduated_t is null and curve is not null and first_seen_t > ?")
    .all(t - LIVE_WINDOW_S) as { mint: string; curve: string; created_t: number | null; last_mcap_sol: number | null; last_t: number | null; first_seen_t: number; dev_buy_pct: number | null }[];
  if (!live.length) return [];
  const states = await readCurves(live.map((c) => c.curve));
  const sol = await solUsd();
  const upd = d.prepare("update coins set last_mcap_sol = ?, last_t = ?, peak_mcap_sol = max(peak_mcap_sol, ?), graduated_t = ?, creator = coalesce(creator, ?) where mint = ?");
  const kill = d.prepare("update coins set dead = 1 where mint = ?");
  const already = new Set((d.prepare("select distinct mint from reads").all() as { mint: string }[]).map((r) => r.mint));
  const out: Trigger[] = [];
  let changed = 0;
  for (const c of live) {
    const s = states.get(c.curve);
    if (!s) continue;
    const moved = c.last_mcap_sol === null || Math.abs(s.mcap_sol - c.last_mcap_sol) > 0.01;
    const lastT = moved ? t : (c.last_t ?? t);
    upd.run(s.mcap_sol, lastT, s.mcap_sol, s.complete ? t : null, s.creator, c.mint);
    if (moved) changed++;
    if (!s.complete && t - lastT > DEAD_AFTER_S) kill.run(c.mint);
    if (already.has(c.mint)) continue;
    const age = t - (c.created_t ?? c.first_seen_t);
    if (s.complete) out.push({ mint: c.mint, trigger: "graduated", priority: 3, not_before: t + 180 });
    else if (s.real_sol >= CURVE_TRIGGER_SOL && age <= CURVE_TRIGGER_WINDOW_S) out.push({ mint: c.mint, trigger: `curve ${s.real_sol.toFixed(0)} SOL @${Math.round(age / 60)}m`, priority: 2 });
    else if ((c.dev_buy_pct ?? 0) >= DEV_HEAVY_PCT && age >= 300 && s.real_sol >= 5) out.push({ mint: c.mint, trigger: `dev-heavy ${c.dev_buy_pct!.toFixed(0)}%`, priority: 1 });
  }
  log(`observe: ${live.length} live curves, ${changed} moved, ${out.length} triggers (SOL $${sol.toFixed(0)})`);
  return out;
}
