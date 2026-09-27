import { mcapNow, rpc } from "./read";
import { db, now } from "../store";

/**
 * After the read, the cheap part: every few minutes, how much does the cohort still hold, and what's
 * the price? One getMultipleAccounts per 100 cohort token accounts plus one batched price call.
 *
 * This is where "loaded to pump" separates from "loaded to dump": a cohort that keeps its bag, or adds,
 * while the price stays quiet is still loading. A cohort shrinking is distributing, whatever the chart says.
 * Grading runs off the same price reads: outcomes at 1h/6h/24h/72h after the read, with the peak we saw.
 */
const HORIZONS_H = [1, 6, 24, 72];
const FOLLOW_FOR_S = 72 * 3600;

export async function follow(log: (m: string) => void = () => {}) {
  const d = db();
  const t = now();
  const reads = d.prepare("select id, mint, t, mcap_usd from reads where t > ?").all(t - FOLLOW_FOR_S - 3600) as { id: number; mint: string; t: number; mcap_usd: number }[];
  if (!reads.length) return;

  // Cohort balances, all reads at once.
  const members = d
    .prepare(`select read_id, account, pct from cohort where read_id in (${reads.map(() => "?").join(",")}) and account is not null`)
    .all(...reads.map((r) => r.id)) as { read_id: number; account: string; pct: number }[];
  const supplyOf = new Map<string, number>();
  const bal = new Map<string, number>();
  for (let i = 0; i < members.length; i += 100) {
    const keys = members.slice(i, i + 100).map((m) => m.account);
    const res = await rpc
      .call<{ value: ({ data: { parsed?: { info?: { mint: string; tokenAmount: { uiAmount: number } } } } } | null)[] }>("getMultipleAccounts", [keys, { encoding: "jsonParsed" }])
      .catch(() => null);
    res?.value.forEach((a, k) => bal.set(keys[k], a?.data?.parsed?.info?.tokenAmount?.uiAmount ?? 0));
  }
  // pump.fun supply is fixed at 1B; others we read once.
  for (const r of reads) {
    if (supplyOf.has(r.mint)) continue;
    if (r.mint.endsWith("pump")) supplyOf.set(r.mint, 1_000_000_000);
    else {
      const s = await rpc.call<{ value: { uiAmount: number } }>("getTokenSupply", [r.mint]).catch(() => null);
      supplyOf.set(r.mint, s?.value.uiAmount ?? 0);
    }
  }

  const prices = await mcapNow([...new Set(reads.map((r) => r.mint))]);
  const insTrack = d.prepare("insert or ignore into tracks (read_id, t, cohort_pct, mcap_usd) values (?,?,?,?)");
  const insOut = d.prepare("insert or ignore into outcomes (read_id, horizon_h, t, mcap_usd, peak_mcap_usd) values (?,?,?,?,?)");
  for (const r of reads) {
    const mc = prices.get(r.mint)?.mcap_usd ?? null;
    const supply = supplyOf.get(r.mint) ?? 0;
    const mine = members.filter((m) => m.read_id === r.id);
    const held = mine.reduce((s, m) => s + (bal.get(m.account) ?? 0), 0);
    const cohortPct = supply > 0 && mine.length ? (held / supply) * 100 : null;
    if (t - r.t <= FOLLOW_FOR_S) insTrack.run(r.id, t, cohortPct, mc);
    const peakRow = d.prepare("select max(mcap_usd) as p from tracks where read_id = ?").get(r.id) as { p: number | null };
    for (const h of HORIZONS_H) {
      if (t - r.t < h * 3600) continue;
      const peak = (d.prepare("select max(mcap_usd) as p from tracks where read_id = ? and t <= ?").get(r.id, r.t + h * 3600) as { p: number | null }).p;
      insOut.run(r.id, h, t, mc, peak ?? peakRow.p);
    }
  }
  log(`follow: ${reads.length} reads, ${members.length} cohort accounts`);
}
