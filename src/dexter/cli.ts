import { captureUpside } from "./upside/pipeline";
import { devBuyPct, pumpPortal } from "./feeds/pumpportal";
import { dexPrices, latestAttention } from "./feeds/dexscreener";
import { follow } from "./stages/follow";
import { observe, type Trigger } from "./stages/observe";
import { alive } from "./stages/alive";
import { loadingRead, type ReadFeatures } from "./stages/read";
import { db, now } from "./store";

/**
 * dexter hunt          run the loop: stream launches, price curves, read what triggers, follow, grade
 * dexter read <mint>   one loading read now, printed
 * dexter board         latest reads, best first, with how the cohort and price moved since
 * dexter grade         run one follow/grade pass
 * dexter stats         the scoreboard: hit rate by verdict vs the base rate of everything read
 */
const ts = () => new Date().toISOString().slice(11, 19);
const log = (m: string) => console.log(`${ts()} ${m}`);
const usd = (n: number | null | undefined) => (n == null ? "?" : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${n.toFixed(0)}`);

/** Reads cost ~40-70 Helius calls. The free tier's monthly budget covers roughly this many an hour. */
const READS_PER_HOUR = Number(process.env.DEXTER_READS_PER_HOUR ?? 20);
const ATTENTION_MAX_MCAP = 1_000_000;

function printRead(r: { id: number; features: ReadFeatures; score: number; verdict: string }, trigger: string) {
  const f = r.features;
  const age = f.age_s == null ? "?" : f.age_s < 3600 ? `${Math.round(f.age_s / 60)}m` : `${(f.age_s / 3600).toFixed(1)}h`;
  log(
    `READ #${r.id} ${r.verdict.padEnd(7)} score ${String(r.score).padStart(3)}  ${f.mint}  ${usd(f.mcap_usd)} age ${age}  [${trigger}]\n` +
      `         cohort ${f.cohort_pct}% (${f.cohort_count} wallets: snipers ${f.sniper_pct}%, fresh ${f.fresh_at_entry_pct}%, routed ${f.routed_pct}%)  clusters ${f.cluster_pct}%  top10 ${f.top10_pct}%  dev ${f.dev_pct}%` +
      (f.repeat_wallets ? `\n         REPEAT: ${f.repeat_wallets} cohort wallets seen before on ${f.repeat_coins.length} coins, ${f.repeat_winners} of which ran ≥3x` : "") +
      (f.entry_gaps_cv !== null ? `  entry-gap cv ${f.entry_gaps_cv.toFixed(2)}` : ""),
  );
}

async function hunt() {
  const d = db();
  const insCoin = d.prepare(
    "insert or ignore into coins (mint, symbol, name, creator, created_t, source, first_seen_t, dev_buy_pct, dev_buy_sol, curve) values (?,?,?,?,?,?,?,?,?,?)",
  );
  let launches = 0;
  pumpPortal({
    log,
    onCreate: (e) => {
      launches++;
      insCoin.run(e.mint, e.symbol, e.name, e.creator, now(), "pumpportal", now(), devBuyPct(e.dev_buy_tokens), e.dev_buy_sol, e.curve || null);
    },
    onMigration: (e) => {
      d.prepare("update coins set graduated_t = coalesce(graduated_t, ?) where mint = ?").run(now(), e.mint);
      queue.set(e.mint, { mint: e.mint, trigger: "migration", priority: 3, not_before: now() + 180 });
    },
  });

  const queue = new Map<string, Trigger>();
  // Seeded from the ledger so a restart can't reset the hourly budget.
  const readTimes = (d.prepare("select t from reads where t > ? order by t").all(now() - 3600) as { t: number }[]).map((r) => r.t);
  const done = new Set((d.prepare("select distinct mint from reads").all() as { mint: string }[]).map((r) => r.mint));
  let busy = false;
  let skipped = 0;

  const drain = async () => {
    if (busy) return;
    busy = true;
    try {
      while (queue.size) {
        const hourAgo = now() - 3600;
        while (readTimes.length && readTimes[0] < hourAgo) readTimes.shift();
        if (readTimes.length >= READS_PER_HOUR) break;
        const next = [...queue.values()].filter((q) => (q.not_before ?? 0) <= now()).sort((a, b) => b.priority - a.priority)[0];
        if (!next) break;
        queue.delete(next.mint);
        if (done.has(next.mint)) continue;
        done.add(next.mint);
        const live = await alive(next.mint).catch(() => ({ ok: true, why: "" })); // a failed check never blocks a read
        if (!live.ok) {
          skipped++;
          log(`skip ${next.mint} [${next.trigger}]: dead (${live.why})`);
          continue;
        }
        const sigT = now();
        readTimes.push(sigT);
        const t0 = Date.now();
        try {
          const r = await loadingRead(next.mint, next.trigger);
          printRead(r, `${next.trigger}, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
          captureUpside(next.mint, next.trigger, sigT);
        } catch (e) {
          log(`read failed ${next.mint}: ${(e as Error).message}`);
        }
      }
    } finally {
      busy = false;
    }
  };

  const attentionSeen = new Set<string>();
  const tick = async () => {
    try {
      // A failed curve read must not also skip the attention feed and the drain below.
      const triggers = await observe(log).catch((e) => (log(`observe error: ${(e as Error).message}`), []));
      for (const t of triggers) if (!queue.has(t.mint)) queue.set(t.mint, t);
      const fresh = (await latestAttention()).filter((a) => !attentionSeen.has(`${a.mint}:${a.kind}:${a.amount}`));
      // Paid attention on a coin already past $1M is marketing for the exit, not a loading phase: record
      // it, but don't spend a read. One batched price call decides for the whole batch.
      const px = fresh.length ? await dexPrices([...new Set(fresh.map((a) => a.mint))]) : new Map();
      for (const a of fresh) {
        attentionSeen.add(`${a.mint}:${a.kind}:${a.amount}`);
        d.prepare("insert or ignore into attention (mint, kind, t, amount) values (?,?,?,?)").run(a.mint, a.kind, now(), a.amount);
        const mc = px.get(a.mint)?.mcap_usd ?? 0;
        // Coins found through DexScreener never passed the launch stream: record them so the ticker shows.
        const meta = px.get(a.mint);
        if (meta) insCoin.run(a.mint, meta.symbol, null, null, meta.created_t, "dexscreener", now(), null, null, null);
        if (mc > 0 && mc < ATTENTION_MAX_MCAP && !queue.has(a.mint))
          queue.set(a.mint, { mint: a.mint, trigger: `dex-${a.kind}${a.amount ? ` ${a.amount}` : ""} @${usd(mc)}`, priority: 1 });
      }
      log(`queue ${queue.size}, reads this hour ${readTimes.length}/${READS_PER_HOUR}, launches seen ${launches}, dead skipped ${skipped}`);
      drain();
    } catch (e) {
      log(`tick error: ${(e as Error).message}`);
    }
  };
  const followTick = () => follow(log).catch((e) => log(`follow error: ${(e as Error).message}`));

  setTimeout(tick, 5000);
  setInterval(tick, 60_000);
  setTimeout(followTick, 60_000);
  setInterval(followTick, 5 * 60_000);
}

function board(limit = 25) {
  const d = db();
  const rows = d
    .prepare(
      `select r.id, r.mint, r.t, r.verdict, r.score, r.mcap_usd, r.trigger, json_extract(r.features, '$.cohort_pct') as cohort0,
              (select cohort_pct from tracks k where k.read_id = r.id order by t desc limit 1) as cohort_now,
              (select mcap_usd from tracks k where k.read_id = r.id order by t desc limit 1) as mcap_now,
              (select max(mcap_usd) from tracks k where k.read_id = r.id) as peak
       from reads r where r.t > ? order by r.score desc limit ?`,
    )
    .all(now() - 72 * 3600, limit) as Record<string, number | string | null>[];
  console.log("id    verdict score  read mcap → now (peak)            cohort% read → now   mint  [trigger]");
  for (const r of rows) {
    const mult = r.mcap_now && r.mcap_usd ? (Number(r.mcap_now) / Number(r.mcap_usd)).toFixed(2) + "x" : "";
    console.log(
      `${String(r.id).padEnd(5)} ${String(r.verdict).padEnd(7)} ${String(r.score).padStart(4)}  ${usd(Number(r.mcap_usd)).padStart(7)} → ${usd(r.mcap_now as number).padStart(7)} ${mult.padStart(6)} (${usd(r.peak as number)})  ` +
        `${Number(r.cohort0).toFixed(1).padStart(5)} → ${r.cohort_now == null ? "  ?" : Number(r.cohort_now).toFixed(1).padStart(5)}   ${r.mint}  [${r.trigger}]`,
    );
  }
}

/**
 * The only number that matters: does a verdict beat the base rate? A "hit" is a peak ≥ 3x the read's
 * market cap within the horizon; a "rug" is ending below 0.3x. Base rate = every read at that horizon.
 * Small samples are printed with their n; below ~30 per row, treat the rates as anecdotes.
 */
function stats() {
  const d = db();
  for (const h of [1, 6, 24, 72]) {
    const rows = d
      .prepare(
        `select r.verdict as v, count(*) as n,
                avg(case when o.peak_mcap_usd >= 3 * r.mcap_usd then 1.0 else 0 end) as hit,
                avg(case when o.mcap_usd < 0.3 * r.mcap_usd then 1.0 else 0 end) as rug
         from reads r join outcomes o on o.read_id = r.id and o.horizon_h = ? where r.mcap_usd > 0
         group by r.verdict
         union all
         select null, count(*),
                avg(case when o.peak_mcap_usd >= 3 * r.mcap_usd then 1.0 else 0 end),
                avg(case when o.mcap_usd < 0.3 * r.mcap_usd then 1.0 else 0 end)
         from reads r join outcomes o on o.read_id = r.id and o.horizon_h = ? where r.mcap_usd > 0`,
      )
      .all(h, h) as { v: string | null; n: number; hit: number; rug: number }[];
    if (!rows.length) continue;
    console.log(`\n+${h}h   n     hit(≥3x)  rug(<0.3x)`);
    for (const r of rows) console.log(`${(r.v ?? "ALL").padEnd(8)} ${String(r.n).padStart(4)}   ${(r.hit * 100).toFixed(0).padStart(5)}%   ${(r.rug * 100).toFixed(0).padStart(6)}%`);
  }
  const c = d.prepare("select count(*) as n, sum(graduated_t is not null) as g from coins where source = 'pumpportal'").get() as { n: number; g: number };
  console.log(`\nlaunches seen ${c.n}, graduated ${c.g} (${c.n ? ((c.g / c.n) * 100).toFixed(2) : 0}%)`);
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "hunt") hunt();
else if (cmd === "read" && arg) {
  const t0 = Date.now();
  loadingRead(arg, "manual")
    .then((r) => {
      printRead(r, `manual, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
      console.log(JSON.stringify(r.features, null, 2));
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
} else if (cmd === "board") board(Number(arg ?? 25));
else if (cmd === "grade") follow(log);
else if (cmd === "stats") stats();
else console.log("usage: dexter hunt | read <mint> | board [n] | grade | stats");
