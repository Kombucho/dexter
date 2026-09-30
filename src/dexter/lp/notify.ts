import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { rpc } from "../rpc";
import { decisionsReport } from "./decisions";
import { degenActive, degenBags, degenDaily } from "../degen/report";

/**
 * TELEGRAM NOTIFIER for Pedro. A watcher, not a hook: it tails the paper and live logs (paper_log.jsonl,
 * live_log.jsonl, live_dry_log.jsonl) and every data/lp/ALERT_*.json kill-switch file, so the trading loops never
 * wait on Telegram and never change to add a message.
 *
 *   sends     (Pedro, 28 Sep: "these are the only updates I would like") the BAGS table (coin · P&L · fees · what
 *             Dexter thinks) every SNAPSHOT_EVERY_H hours and whenever Pedro asks in the chat ("how are my bags?"),
 *             the daily report, and kill-switch ALERTs (the one emergency). No per-open/close/check pings.
 *   env       TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID. Missing → logs "would send" lines instead (no-op).
 *   chat-id   `npm run lp:notify -- chat-id` reads getUpdates after Pedro messages the bot and prints his chat id.
 * The read offset is kept in data/lp/notify_offset.json, so a restart doesn't resend history.
 */
const DIR = path.join(process.cwd(), "data", "lp");
const LOGS = ["paper_log.jsonl", "live_log.jsonl", "live_dry_log.jsonl"];
const STATE = path.join(DIR, "paper_state.json");
const OFFSET = path.join(DIR, "notify_offset.json");
const POLL_MS = 15_000;
const SUMMARY_HOUR_UTC = Number(process.env.SUMMARY_HOUR_UTC ?? 7); // 09:00 in Florence (CEST)
const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = process.env.TELEGRAM_CHAT_ID;

export async function send(text: string, html = false) {
  // Mute switch (touch data/lp/MUTE_TELEGRAM, rm to resume): Pedro is following live, nothing goes out
  if (existsSync(path.join(DIR, "MUTE_TELEGRAM"))) {
    console.log(`[notify] muted: ${text.replace(/\n/g, " | ").slice(0, 300)}`);
    return;
  }
  if (!TOKEN || !CHAT) {
    console.log(`[notify] would send (TELEGRAM_* missing): ${text.replace(/\n/g, " | ").slice(0, 300)}`);
    return;
  }
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: CHAT, text: text.slice(0, 4000), disable_web_page_preview: true, ...(html ? { parse_mode: "HTML" } : {}) }),
    signal: AbortSignal.timeout(15_000),
  }).catch((e) => (console.log(`[notify] send failed: ${(e as Error).message}`), null));
  if (r && !r.ok) console.log(`[notify] telegram ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

async function chatId() {
  if (!TOKEN) return console.log("TELEGRAM_BOT_TOKEN missing");
  const j = (await (await fetch(`https://api.telegram.org/bot${TOKEN}/getUpdates`)).json()) as { result?: { message?: { chat?: { id: number; username?: string; first_name?: string } } }[] };
  const chats = new Map<number, string>();
  for (const u of j.result ?? []) if (u.message?.chat) chats.set(u.message.chat.id, u.message.chat.username ?? u.message.chat.first_name ?? "");
  if (!chats.size) return console.log("no messages yet: send the bot any message in Telegram, then run this again");
  for (const [id, who] of chats) console.log(`chat id ${id} (${who}) → set TELEGRAM_CHAT_ID=${id}`);
}

const sol = (x: unknown) => (typeof x === "number" ? `${x >= 0 ? "+" : ""}${x.toFixed(3)} SOL` : "?");

/** Per-event pings are off (Pedro, 28 Sep): positions go out only in the bags table. */
function format(_e: Record<string, unknown>, _src: string): string | null {
  return null;
}

const API = "https://dlmm.datapi.meteora.ag";
const BOT = process.env.DEXTER_BOT_PUBKEY ?? "AACAmvvRmuAm5XuKJB9BUBYMjx3Rq6MQAsNQfn95nqj5";
const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const pad = (t: string, n: number) => (t.length >= n ? t + " " : t + " ".repeat(n - t.length));

/** Dexter's latest read on each position, from the live log: last Jev check + any watch flag in the last 10 min. */
function lastReads(): Map<string, { check?: Record<string, unknown>; flag?: string }> {
  const f = path.join(DIR, "live_log.jsonl");
  const out = new Map<string, { check?: Record<string, unknown>; flag?: string }>();
  if (!existsSync(f)) return out;
  const size = statSync(f).size;
  const tail = readFileSync(f).subarray(Math.max(0, size - 400_000)).toString("utf8").split("\n").slice(1);
  const recent = Date.now() / 1000 - 600;
  for (const l of tail) {
    if (!l) continue;
    try {
      const e = JSON.parse(l) as Record<string, unknown>;
      const id = e.id as string | undefined;
      if (!id) continue;
      const r = out.get(id) ?? {};
      if (e.ev === "conviction_check" || e.ev === "exit_check") r.check = e;
      if (e.ev === "watch" && (e.flags as string[] | undefined)?.length && (e.t as number) > recent) r.flag = (e.flags as string[])[0];
      out.set(id, r);
    } catch {}
  }
  return out;
}

type LivePos = { id: string; pool: string; position: string; name: string; size: number; value: number; fees: number; entry: number; opened: number; setup?: string; conv?: { aboveSince?: number | null } };

/**
 * THE BAGS TABLE (Pedro, 28 Sep, the format he asked for): every open position with P&L (fees included, from
 * Meteora), fees, and one line of what Dexter thinks, plus the wallet marked to market vs what was funded.
 * `prev` holds each position's P&L % from the last table, for the "was" trend.
 */
export async function snapshot(prev: Record<string, number> = {}): Promise<string | null> {
  if (degenActive()) return degenBags(prev); // Pedro, 30 Sep: Dexter trades degen; the LP book is closed
  const live = readJson<{ open: LivePos[]; treasury: { funded?: number; hwm: number; swept: number } }>(path.join(DIR, "live_state.json"));
  if (!live) return null;
  const r = await fetch(`${API}/portfolio/open?user=${BOT}&page_size=50`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  const pools = new Map<string, { pnl: number; pct: number; fees: number; value: number }>();
  if (r?.ok) for (const p of ((await r.json()) as { pools?: Record<string, string>[] }).pools ?? []) pools.set(p.poolAddress, { pnl: Number(p.pnlSol), pct: Number(p.pnlSolPctChange), fees: Number(p.unclaimedFeesSol), value: Number(p.balancesSol) });
  const reads = lastReads();
  const now = Date.now() / 1000;
  const rows: string[] = [];
  let posValue = 0;
  let openPnl = 0;
  for (const p of live.open) {
    const m = pools.get(p.pool);
    const pnl = m?.pnl ?? p.value - p.size;
    const pct = m?.pct ?? ((p.value - p.size) / p.size) * 100;
    const fees = m?.fees ?? p.fees ?? 0;
    posValue += m ? m.value + m.fees : p.value;
    openPnl += pnl;
    const rd = reads.get(p.id);
    const c = rd?.check;
    const pos = (c?.position ?? {}) as { price_vs_entry?: number };
    let note: string;
    if (c?.ev === "exit_check") note = `in profit · exit odds ${typeof c.p_exit === "number" ? c.p_exit.toFixed(2) : "–"} → ${c.verdict}`;
    else if (c?.ev === "conviction_check") note = `cut odds ${typeof c.p_cut === "number" ? c.p_cut.toFixed(2) : "–"} → ${c.verdict}`;
    else if (p.conv?.aboveSince) note = `idle above range ${Math.round((now - p.conv.aboveSince) / 60)} min (recycled at 90)`;
    else note = p.setup === "pullback" ? "waiting for a dip to buy" : "no checks needed yet";
    if (typeof pos.price_vs_entry === "number") note += ` · price ${pos.price_vs_entry.toFixed(2)}× entry`;
    if (typeof prev[p.id] === "number") note += ` · was ${prev[p.id] >= 0 ? "+" : ""}${prev[p.id].toFixed(1)}%`;
    if (rd?.flag) note += ` · watch: ${rd.flag}`;
    prev[p.id] = pct;
    const coin = p.name.replace(/-SOL$/, "");
    rows.push(`${pad(coin.slice(0, 9), 10)}${pad(`${pnl >= 0 ? "+" : ""}${pnl.toFixed(3)} (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%)`, 18)}${fees.toFixed(3)}`, `  ↳ ${note}`);
  }
  for (const k of Object.keys(prev)) if (!live.open.some((p) => p.id === k)) delete prev[k];
  // Wallet marked to market: free SOL + positions (incl. fees) + position rent (refunded on close) + token-account rent.
  let wallet: number | null = null;
  try {
    const bal = await rpc.call<{ value: number }>("getBalance", [BOT]);
    const accts = live.open.length ? await rpc.call<{ value: ({ lamports: number } | null)[] }>("getMultipleAccounts", [live.open.map((p) => p.position), { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]) : { value: [] };
    const rent = accts.value.reduce((a, x) => a + (x?.lamports ?? 0), 0) / 1e9;
    wallet = bal.value / 1e9 + posValue + rent;
  } catch {}
  const funded = live.treasury.funded ?? live.treasury.hwm;
  const head = `👜 <b>Bags</b> · ${new Date().toISOString().slice(11, 16)} UTC`;
  if (!live.open.length) return `${head}\nno open positions${wallet !== null ? `\nwallet ${wallet.toFixed(3)} SOL · ${sol(wallet + live.treasury.swept - funded)} vs funded` : ""}`;
  const table = [`${pad("Coin", 10)}${pad("P&L SOL", 18)}Fees`, ...rows].map(esc).join("\n");
  const foot = `open ${sol(openPnl)}${wallet !== null ? ` · wallet ${wallet.toFixed(3)} SOL, ${sol(wallet + live.treasury.swept - funded)} vs funded ${funded.toFixed(2)}` : ""}`;
  return `${head}\n<pre>${table}</pre>\n${esc(foot)}`;
}

/** Pedro asking in the chat: anything about bags/positions/how → the table; "report"/"daily" → the daily report. */
async function inbox(off: { tgUpdate?: number; prevPct?: Record<string, number> }) {
  if (!TOKEN || !CHAT) return;
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/getUpdates?timeout=0&offset=${(off.tgUpdate ?? 0) + 1}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!r?.ok) return;
  const first = off.tgUpdate === undefined; // first run: mark old messages read, don't answer them
  for (const u of ((await r.json()) as { result?: { update_id: number; message?: { chat?: { id: number }; text?: string } }[] }).result ?? []) {
    off.tgUpdate = u.update_id;
    if (first) continue;
    const t = u.message?.text?.toLowerCase() ?? "";
    if (String(u.message?.chat?.id) !== String(CHAT) || !t) continue;
    if (/report|daily/.test(t)) await send(await summary());
    else if (/bag|position|how|pnl|p&l|status|\/start|\/bags/.test(t)) await send((await snapshot(off.prevPct ??= {})) ?? "no live state yet", true);
    else await send('Ask "how are my bags?" for positions, or "report" for the daily report.');
  }
}

type Closed = { variant?: string; name?: string; pnl?: number; closed?: number; exitReason?: string; size?: number };
const SNAPSHOT_EVERY_H = Number(process.env.SNAPSHOT_EVERY_H ?? 2);
const readJson = <T>(f: string): T | null => (existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as T) : null);

/** The daily report: LIVE first (equity, 24h result, best/worst, payouts, stops), then the paper leaderboard. */
export async function summary(): Promise<string> {
  if (degenActive()) return degenDaily();
  const day = Date.now() / 1000 - 86400;
  const lines = [`📊 Dexter daily · ${new Date().toISOString().slice(0, 10)}`];
  const live = readJson<{ open: { name: string; size: number; value: number; locked: number }[]; closed: Closed[]; treasury: { equity: number; swept: number; hwm: number; costs: number; killed: boolean; pausedUntil: number; funded?: number } }>(path.join(DIR, "live_state.json"));
  if (live) {
    const t = live.treasury;
    const c24 = live.closed.filter((p) => (p.closed ?? 0) > day);
    const pnl24 = c24.reduce((a, p) => a + (p.pnl ?? 0), 0);
    const unreal = live.open.reduce((a, p) => a + p.value - p.locked, 0);
    const funded = t.funded ?? t.hwm;
    const total = t.equity + t.swept - funded;
    lines.push(
      `\n🟢 LIVE · equity ${t.equity.toFixed(3)} SOL (${unreal >= 0 ? "+" : ""}${unreal.toFixed(3)} in ${live.open.length} open) · since start ${sol(total)} incl. ${t.swept.toFixed(3)} paid to you`,
      `24h: ${c24.length} closed · ${c24.length ? Math.round((c24.filter((p) => (p.pnl ?? 0) > 0).length / c24.length) * 100) : 0}% green · ${sol(pnl24)}`,
    );
    const sorted = [...c24].sort((a, b) => (b.pnl ?? 0) - (a.pnl ?? 0));
    if (sorted.length) lines.push(`best ${sorted[0].name} ${sol(sorted[0].pnl)} · worst ${sorted.at(-1)!.name} ${sol(sorted.at(-1)!.pnl)} (${sorted.at(-1)!.exitReason})`);
    // The economics model's three numbers: deployed SOL, r (24h return on deployed SOL), and the tail.
    const deployed = live.open.reduce((a, p) => a + p.size, 0);
    const r = deployed > 0 ? ((pnl24 + unreal) / deployed) * 100 : null;
    const worstPct = c24.length ? Math.min(...c24.map((p) => ((p.pnl ?? 0) / (p.size ?? 1)) * 100)) : null;
    lines.push(`model: deployed ${deployed.toFixed(2)} SOL · r ${r === null ? "?" : `${r >= 0 ? "+" : ""}${r.toFixed(2)}%`}/day (base 0.30) · worst position ${worstPct === null ? "–" : `${worstPct.toFixed(1)}%`}`);
    const goal = Number(process.env.COMPOUND_UNTIL_SOL ?? 0);
    if (goal > 0 && t.equity < goal) lines.push(`🌱 compounding: ${t.equity.toFixed(3)} / ${goal} SOL (${((t.equity / goal) * 100).toFixed(0)}%), nothing paid out until then`);
    if (t.killed) lines.push("⛔ KILL SWITCH active: waiting for you");
    else if (t.pausedUntil > Date.now() / 1000) lines.push("⏸ paused by the daily stop");
  }
  // Post-mortems and payouts in the last 24h, from the logs.
  const events = (f: string) => (existsSync(path.join(DIR, f)) ? readFileSync(path.join(DIR, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => (e.t as number) > day) : []);
  const liveEv = events("live_log.jsonl");
  const pays = liveEv.filter((e) => e.ev === "payout");
  if (pays.length) lines.push(`💸 paid to you: ${pays.map((e) => sol(e.sol)).join(", ")}`);
  // SOL spent outside any position (failed opens, reconciled leaks; orphan refunds are only logged): real, but in no position's P&L.
  const outside = liveEv.filter((e) => e.ev === "open_failed_cost" || e.ev === "untracked_cost");
  if (outside.length) lines.push(`🧾 outside positions (failed opens, strays): ${sol(outside.reduce((a, e) => a + Number(e.sol ?? 0), 0))} in ${outside.length}`);
  const pms = [...liveEv, ...events("paper_log.jsonl")].filter((e) => e.ev === "postmortem");
  if (pms.length) lines.push(`🔎 post-mortems: ${pms.map((e) => `${e.cause ?? "?"}${typeof e.avoidable === "number" ? ` (avoidable ${Math.round(e.avoidable * 100)}%)` : ""}`).join(", ")}`);
  // The decision ledger's brief (full ledger in the weekly review).
  try {
    lines.push("", ...decisionsReport().brief);
  } catch {}
  // Paper leaderboard: which brain would have done best.
  const st = readJson<{ open: { variant: string; value: number; fees: number; size: number }[]; closed: Closed[]; treasury?: Record<string, { equity: number; swept: number }> }>(STATE);
  if (st?.treasury) {
    const rows = Object.entries(st.treasury).map(([v, t]) => {
      const unreal = st.open.filter((p) => p.variant === v).reduce((a, p) => a + p.value + p.fees - p.size, 0);
      const all = st.closed.filter((p) => p.variant === v);
      return { v, total: t.equity + t.swept + unreal - 10, n: all.length, win: all.length ? all.filter((p) => (p.pnl ?? 0) > 0).length / all.length : 0 };
    });
    rows.sort((a, b) => b.total - a.total);
    lines.push(`\n🧪 paper (10 SOL each): ${rows.map((r) => `${r.v} ${sol(r.total)} (${r.n}, ${Math.round(r.win * 100)}%)`).join(" · ")}`);
  }
  return lines.join("\n");
}

async function watch() {
  type Off = { bytes: Record<string, number>; alerts: string[]; summaryDay: string; lastSnap?: number; tgUpdate?: number; prevPct?: Record<string, number> };
  const off: Off = existsSync(OFFSET) ? JSON.parse(readFileSync(OFFSET, "utf8")) : { bytes: {}, alerts: [], summaryDay: "" };
  if (typeof (off as unknown as { bytes: unknown }).bytes === "number") off.bytes = { "paper_log.jsonl": (off as unknown as { bytes: number }).bytes }; // old format
  off.alerts ??= [];
  // First run: start at the end of each log, so history isn't replayed to Pedro.
  for (const f of LOGS) if (off.bytes[f] === undefined) off.bytes[f] = existsSync(path.join(DIR, f)) ? statSync(path.join(DIR, f)).size : 0;
  console.log(`[notify] watching ${LOGS.join(", ")} + ALERT_*.json · telegram ${TOKEN && CHAT ? "on" : "OFF (missing env)"}`);
  for (;;) {
    try {
      for (const f of LOGS) {
        const file = path.join(DIR, f);
        if (!existsSync(file)) continue;
        const size = statSync(file).size;
        if (size < off.bytes[f]) off.bytes[f] = 0; // rotated
        if (size <= off.bytes[f]) continue;
        const chunk = readFileSync(file).subarray(off.bytes[f], size).toString("utf8");
        const lastNl = chunk.lastIndexOf("\n");
        if (lastNl < 0) continue;
        for (const l of chunk.slice(0, lastNl).split("\n")) {
          if (!l) continue;
          try {
            const msg = format(JSON.parse(l), f);
            if (msg) await send(msg);
          } catch {}
        }
        off.bytes[f] += Buffer.byteLength(chunk.slice(0, lastNl + 1));
      }
      for (const a of readdirSync(DIR).filter((x) => /^ALERT_.*\.json$/.test(x))) {
        const key = `${a}:${statSync(path.join(DIR, a)).mtimeMs}`;
        if (off.alerts.includes(key)) continue;
        const j = JSON.parse(readFileSync(path.join(DIR, a), "utf8")) as { message?: string; treasury?: { equity?: number; hwm?: number } };
        await send(`🛑 ${a.replace(/^ALERT_|\.json$/g, "")}: ${j.message ?? "kill switch"}\nequity ${j.treasury?.equity?.toFixed(3) ?? "?"} SOL · high-water ${j.treasury?.hwm?.toFixed(3) ?? "?"} SOL`);
        off.alerts.push(key);
      }
      const now = new Date();
      const today = now.toISOString().slice(0, 10);
      await inbox(off);
      if (Date.now() - (off.lastSnap ?? 0) >= SNAPSHOT_EVERY_H * 3.6e6) {
        const snap = await snapshot((off.prevPct ??= {}));
        if (snap) await send(snap, true);
        off.lastSnap = Date.now();
      }
      if (now.getUTCHours() === SUMMARY_HOUR_UTC && off.summaryDay !== today) {
        await send(await summary());
        off.summaryDay = today;
      }
      writeFileSync(OFFSET, JSON.stringify(off));
    } catch (e) {
      console.log(`[notify] ${(e as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

if (process.argv[1]?.endsWith("notify.ts")) {
  if (process.argv.includes("chat-id")) chatId();
  else if (process.argv.includes("summary")) summary().then((t) => (process.argv.includes("print") ? console.log(t) : send(t)));
  else if (process.argv.includes("snapshot")) snapshot().then((t) => (process.argv.includes("print") ? console.log(t) : send(t ?? "no live state", true)));
  else if (process.argv.includes("test")) send("✅ Dexter notifier connected.");
  else watch();
}
