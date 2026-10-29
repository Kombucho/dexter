import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * The young hunter's daily report (Pedro, 29 Oct: "log everything ... send the logs here every day"). Pulls the Fly
 * volume's log, state, trending snapshots and the last day's saved reads into data/young-fly/ (kept: the archive for
 * future trading work), then prints the last 24h: the funnel (scans, coins seen, chart / Karma / brain verdicts), the
 * brain's cost, every ape / add / sale with P&L, equity, and how the coins it looked at moved after 1h-24h, split by
 * what it decided (did the brain's no's go on to dump, did its yes's pay).   npm run young-report [-- hours]
 */
const APP = "dexter-young";
const OUT = path.join(process.cwd(), "data", "young-fly");
const H = Number(process.argv[2] ?? 24);
mkdirSync(OUT, { recursive: true });

// tar over ssh as base64 (the console's pty would mangle raw bytes)
const pull = (inner: string, file: string) => {
  const b64 = execSync(`fly ssh console -a ${APP} -q -C 'sh -c "cd /app/data/young && tar cz ${inner} 2>/dev/null | base64 -w0"'`, { maxBuffer: 1 << 30, encoding: "utf8" }).trim();
  writeFileSync(file, Buffer.from(b64.replace(/[^A-Za-z0-9+/=]/g, ""), "base64"));
  execSync(`tar xzf ${file} -C ${OUT}`);
};
const days = [0, 1].map((d) => new Date(Date.now() - d * 86400_000).toISOString().slice(0, 10));
pull(`log.jsonl state.json trending.jsonl $(for d in ${days.join(" ")}; do [ -d reads/$d ] && echo reads/$d; done)`, path.join(OUT, "pull.tgz"));

type E = Record<string, any>;
const since = Date.now() / 1000 - H * 3600;
const ev: E[] = existsSync(path.join(OUT, "log.jsonl")) ? readFileSync(path.join(OUT, "log.jsonl"), "utf8").trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.t >= since) : [];
const st = JSON.parse(readFileSync(path.join(OUT, "state.json"), "utf8"));
const of = (k: string) => ev.filter((e) => e.ev === k);
const usd = (x: number) => `${x >= 0 ? "+" : "-"}$${Math.abs(x).toFixed(2)}`;
const pct = (x: number | null) => (x == null ? "?" : `${x >= 0 ? "+" : ""}${(x * 100).toFixed(0)}%`);

const scans = of("scan");
const rejected: Record<string, number> = {};
for (const s of scans) for (const [k, v] of Object.entries(s.rejected ?? {})) rejected[k] = (rejected[k] ?? 0) + (v as number);
const passes = of("pass"), brains = of("brain").concat(of("add_brain"));
const byStage = (s: string) => passes.filter((p) => p.stage === s);
console.log(`DEXTER YOUNG · last ${H}h · ${new Date().toISOString().slice(0, 16)}Z`);
console.log(`funnel: ${scans.length} scans · ${scans.reduce((a, s) => a + (s.trending ?? 0), 0)} GMGN rows · safety rejects ${JSON.stringify(rejected)}`);
console.log(`        chart no ${byStage("chart").length} · Karma/Jev no ${byStage("clean").length} · brain no ${byStage("brain").length} · brain yes ${of("order").length} · orders filled ${of("open").length}`);
console.log(`brain: ${brains.length} calls · $${brains.reduce((a, b) => a + (b.cost_usd ?? 0), 0).toFixed(2)}`);
for (const b of of("brain")) console.log(`  ${b.trade ? "YES" : "no "} ${String(b.symbol).padEnd(10)} ${(b.confidence * 100).toFixed(0)}% · ${String(b.reason).slice(0, 140)}`);
console.log(`trades:`);
for (const e of ev.filter((x) => ["open", "add", "tp1", "close", "error"].includes(x.ev) && (x.ev !== "error" || /buy|sell/.test(x.where))))
  console.log(`  ${new Date(e.t * 1000).toISOString().slice(5, 16)} ${e.ev.padEnd(5)} ${String(e.symbol ?? "").padEnd(10)} ${e.ev === "open" ? `$${(e.usd ?? 0).toFixed(0)}` : e.ev === "close" ? `${e.reason} ${usd(e.pnl_usd ?? 0)}` : e.ev === "add" ? `$${(e.usd ?? 0).toFixed(0)}` : e.ev === "error" ? String(e.msg).slice(0, 100) : ""} ${e.mint ?? ""}`);
const closed = (st.closed ?? []) as E[];
const pnl = closed.reduce((a, c) => a + (c.pnl_usd ?? 0), 0);
console.log(`book: ${st.open?.length ?? 0} open · ${st.orders?.length ?? 0} orders · ${closed.length} closed all-time (${closed.filter((c) => (c.pnl_usd ?? 0) > 0).length} won) · realized ${usd(pnl)} · cash $${(st.cash_usd ?? 0).toFixed(2)}`);
for (const p of st.open ?? []) console.log(`  open ${String(p.symbol).padEnd(10)} in $${p.usd.toFixed(0)} · now ${pct(p.last && p.firstFill ? p.last / p.firstFill - 1 : null)} from first buy${p.tp1Done ? " · initials out, runner" : ""} · ${p.mint}`);
// what the coins it looked at did afterwards, by decision
const oc = of("outcome").filter((o) => o.h === 24 || o.h === 12);
if (oc.length) {
  console.log(`after (12h/24h, low / high between):`);
  const groups: Record<string, E[]> = {};
  for (const o of oc) (groups[`${o.stage} ${o.h}h`] ??= []).push(o);
  for (const [g, L] of Object.entries(groups)) {
    const r = L.filter((o) => o.ret != null).map((o) => o.ret as number).sort((a, b) => a - b);
    console.log(`  ${g.padEnd(16)} n=${L.length} · median ${pct(r[Math.floor(r.length / 2)] ?? null)} · hit +100% ${L.filter((o) => o.hi >= 1).length} · hit -55% ${L.filter((o) => o.lo <= -0.55).length}`);
  }
}
console.log(`archive: ${OUT}`);
