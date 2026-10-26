import { db } from "../../karma/db";

/**
 * What Dexter learns, written back into Karma's wallet_facts (Pedro, 26 Oct: "everything we learn, we should go back to the
 * Karma database so Karma keeps on being updated"). Keys and shapes as karma-c3 asked for them (26 Oct):
 *
 *   gtag:<wallet>:<mint>       GMGN's holder tags on a coin, and the wallet's funding as GMGN saw it. Write-once.
 *   dexread:<mint>:<read_at>   one rank read: its features, the verdict and the top-10 mix; the 24h outcome is set later.
 *
 * Not memory_sightings: those are Karma's own detections with the transaction that proves them. No TTL (exp null);
 * Karma's cron trims rows nobody touched in 60 days. Written straight to the table, in chunks of 200, one at a time
 * (Supabase's free tier times out around 60 queries in flight), so nothing here waits on Karma's DURABLE list.
 */
type H = Record<string, any>;
const CHUNK = 200;

async function put(rows: { key: string; v: unknown }[], writeOnce = false) {
  const c = db();
  if (!c || !rows.length) return 0;
  const at = new Date().toISOString();
  let n = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK).map((r) => ({ key: r.key, v: r.v, exp: null, updated_at: at }));
    const { error } = await c.from("wallet_facts").upsert(part, { onConflict: "key", ignoreDuplicates: writeOnce });
    if (!error) n += part.length;
  }
  return n;
}

/** GMGN's top-holder rows for one coin: tags (maker_token_tags too, top_holder dropped) and the funding transfer. */
export function writeGmgnTags(mint: string, holders: H[]) {
  const at = Math.floor(Date.now() / 1000);
  const rows = holders
    .filter((h) => h?.address && !(Number(h.addr_type) === 2 || h.exchange))
    .map((h) => {
      const tags = [...new Set([...(h.tags ?? []), ...(h.maker_token_tags ?? [])])].filter((t) => t !== "top_holder");
      const f = h.native_transfer;
      return {
        key: `gtag:${h.address}:${mint}`,
        // pct in percent (0-100), 4 decimals, as Karma writes it: GMGN's amount_percentage is a fraction
        v: { v: 1, src: "gmgn", at, tags, pct: h.amount_percentage != null ? +(Number(h.amount_percentage) * 100).toFixed(4) : null,
          funder: f?.from_address ? { from: f.from_address, name: f.name ?? null, amount: f.amount != null ? Number(f.amount) : null, tx: f.tx_hash ?? null, at: f.timestamp ?? null } : null },
      };
    })
    .filter((r) => r.v.tags.length || r.v.funder);
  return put(rows, true);
}

export const dexreadKey = (mint: string, readAt: number) => `dexread:${mint}:${Math.floor(readAt)}`;

/** One rank read, outcome pending. */
export function writeDexread(mint: string, readAt: number, v: { features: H; verdict: { kind: string | null; reason: string | null }; top10: H | null }) {
  return put([{ key: dexreadKey(mint, readAt), v: { v: 1, at: Math.floor(readAt), ...v, outcome: null } }]);
}

/** The 24h outcome onto reads already written (rows Dexter never ranked are left alone). */
export async function writeDexreadOutcomes(outs: { mint: string; readAt: number; outcome: H }[]) {
  const c = db();
  if (!c || !outs.length) return 0;
  const byKey = new Map(outs.map((o) => [dexreadKey(o.mint, o.readAt), o.outcome]));
  const rows: { key: string; v: unknown }[] = [];
  const keys = [...byKey.keys()];
  for (let i = 0; i < keys.length; i += 80) {
    const { data } = await c.from("wallet_facts").select("key, v").in("key", keys.slice(i, i + 80));
    for (const r of (data ?? []) as { key: string; v: H }[]) if (!r.v?.outcome) rows.push({ key: r.key, v: { ...r.v, outcome: byKey.get(r.key) } });
  }
  return put(rows);
}
