import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { rpc } from "../rpc";

/**
 * OUTCOME-BLIND UNIVERSE: every coin that graduated from pump.fun in the last DAYS days, read from the migration
 * authority's own transactions (MigrateV2, one per graduation). Nothing about what happened AFTER graduation
 * decides membership, unlike the first lab universe (trending boards, pump detections, Karma sweeps), where
 * coins were partly there because they pumped. A uniform random sample of this list is lab universe 2.
 * Output: data/lab/migrations.jsonl ({ mint, t }). Resumable from the oldest migration already written.
 */
const AUTHORITY = "39azUYFWPz3VHgKCf3VChUwbpURdCHRxjWVowf5jUJjg";
const DAYS = Number(process.env.DAYS ?? 30);
const OUT = path.join(process.cwd(), "data", "lab", "migrations.jsonl");

type Tx = { blockTime: number | null; meta: { err: unknown; postTokenBalances?: { mint: string }[]; logMessages?: string[] } | null };

async function main() {
  const since = Math.floor(Date.now() / 1000) - DAYS * 86400;
  const seen = new Set<string>();
  let before = Math.floor(Date.now() / 1000);
  if (existsSync(OUT))
    for (const l of readFileSync(OUT, "utf8").trim().split("\n").filter(Boolean)) {
      const j = JSON.parse(l);
      seen.add(j.mint);
      before = Math.min(before, j.t);
    }
  let token: string | undefined;
  let pages = 0;
  for (;;) {
    let r: { data: Tx[]; paginationToken?: string } | null = null;
    for (let a = 0; a < 5 && !r; a++)
      r = await rpc
        .call<{ data: Tx[]; paginationToken?: string }>("getTransactionsForAddress", [
          AUTHORITY,
          { transactionDetails: "full", sortOrder: "desc", limit: 100, encoding: "json", maxSupportedTransactionVersion: 1, filters: { blockTime: { gte: since, lt: before + 1 } }, ...(token ? { paginationToken: token } : {}) },
        ])
        .catch(async () => (await new Promise((res) => setTimeout(res, 5_000 * (a + 1))), null));
    if (!r) throw new Error("rpc failed 5x");
    const rows: string[] = [];
    for (const tx of r.data) {
      if (!tx.meta || tx.meta.err || !tx.blockTime) continue;
      if (!(tx.meta.logMessages ?? []).some((l) => /Instruction: Migrate/.test(l))) continue;
      for (const m of new Set((tx.meta.postTokenBalances ?? []).map((b) => b.mint)))
        if (m.endsWith("pump") && !seen.has(m)) {
          seen.add(m);
          rows.push(JSON.stringify({ mint: m, t: tx.blockTime }));
        }
    }
    if (rows.length) appendFileSync(OUT, rows.join("\n") + "\n");
    if (++pages % 20 === 0) console.log(`  ${pages} pages · ${seen.size} graduates · at ${new Date((r.data.at(-1)?.blockTime ?? 0) * 1000).toISOString().slice(0, 16)}`);
    if (!r.paginationToken || !r.data.length) break;
    token = r.paginationToken;
  }
  console.log(`done: ${seen.size} pump.fun graduates in ${DAYS} days`);
}

if (process.argv[1]?.endsWith("migrations.ts")) main();
