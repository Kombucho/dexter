import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { rpc } from "../rpc";
import { isServiceLabel, solscanLabel, closeSolscan } from "../feeds/solscan";

/**
 * FUNDED-THEN-CONVERGED: the composite signal. One wallet (not an exchange, bridge or tool) sends SOL to
 * several wallets in the 48h before a zone, and those same wallets become the zone's top net buyers.
 * Funding alone could be anything, co-buying alone could be a trend; together they are an operator loading
 * (KNOTS: 123 SOL in, 98 minutes, then four wallets took 11.7%).
 *
 * Test: the same measurement on pre-pump zones AND on the random quiet windows (blind2_features.jsonl), so the
 * feature is compared against its base rate, then scored like every other feature.
 *   coord_shared_funders   non-service funders that sent SOL to ≥2 of the zone's top net buyers in the window
 *   coord_funded_buyers    top net buyers funded by such a shared funder
 *   coord_fresh_funded     of those, wallets whose funding arrived < FRESH_H before the zone (just-in-time)
 * Output: data/lab/coordination.jsonl (per zone) + a printed comparison.
 */
const LAB = path.join(process.cwd(), "data", "lab");
const OUT = path.join(LAB, "coordination.jsonl");
const WINDOW_H = 48;
const FRESH_H = 12;
const TOP_BUYERS = 6;
const MIN_SOL = 0.05;
const SYSTEM = "11111111111111111111111111111111";

interface RawTx {
  blockTime: number | null;
  meta: {
    err: unknown;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: { owner?: string; uiTokenAmount: { amount: string } }[];
    postTokenBalances?: { owner?: string; uiTokenAmount: { amount: string } }[];
    loadedAddresses?: { writable: string[]; readonly: string[] };
  } | null;
  transaction: { message: { accountKeys: (string | { pubkey: string })[] } };
}

/** Pure SOL transfers into `wallet` in [from, to): { funder, sol, t }. Same rules as the funding graph. */
export async function fundersOf(wallet: string, from: number, to: number): Promise<{ from: string; sol: number; t: number }[]> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await rpc.call<{ data: RawTx[] }>("getTransactionsForAddress", [
        wallet,
        { transactionDetails: "full", sortOrder: "desc", limit: 100, encoding: "json", maxSupportedTransactionVersion: 1, filters: { blockTime: { gte: from, lt: to } } },
      ]);
      const out: { from: string; sol: number; t: number }[] = [];
      for (const tx of r.data) {
        if (!tx.meta || tx.meta.err) continue;
        if ((tx.meta.preTokenBalances?.length ?? 0) + (tx.meta.postTokenBalances?.length ?? 0) > 0) continue; // any token move = not a pure transfer
        const keys = [...tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey)), ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
        const wi = keys.indexOf(wallet);
        if (wi < 0) continue;
        const gained = (tx.meta.postBalances[wi] - tx.meta.preBalances[wi]) / 1e9;
        if (gained < MIN_SOL) continue;
        let best = -1;
        let lost = 0;
        keys.forEach((k, i) => {
          if (i === wi || k === SYSTEM || i >= tx.meta!.preBalances.length) return;
          const d = (tx.meta!.preBalances[i] - tx.meta!.postBalances[i]) / 1e9;
          if (d > lost) {
            lost = d;
            best = i;
          }
        });
        if (best >= 0 && lost >= gained * 0.95 && lost <= gained * 1.05 + 0.01) out.push({ from: keys[best], sol: gained, t: tx.blockTime ?? 0 });
      }
      return out;
    } catch (e) {
      if (!/429|Too Many/i.test(String(e))) return [];
      await new Promise((r) => setTimeout(r, 5_000 * (attempt + 1)));
    }
  }
  return [];
}

async function main() {
  const rows = new Map<string, { key: string; mint: string; source: string; buyers: string[]; zone_from: number }>();
  for (const l of readFileSync(path.join(LAB, "blind2_features.jsonl"), "utf8").trim().split("\n")) {
    const r = JSON.parse(l);
    rows.set(r.key, { key: r.key, mint: r.mint, source: r.source, buyers: (r.features.top_net_buyers ?? []).slice(0, TOP_BUYERS).map((b: [string, number]) => b[0]), zone_from: Number(r.key.split(":")[2]) });
  }
  const done = new Set(existsSync(OUT) ? readFileSync(OUT, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).key) : []);
  const todo = [...rows.values()].filter((r) => !done.has(r.key) && r.buyers.length >= 2);
  console.log(`funded-then-converged: ${todo.length} zones to check (${done.size} done), top ${TOP_BUYERS} buyers, ${WINDOW_H}h window`);
  let i = 0;
  for (const z of todo) {
    const zoneTo = z.zone_from + 6 * 3600;
    const per = await Promise.all(z.buyers.map((b) => fundersOf(b, z.zone_from - WINDOW_H * 3600, zoneTo).then((xs) => ({ b, xs }))));
    // Funders that reached ≥2 distinct buyers.
    const reach = new Map<string, { buyers: Set<string>; latest: number; sol: number }>();
    for (const { b, xs } of per)
      for (const x of xs) {
        const e = reach.get(x.from) ?? { buyers: new Set(), latest: 0, sol: 0 };
        e.buyers.add(b);
        e.latest = Math.max(e.latest, x.t);
        e.sol += x.sol;
        reach.set(x.from, e);
      }
    const shared = [...reach].filter(([f, e]) => e.buyers.size >= 2 && !z.buyers.includes(f));
    appendFileSync(OUT, JSON.stringify({ key: z.key, mint: z.mint, source: z.source, shared: shared.map(([f, e]) => ({ funder: f, buyers: [...e.buyers], latest: e.latest, sol: +e.sol.toFixed(2) })), zone_from: z.zone_from }) + "\n");
    if (++i % 25 === 0) console.log(`  ${i}/${todo.length}`);
  }

  // Label every shared funder once, then score zones with services removed.
  const all = readFileSync(OUT, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const funders = [...new Set(all.flatMap((z) => z.shared.map((s: { funder: string }) => s.funder)))];
  console.log(`labeling ${funders.length} shared funders on Solscan`);
  const service = new Map<string, boolean>();
  for (const f of funders) service.set(f, isServiceLabel((await solscanLabel(f).catch(() => ({ name: null }))).name));
  await closeSolscan();
  // Ubiquity: an unlabeled funder shared in many zones of BOTH kinds is a payout/rebate wallet (HBQ2TC: tiny
  // amounts to ~20 buyers across 14 pumps), not a purse. Treated as a service, like Karma's sibling-lens rule.
  const zonesOf = new Map<string, number>();
  for (const z of all) for (const f of new Set(z.shared.map((s: { funder: string }) => s.funder))) zonesOf.set(f as string, (zonesOf.get(f as string) ?? 0) + 1);
  const ubiq = Math.max(5, Math.ceil(all.length * 0.03));
  for (const [f, n] of zonesOf) if (n >= ubiq) service.set(f, true);
  console.log(`ubiquitous funders treated as services (in ≥${ubiq} zones): ${[...zonesOf].filter(([, n]) => n >= ubiq).length}`);
  const scored = all.map((z) => {
    const real = z.shared.filter((s: { funder: string }) => !service.get(s.funder));
    const funded = new Set(real.flatMap((s: { buyers: string[] }) => s.buyers));
    const fresh = real.filter((s: { latest: number }) => z.zone_from + 6 * 3600 - s.latest <= FRESH_H * 3600).flatMap((s: { buyers: string[] }) => s.buyers);
    return { key: z.key, pump: z.source === "verified_pump", coord_shared_funders: real.length, coord_funded_buyers: funded.size, coord_fresh_funded: new Set(fresh).size };
  });
  writeFileSync(path.join(LAB, "coordination_scored.json"), JSON.stringify(scored, null, 2));
  const pct = (xs: typeof scored, f: (z: (typeof scored)[number]) => boolean) => (xs.length ? ((xs.filter(f).length / xs.length) * 100).toFixed(1) : "?");
  const P = scored.filter((z) => z.pump);
  const C = scored.filter((z) => !z.pump);
  console.log(`\npre-pump zones: ${P.length} · quiet windows: ${C.length}`);
  console.log(`≥1 shared non-service funder:   pre-pump ${pct(P, (z) => z.coord_shared_funders >= 1)}% vs quiet ${pct(C, (z) => z.coord_shared_funders >= 1)}%`);
  console.log(`≥2 buyers funded by one source: pre-pump ${pct(P, (z) => z.coord_funded_buyers >= 2)}% vs quiet ${pct(C, (z) => z.coord_funded_buyers >= 2)}%`);
  console.log(`funded within ${FRESH_H}h (just-in-time): pre-pump ${pct(P, (z) => z.coord_fresh_funded >= 2)}% vs quiet ${pct(C, (z) => z.coord_fresh_funded >= 2)}%`);
}

if (process.argv[1]?.endsWith("coordination.ts")) main();
