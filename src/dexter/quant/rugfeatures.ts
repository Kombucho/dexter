import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * EARLIEST RUG FEATURES (PR #3, 12 Oct 04:29 UTC). For each mint: its earliest in-universe read (spot or screen; age
 * >= 1h, mcap >= $200k) that has a 1-minute candle file (data/training/candles/<mint>.json) with a close within 10 minutes
 * of the read, at least 23h of path after it, and an entry within 3x of the read's price_usd. One object per mint with
 * the values AS STORED at that read: funding_clusters_2plus (exit_impact), renounced_mint and renounced_freeze_account
 * (gmgn_rug_flags, else gmgn_security), locked_ratio (main_pool). Null when the read had no value; screen rows never carry
 * these fields. When the earliest read is a screen row and the same sweep also deep-read the coin (minutes later), that
 * read's values sit apart under `same_sweep_spot`, so the requested fields stay exactly "as stored at that read".
 * No owner addresses, no keys. Output: data/quant/earliest-rug-features.json.
 */
type H = Record<string, any>;
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : Number(x) || 0);

function fields(d: H) {
  const flag = (k: string) => d.gmgn_rug_flags?.[k] ?? d.gmgn_security?.[k] ?? null;
  return {
    funding_clusters_2plus: d.exit_impact?.funding_clusters_2plus ?? null,
    renounced_mint: flag("renounced_mint"),
    renounced_freeze_account: flag("renounced_freeze_account"),
    locked_ratio: d.main_pool?.locked_ratio ?? null,
  };
}

function main() {
  const dir = path.join(process.cwd(), "data", "quant"), cdir = path.join(process.cwd(), "data", "training", "candles");
  const reads = new Map<string, { t: number; kind: string; f: string; d: H; price: number }[]>();
  for (const f of readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\dT\d{4}\.json$/.test(f)).sort()) {
    const ft = Date.parse(`${f.slice(0, 13)}:${f.slice(13, 15)}:00Z`) / 1000;
    for (const r of JSON.parse(readFileSync(path.join(dir, f), "utf8")) as H[]) {
      const d = r?.kind === "spot" ? r.dossier : r?.kind === "screen" ? r : null;
      if (!d?.mint) continue;
      const age = num(d.age_hours), mcap = num(d.mcap_usd);
      if (!(age >= 1 && mcap >= 200_000)) continue;
      (reads.get(d.mint) ?? reads.set(d.mint, []).get(d.mint)!).push({ t: num(d.read_at) || ft, kind: r.kind, f, d, price: num(d.price_usd) });
    }
  }
  const out: H[] = [];
  let noCandles = 0, noMatch = 0;
  for (const [mint, L] of reads) {
    const file = path.join(cdir, `${mint}.json`);
    if (!existsSync(file)) { noCandles++; continue; }
    const bars = (JSON.parse(readFileSync(file, "utf8")) as { t: number; c: number }[]).sort((a, b) => a.t - b.t);
    const last = bars.length ? bars[bars.length - 1].t : 0;
    // earliest read that qualifies: a close within 10 min, 23h of path, entry within 3x of the read price
    const pick = [...L].sort((a, b) => a.t - b.t).find((r) => {
      const entry = bars.find((b) => Math.abs(b.t + 60 - r.t) <= 600);
      if (!entry || last < r.t + 23 * 3600) return false;
      return !r.price || (entry.c / r.price <= 3 && entry.c / r.price >= 1 / 3);
    });
    if (!pick) { noMatch++; continue; }
    const o: H = { mint, read_at: pick.t, read_kind: pick.kind, ...(pick.kind === "spot" ? fields(pick.d) : { funding_clusters_2plus: null, renounced_mint: null, renounced_freeze_account: null, locked_ratio: null }) };
    if (pick.kind === "screen") {
      const spot = L.find((r) => r.kind === "spot" && r.f === pick.f);
      if (spot) o.same_sweep_spot = { read_at: spot.t, minutes_after: +((spot.t - pick.t) / 60).toFixed(1), ...fields(spot.d) };
    }
    out.push(o);
  }
  out.sort((a, b) => a.read_at - b.read_at);
  writeFileSync(path.join(dir, "earliest-rug-features.json"), JSON.stringify(out, null, 1));
  const spot = out.filter((o) => o.read_kind === "spot").length, sss = out.filter((o) => o.same_sweep_spot).length;
  console.log(`earliest-rug-features: ${out.length} mints (${spot} earliest read is a spot read, ${sss} screen + same-sweep spot) · skipped ${noCandles} without a candle file, ${noMatch} without a qualifying read`);
}
main();
