import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { db, now } from "./store";

/**
 * Local dashboard: `npm run dash` → http://localhost:4747. Read-only view of the ledger the hunt writes,
 * so it can run alongside the hunt (SQLite WAL lets both open the file). One JSON endpoint, one page.
 */
const PORT = Number(process.env.DEXTER_DASH_PORT ?? 4747);
const LOG = path.join(process.cwd(), "data", "hunt.log");
const PAGE = path.join(import.meta.dirname, "dash.html");

function state() {
  const d = db();
  const t = now();
  const reads = d
    .prepare(
      `select r.id, r.mint, r.t, r.trigger, r.age_s, r.mcap_usd, r.score, r.verdict, r.features,
              c.symbol, c.name,
              (select mcap_usd from tracks k where k.read_id = r.id order by t desc limit 1) as mcap_now,
              (select cohort_pct from tracks k where k.read_id = r.id order by t desc limit 1) as cohort_now,
              (select max(mcap_usd) from tracks k where k.read_id = r.id) as peak,
              (select t from tracks k where k.read_id = r.id order by t desc limit 1) as tracked_t
       from reads r left join coins c on c.mint = r.mint
       where r.t > ? order by r.t desc limit 300`,
    )
    .all(t - 72 * 3600) as Record<string, unknown>[];
  for (const r of reads) {
    const f = JSON.parse(String(r.features));
    delete r.features;
    Object.assign(r, {
      cohort_pct: f.cohort_pct,
      cohort_count: f.cohort_count,
      sniper_pct: f.sniper_pct,
      fresh_pct: f.fresh_at_entry_pct,
      routed_pct: f.routed_pct,
      cluster_pct: f.cluster_pct,
      top10_pct: f.top10_pct,
      dev_pct: f.dev_pct,
      repeat_wallets: f.repeat_wallets,
      repeat_winners: f.repeat_winners,
      on_curve: f.on_curve,
    });
  }

  const count = (sql: string, ...a: unknown[]) => (d.prepare(sql).get(...(a as [])) as { n: number }).n;
  const agent = {
    launches_total: count("select count(*) as n from coins where source = 'pumpportal'"),
    launches_1h: count("select count(*) as n from coins where source = 'pumpportal' and first_seen_t > ?", t - 3600),
    live_curves: count("select count(*) as n from coins where dead = 0 and graduated_t is null and first_seen_t > ?", t - 6 * 3600),
    graduated_24h: count("select count(*) as n from coins where graduated_t > ?", t - 86400),
    reads_1h: count("select count(*) as n from reads where t > ?", t - 3600),
    reads_total: count("select count(*) as n from reads"),
    last_read_t: (d.prepare("select max(t) as n from reads").get() as { n: number | null }).n,
    log_age_s: (() => {
      try {
        return Math.round(Date.now() / 1000 - statSync(LOG).mtimeMs / 1000);
      } catch {
        return null;
      }
    })(),
  };

  const stats = [1, 6, 24, 72].map((h) => {
    const rows = d
      .prepare(
        `select r.verdict as v, count(*) as n,
                avg(case when o.peak_mcap_usd >= 3 * r.mcap_usd then 1.0 else 0 end) as hit,
                avg(case when o.mcap_usd < 0.3 * r.mcap_usd then 1.0 else 0 end) as rug
         from reads r join outcomes o on o.read_id = r.id and o.horizon_h = ? where r.mcap_usd > 0 group by r.verdict
         union all
         select 'ALL', count(*),
                avg(case when o.peak_mcap_usd >= 3 * r.mcap_usd then 1.0 else 0 end),
                avg(case when o.mcap_usd < 0.3 * r.mcap_usd then 1.0 else 0 end)
         from reads r join outcomes o on o.read_id = r.id and o.horizon_h = ? where r.mcap_usd > 0`,
      )
      .all(h, h) as { v: string; n: number; hit: number | null; rug: number | null }[];
    return { h, rows: rows.filter((r) => r.n > 0) };
  });

  let log: string[] = [];
  try {
    log = readFileSync(LOG, "utf8").trimEnd().split("\n").slice(-40);
  } catch {}
  return { t, agent, reads, stats, log };
}

createServer((req, res) => {
  try {
    if (req.url?.startsWith("/api/state")) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(state()));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(readFileSync(PAGE, "utf8"));
  } catch (e) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(String((e as Error).stack ?? e));
  }
}).listen(PORT, () => console.log(`dexter dashboard → http://localhost:${PORT}`));
