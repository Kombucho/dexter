import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { decisionsReport } from "./decisions";
import path from "node:path";

/**
 * WEEKLY REPORT for Pedro's review: what the bot did in the last 7 days, from its own state and logs.
 * Written to data/lp/weekly/<date>.md and printed. `npm run lp:weekly` (DAYS=n to change the window).
 *
 *   treasury   equity (realized + open), high-water mark, paid to Pedro, infrastructure booked, per variant
 *   curve      daily closed PnL per variant (the equity curve, day by day)
 *   variants   Jev exits vs rule exits vs random control: trades, win rate, total/mean/worst, exit reasons
 *   worst      the 5 worst positions with their post-mortem cause and avoidability
 *   blacklist  size by level, and what was added this week
 */
const DIR = path.join(process.cwd(), "data", "lp");
const DAYS = Number(process.env.DAYS ?? 7);

interface Pos { id: string; variant: string; name: string; pool: string; opened: number; closed?: number; size: number; value: number; fees: number; pnl?: number; exitReason?: string }
interface Tr { equity: number; hwm: number; swept: number; costs: number; killed: boolean; pausedUntil: number; events: { t: number; ev: string; sol?: number; note?: string }[] }

const jsonl = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : []);
const f3 = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(3)}`;

export function weekly(): string {
  const stFile = path.join(DIR, "paper_state.json");
  if (!existsSync(stFile)) return "# Dexter weekly\n\nNo state yet.";
  const st = JSON.parse(readFileSync(stFile, "utf8")) as { open: Pos[]; closed: Pos[]; treasury?: Record<string, Tr> };
  const since = Date.now() / 1000 - DAYS * 86400;
  const closed = st.closed.filter((p) => (p.closed ?? 0) >= since);
  const variants = Object.keys(st.treasury ?? {}).length ? Object.keys(st.treasury!) : [...new Set(st.closed.map((p) => p.variant))];
  const out: string[] = [`# Dexter weekly · ${new Date().toISOString().slice(0, 10)} · last ${DAYS} days (paper)`, ""];

  out.push("## Treasury", "", "| variant | equity | open PnL | high-water | paid to Pedro | infra | status |", "|---|---|---|---|---|---|---|");
  for (const v of variants) {
    const t = st.treasury?.[v];
    if (!t) continue;
    const unreal = st.open.filter((p) => p.variant === v).reduce((a, p) => a + p.value + p.fees - p.size, 0);
    out.push(`| ${v} | ${t.equity.toFixed(3)} | ${f3(unreal)} | ${t.hwm.toFixed(3)} | ${t.swept.toFixed(3)} | ${t.costs.toFixed(3)} | ${t.killed ? "KILLED" : t.pausedUntil > Date.now() / 1000 ? "paused" : "running"} |`);
  }

  out.push("", "## Equity curve (closed PnL per day, SOL)", "", `| day | ${variants.join(" | ")} |`, `|---|${variants.map(() => "---").join("|")}|`);
  for (let d = DAYS - 1; d >= 0; d--) {
    const a = Date.now() / 1000 - (d + 1) * 86400;
    const b = a + 86400;
    const day = new Date(b * 1000).toISOString().slice(5, 10);
    out.push(`| ${day} | ${variants.map((v) => f3(closed.filter((p) => p.variant === v && p.closed! >= a && p.closed! < b).reduce((s, p) => s + (p.pnl ?? 0), 0))).join(" | ")} |`);
  }

  out.push("", "## Jev vs rules vs random control", "", "| variant | trades | win rate | total | mean | worst | exit reasons |", "|---|---|---|---|---|---|---|");
  for (const v of variants) {
    const xs = closed.filter((p) => p.variant === v);
    if (!xs.length) {
      out.push(`| ${v} | 0 | | | | | |`);
      continue;
    }
    const pn = xs.map((p) => p.pnl ?? 0);
    const reasons = new Map<string, number>();
    for (const p of xs) {
      const r = (p.exitReason ?? "?").replace(/_0\.\d+$/, "");
      reasons.set(r, (reasons.get(r) ?? 0) + 1);
    }
    out.push(`| ${v} | ${xs.length} | ${Math.round((pn.filter((x) => x > 0).length / xs.length) * 100)}% | ${f3(pn.reduce((s, x) => s + x, 0))} | ${((pn.reduce((s, x) => s + x, 0) / xs.reduce((s, p) => s + p.size, 0)) * 100).toFixed(2)}% | ${f3(Math.min(...pn))} | ${[...reasons].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r} ${n}`).join(", ")} |`);
  }

  const pms = new Map<string, { cause?: string; avoidable?: number; trigger?: string }>();
  for (const e of jsonl(path.join(DIR, "postmortems.jsonl"))) pms.set(e.id, e);
  out.push("", "## Worst positions", "", "| variant | coin | PnL | held | exit | post-mortem cause | avoidable |", "|---|---|---|---|---|---|---|");
  for (const p of [...closed].sort((a, b) => (a.pnl ?? 0) - (b.pnl ?? 0)).slice(0, 5)) {
    const pm = pms.get(p.id);
    out.push(`| ${p.variant} | ${p.name} | ${f3(p.pnl ?? 0)} | ${((p.closed! - p.opened) / 3600).toFixed(1)}h | ${p.exitReason} | ${pm?.cause ?? "—"} | ${pm?.avoidable !== undefined ? `${Math.round(pm.avoidable * 100)}%` : "—"} |`);
  }

  const bl = existsSync(path.join(DIR, "blacklist.json")) ? (JSON.parse(readFileSync(path.join(DIR, "blacklist.json"), "utf8")) as { address: string; level: string; roles: string[]; first: number; note?: string }[]) : [];
  const newBl = bl.filter((e) => e.first >= since && !e.roles.includes("karma_dumper"));
  out.push("", "## Blacklist", "", `${bl.length} wallets (${bl.filter((e) => e.level === "ban").length} ban, ${bl.filter((e) => e.level === "watch").length} watch) · ${newBl.length} added from post-mortems this week`);
  for (const e of newBl.slice(0, 15)) out.push(`- \`${e.address}\` ${e.level} · ${e.roles.join(", ")}${e.note ? ` · ${e.note}` : ""}`);

  const log = jsonl(path.join(DIR, "paper_log.jsonl")).filter((e) => e.t >= since);
  const count = (ev: string) => log.filter((e) => e.ev === ev).length;
  out.push("", "## Activity", "", `opens ${count("open")} · controls ${count("open_control")} · rug vetoes ${count("veto")} · blacklist vetoes ${count("veto_blacklist")} · Jev close calls ${count("jev")} · treasury stops ${count("treasury")} · errors ${count("error")}`);
  // The decision ledger (Jev's calibration, bar sweeps, coin age), one heading level down.
  try {
    out.push("", decisionsReport().md.replace(/^## /gm, "### ").replace(/^# Decision ledger.*$/m, "## Decision ledger"));
  } catch (e) {
    out.push("", "## Decision ledger", "", `failed: ${(e as Error).message}`);
  }
  return out.join("\n") + "\n";
}

if (process.argv[1]?.endsWith("weekly.ts")) {
  const md = weekly();
  mkdirSync(path.join(DIR, "weekly"), { recursive: true });
  const f = path.join(DIR, "weekly", `${new Date().toISOString().slice(0, 10)}.md`);
  writeFileSync(f, md);
  console.log(md);
  console.log(`written ${f}`);
}
