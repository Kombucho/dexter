import Anthropic from "@anthropic-ai/sdk";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { send } from "./notify";

/**
 * RISING WALLETS (Pedro, 29 Sep: "be aware of the rising wallets in the rankings (those that are humans) and what
 * strategies they are applying ... we need AI gen reasoning as well on top of python scripts and Jev").
 *
 * From the harvest (positions.jsonl, refreshed 6-hourly), every wallet active in the last 21 days is profiled:
 *   kind        bot | human | unclear. Bot: > 40 positions/day, active 22+ hours of the day, a daily quiet gap under
 *               4h, or near-identical sizes. Human: <= 25/day, a daily quiet gap >= 6h (sleep), active <= 20 hours,
 *               varied sizes. (29 Sep, 1,181 wallets: 560 human, 518 bot, 103 unclear.)
 *   rising      last 7 days: >= 10 positions, mean return > +2%, >= 60% winners; ranked by 7-day mean return, with
 *               the rank change vs the previous snapshot
 *   fingerprint size, bins, range width, token share, fee tier, bin step, hold time, positions/day, trading hours,
 *               pools touched
 * Then Claude writes the brief: the strategies the rising humans run, what changed since yesterday, which wallets to
 * add to the copy list or watch, and the risks. Saved to data/lp/rising/YYYY-MM-DD.md (+ .json with the numbers).
 *
 * usage: tsx src/dexter/lp/rising.ts            profile + brief once
 *        tsx src/dexter/lp/rising.ts --no-llm   profile only (prints the top rising humans)
 *        tsx src/dexter/lp/rising.ts daemon     once a day at DAILY_UTC_HOUR (Fly service "rising")
 */
const DIR = process.env.LP_DIR ?? path.join(process.cwd(), "data", "lp");
const OUT = path.join(DIR, "rising");
const PREV = path.join(OUT, "latest.json");
const MAJORS = new Set(["JitoSOL", "USDC", "USDT", "JUP", "cbBTC", "mSOL", "bSOL", "jupSOL", "WBTC", "ETH", "INF", "SOL"]);
const DAILY_UTC_HOUR = Number(process.env.RISING_UTC_HOUR ?? 6);
const MODEL = process.env.RISING_MODEL ?? "claude-opus-5";

type Row = { owner: string; pool: string; symbol: string; opened: number; closed: number; hold_h: number; dep_sol: number; pnl_sol: number; bins: number; min_price: number; max_price: number; dep_token_share: number | null; base_fee: number; bin_step: number };
export type Profile = {
  owner: string; kind: "bot" | "human" | "unclear"; n21: number; n7: number; perDay: number; activeHours: number; quietGapH: number | null; sizeCv: number | null;
  roi7: number | null; roiPrev: number | null; win7: number | null; pnl7Sol: number; depMed: number; binsMed: number; widthMed: number | null; tokShare: number; baseFeeMed: number;
  binStepMed: number; holdMedMin: number; pools: number; topHours: number[]; rank?: number; prevRank?: number | null;
};

const med = (xs: number[]) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const cv = (xs: number[]) => {
  if (xs.length < 2) return null;
  const m = mean(xs);
  return m > 0 ? Math.sqrt(mean(xs.map((x) => (x - m) ** 2))) / m : null;
};

export function profiles(file = path.join(DIR, "positions.jsonl")): { end: number; all: Profile[] } {
  const rows: Row[] = [];
  let end = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    const r = JSON.parse(line) as Row & { closed: number | null; pnl_sol: number | null };
    if (!r.closed || r.pnl_sol === null || r.dep_sol < 0.2 || MAJORS.has(r.symbol)) continue;
    rows.push(r as Row);
    end = Math.max(end, r.closed);
  }
  const by = new Map<string, Row[]>();
  for (const r of rows) if (r.opened >= end - 21 * 86400) (by.get(r.owner) ?? by.set(r.owner, []).get(r.owner)!).push(r);
  const all: Profile[] = [];
  for (const [owner, rs] of by) {
    const ret = (r: Row) => Math.min(5, Math.max(-1, r.pnl_sol / r.dep_sol));
    const last7 = rs.filter((r) => r.opened >= end - 7 * 86400);
    const prev = rs.filter((r) => r.opened < end - 7 * 86400);
    const hours = new Array(24).fill(0);
    for (const r of rs) hours[new Date(r.opened * 1000).getUTCHours()]++;
    // Longest quiet stretch within each active day (circular), median over days: humans sleep.
    const days = new Map<number, Set<number>>();
    for (const r of rs) {
      const d = Math.floor(r.opened / 86400);
      (days.get(d) ?? days.set(d, new Set()).get(d)!).add(new Date(r.opened * 1000).getUTCHours());
    }
    const gaps: number[] = [];
    for (const hs of days.values()) {
      const s = [...hs].sort((a, b) => a - b);
      if (s.length < 2) continue;
      gaps.push(Math.max(...s.map((h, i) => ((s[(i + 1) % s.length] - h + 24) % 24) || 24)));
    }
    const perDay = rs.length / 21;
    const activeHours = hours.filter((x) => x > 0).length;
    const quietGapH = gaps.length ? med(gaps) : null;
    const sizeCv = cv(rs.map((r) => r.dep_sol));
    const bot = perDay > 40 || activeHours >= 22 || (quietGapH !== null && quietGapH < 4) || (sizeCv !== null && sizeCv < 0.02);
    const human = perDay <= 25 && quietGapH !== null && quietGapH >= 6 && activeHours <= 20 && sizeCv !== null && sizeCv >= 0.1;
    all.push({
      owner, kind: bot ? "bot" : human ? "human" : "unclear", n21: rs.length, n7: last7.length, perDay: +perDay.toFixed(2), activeHours, quietGapH, sizeCv: sizeCv === null ? null : +sizeCv.toFixed(2),
      roi7: last7.length ? +mean(last7.map(ret)).toFixed(4) : null, roiPrev: prev.length ? +mean(prev.map(ret)).toFixed(4) : null,
      win7: last7.length ? +(last7.filter((r) => ret(r) > 0).length / last7.length).toFixed(3) : null, pnl7Sol: +last7.reduce((a, r) => a + r.pnl_sol, 0).toFixed(3),
      depMed: +med(rs.map((r) => r.dep_sol)).toFixed(3), binsMed: med(rs.map((r) => r.bins)), widthMed: +med(rs.map((r) => (r.min_price > 0 ? r.max_price / r.min_price : NaN))).toFixed(2) || null,
      tokShare: +mean(rs.map((r) => r.dep_token_share ?? 0)).toFixed(2), baseFeeMed: med(rs.map((r) => r.base_fee)), binStepMed: med(rs.map((r) => r.bin_step)),
      holdMedMin: +(60 * med(rs.map((r) => r.hold_h))).toFixed(1), pools: new Set(rs.map((r) => r.pool)).size,
      topHours: hours.map((c, h) => [c, h]).sort((a, b) => b[0] - a[0]).slice(0, 4).map(([, h]) => h),
    });
  }
  return { end, all };
}

export function rising(all: Profile[], prev: Record<string, number>) {
  const r = all.filter((p) => p.n7 >= 10 && (p.roi7 ?? 0) > 0.02 && (p.win7 ?? 0) >= 0.6).sort((a, b) => (b.roi7 ?? 0) - (a.roi7 ?? 0));
  r.forEach((p, i) => {
    p.rank = i + 1;
    p.prevRank = prev[p.owner] ?? null;
  });
  return r;
}

const SYSTEM = `You are the strategy analyst for Dexter, a bot that copy-trades profitable Meteora DLMM liquidity providers on Solana memecoin pools (SOL pairs). Each day you receive profiles of the wallets whose LP results are rising, split into humans and bots by their activity pattern, plus the wallets Dexter currently copies.

Write a brief for the operator, Pedro, in Markdown with these sections:
1. Strategies the rising humans run: group them into 2-5 distinct playbooks. For each: the fingerprint (range width and bins, SOL vs token side, fee tier, hold time, size, trading hours), which wallets run it, and what it earned over the last 7 days.
2. What changed: new entrants, wallets climbing or falling in the ranking since the previous snapshot, and playbooks gaining or losing.
3. Copy list: which rising humans look copyable by Dexter (it copies within ~20 s, same bins, ~10% of equity, exits when they exit, 2h cap), which to only watch, and why. Holds under ~3 minutes, very large sizes, and token-heavy deposits (> 50% token) are not copyable.
4. Risks: anything in the numbers that looks like luck (few positions, one big win), crowding, or a pattern that could be exit liquidity.

Use only the numbers provided; say so when evidence is thin. Plain language, short sentences, no hype. Refer to wallets by their first 6 characters.

It is read on a phone in Telegram as plain text: no tables, no Markdown headers or bold, no code blocks. Number the four sections, use short "- " bullet lines, and keep the whole brief under 3,500 characters.`;

export async function brief(date: string, data: unknown): Promise<string> {
  const client = new Anthropic();
  const res = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    thinking: { type: "adaptive" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: SYSTEM,
    messages: [{ role: "user", content: `Snapshot ${date}. Data (JSON):\n${JSON.stringify(data)}` }],
  } as Anthropic.Beta.MessageCreateParamsNonStreaming);
  if (res.stop_reason === "refusal") throw new Error(`refusal: ${JSON.stringify(res.stop_details ?? null)}`);
  return res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
}

/** One brief a day on Telegram (next to the daily report; no event pings), split on paragraph breaks under 3,900. */
async function telegram(date: string, data: { rising_7d: { human: number; total: number } }, text: string) {
  const parts: string[] = [];
  let cur = `🧭 Rising wallets · ${date} (${data.rising_7d.human} humans of ${data.rising_7d.total} rising)\n\n`;
  for (const para of text.split(/\n{2,}/)) {
    if ((cur + para).length > 3900 && cur.trim()) {
      parts.push(cur.trim());
      cur = "";
    }
    cur += para + "\n\n";
  }
  if (cur.trim()) parts.push(cur.trim());
  for (const p of parts) await send(p);
}

export async function run(opts: { llm: boolean; telegram?: boolean }) {
  mkdirSync(OUT, { recursive: true });
  const { end, all } = profiles();
  const prev = existsSync(PREV) ? (JSON.parse(readFileSync(PREV, "utf8")) as { ranks: Record<string, number> }).ranks : {};
  const up = rising(all, prev);
  const humans = up.filter((p) => p.kind === "human");
  const date = new Date(end * 1000).toISOString().slice(0, 10);
  const copyList = (() => {
    for (const f of [path.join(DIR, "copy_wallets.json"), path.join(process.cwd(), "src", "dexter", "lp", "copy_wallets.json")]) if (existsSync(f)) return (JSON.parse(readFileSync(f, "utf8")) as { wallets: { owner: string }[] }).wallets.map((w) => w.owner);
    return [];
  })();
  const data = {
    harvest_until: new Date(end * 1000).toISOString().slice(0, 16),
    wallets_active_21d: { total: all.length, human: all.filter((p) => p.kind === "human").length, bot: all.filter((p) => p.kind === "bot").length, unclear: all.filter((p) => p.kind === "unclear").length },
    rising_7d: { total: up.length, human: humans.length, bot: up.filter((p) => p.kind === "bot").length },
    rising_humans_top: humans.slice(0, 20).map((p) => ({ ...p, owner: p.owner.slice(0, 6), on_copy_list: copyList.includes(p.owner) })),
    rising_bots_top: up.filter((p) => p.kind === "bot").slice(0, 5).map((p) => ({ owner: p.owner.slice(0, 6), roi7: p.roi7, n7: p.n7, perDay: p.perDay, holdMedMin: p.holdMedMin })),
    copy_list_size: copyList.length,
    field_meaning: "roi7/roiPrev = mean return per position in the last 7 days / the 14 before; win7 = share of last-7-day positions above 0; pnl7Sol = SOL made in the last 7 days; depMed = median deposit (SOL); binsMed/widthMed = range size (bins, max/min price); tokShare = token share of deposits (0 = SOL-only); holdMedMin = median hold (minutes); perDay = positions per day; topHours = busiest UTC hours; rank/prevRank = rank among rising wallets today / at the previous snapshot (null = new).",
  };
  writeFileSync(path.join(OUT, `${date}.json`), JSON.stringify({ ...data, rising_humans_full: humans.slice(0, 50) }, null, 1));
  writeFileSync(PREV, JSON.stringify({ date, ranks: Object.fromEntries(up.map((p) => [p.owner, p.rank!])) }));
  if (!opts.llm) return { date, data, text: null };
  const text = await brief(date, data);
  writeFileSync(path.join(OUT, `${date}.md`), `# Rising wallets · ${date}\n\n${text}\n`);
  if (opts.telegram) await telegram(date, data as { rising_7d: { human: number; total: number } }, text);
  return { date, data, text };
}

async function main() {
  if (process.argv.includes("daemon")) {
    // On start: today's brief right away if it doesn't exist yet (deploys, restarts), then daily.
    const today = new Date().toISOString().slice(0, 10);
    if (!existsSync(path.join(OUT, `${today}.md`)))
      await run({ llm: !!process.env.ANTHROPIC_API_KEY, telegram: true }).then((r) => console.log(`rising brief ${r.date}: ${r.text ? "written + sent" : "profiles only (no ANTHROPIC_API_KEY)"}`)).catch((e) => console.error(`rising: ${(e as Error).message}`));
    for (;;) {
      const now = new Date();
      const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), DAILY_UTC_HOUR));
      if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
      await new Promise((r) => setTimeout(r, next.getTime() - now.getTime()));
      await run({ llm: !!process.env.ANTHROPIC_API_KEY, telegram: true }).then((r) => console.log(`rising brief ${r.date}: ${r.text ? "written + sent" : "profiles only (no ANTHROPIC_API_KEY)"}`)).catch((e) => console.error(`rising: ${(e as Error).message}`));
    }
  }
  const r = await run({ llm: !process.argv.includes("--no-llm"), telegram: process.argv.includes("--send") });
  if (r.text) console.log(r.text);
  else {
    const d = r.data as { wallets_active_21d: unknown; rising_7d: unknown; rising_humans_top: Profile[] };
    console.log(JSON.stringify({ wallets: d.wallets_active_21d, rising: d.rising_7d }));
    for (const p of d.rising_humans_top.slice(0, 10)) console.log(`${p.owner} #${p.rank} (prev ${p.prevRank ?? "new"}) roi7 ${((p.roi7 ?? 0) * 100).toFixed(1)}% win ${((p.win7 ?? 0) * 100).toFixed(0)}% +${p.pnl7Sol} SOL · ${p.perDay}/day · hold ${p.holdMedMin}m · ${p.binsMed} bins · tok ${p.tokShare} · fee ${p.baseFeeMed}% · size ${p.depMed}`);
  }
}

if (path.basename(process.argv[1] ?? "") === "rising.ts") main();
