import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * TELEGRAM NOTIFIER for Pedro. A watcher, not a hook: it tails the paper and live logs (paper_log.jsonl,
 * live_log.jsonl, live_dry_log.jsonl) and every data/lp/ALERT_*.json kill-switch file, so the trading loops never
 * wait on Telegram and never change to add a message.
 *
 *   sends     kill-switch ALERTs (immediately), treasury stops, payouts, post-mortem verdicts, closes worse
 *             than −15%, and one daily summary (equity, paid to Pedro, win rate per variant)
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

export async function send(text: string) {
  if (!TOKEN || !CHAT) {
    console.log(`[notify] would send (TELEGRAM_* missing): ${text.replace(/\n/g, " | ").slice(0, 300)}`);
    return;
  }
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: CHAT, text: text.slice(0, 4000), disable_web_page_preview: true }),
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

/** One Telegram line per log event worth Pedro's attention, or null. */
function format(e: Record<string, unknown>, src: string): string | null {
  // Pedro, 28 Sep (later): "ping me with updates on my positions". With conviction mode there are only 2-3 big
  // positions, so every LIVE open, close and lower-bin conviction verdict is sent, plus a snapshot of all open
  // positions every SNAPSHOT_EVERY_H hours. Paper stays in the daily report.
  e.variant ??= src.startsWith("live_dry") ? "live-dry" : src.startsWith("live") ? "LIVE" : "paper";
  if (e.variant !== "LIVE") return null;
  switch (e.ev) {
    case "treasury":
      return `⚠️ LIVE treasury stop: ${(e.last as { note?: string } | undefined)?.note ?? e.action}. All positions closed, paused 24h.`;
    case "open":
      return `🟢 Opened ${e.name} · ${typeof e.size === "number" ? e.size.toFixed(2) : "?"} SOL · mcap $${typeof e.mcap === "number" ? Math.round(e.mcap / 1000) : "?"}k · base fee ${e.base_fee ?? "?"}%${e.sig ? `\nhttps://solscan.io/tx/${e.sig}` : ""}`;
    case "close":
      return `${typeof e.pnl === "number" && e.pnl >= 0 ? "✅" : "🔻"} Closed ${e.name} ${sol(e.pnl)} · ${e.reason} · held ${e.held_h ?? "?"}h`;
    case "conviction_check": {
      const pos = (e.position ?? {}) as { price_vs_entry?: number; value_vs_size?: number };
      return `🔍 ${e.name} in the lower bins (price ${pos.price_vs_entry ?? "?"}× entry, value ${pos.value_vs_size ?? "?"}× size): Jev says ${String(e.verdict).toUpperCase()} (P cut ${typeof e.p_cut === "number" ? e.p_cut.toFixed(2) : "?"})`;
    }
    default:
      return null;
  }
}

/** Every open LIVE position in one message: size, value, fees, price vs entry, time held. */
export function snapshot(): string | null {
  const live = readJson<{ open: { name: string; size: number; value: number; fees: number; entry: number; opened: number; conv?: { wasLow?: boolean; lastPCut?: number | null } }[]; treasury: { equity: number } }>(path.join(DIR, "live_state.json"));
  if (!live || !live.open.length) return null;
  const now = Date.now() / 1000;
  const lines = [`📍 Positions · equity ${live.treasury.equity.toFixed(3)} SOL`];
  for (const p of live.open) {
    const pnl = p.value - p.size;
    lines.push(`${pnl >= 0 ? "🟩" : "🟥"} ${p.name} ${p.size.toFixed(2)} SOL · ${sol(pnl)} (${((pnl / p.size) * 100).toFixed(1)}%) · fees ${(p.fees ?? 0).toFixed(4)} · ${((now - p.opened) / 3600).toFixed(1)}h${p.conv?.wasLow ? ` · dipped, last P cut ${p.conv.lastPCut?.toFixed(2) ?? "–"}` : ""}`);
  }
  return lines.join("\n");
}

type Closed = { variant?: string; name?: string; pnl?: number; closed?: number; exitReason?: string; size?: number };
const SNAPSHOT_EVERY_H = Number(process.env.SNAPSHOT_EVERY_H ?? 4);
const readJson = <T>(f: string): T | null => (existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as T) : null);

/** The daily report: LIVE first (equity, 24h result, best/worst, payouts, stops), then the paper leaderboard. */
export function summary(): string {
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
  const pms = [...liveEv, ...events("paper_log.jsonl")].filter((e) => e.ev === "postmortem");
  if (pms.length) lines.push(`🔎 post-mortems: ${pms.map((e) => `${e.cause ?? "?"}${typeof e.avoidable === "number" ? ` (avoidable ${Math.round(e.avoidable * 100)}%)` : ""}`).join(", ")}`);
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
  type Off = { bytes: Record<string, number>; alerts: string[]; summaryDay: string; lastSnap?: number };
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
      if (Date.now() - (off.lastSnap ?? 0) >= SNAPSHOT_EVERY_H * 3.6e6) {
        const snap = snapshot();
        if (snap) await send(snap);
        off.lastSnap = Date.now();
      }
      if (now.getUTCHours() === SUMMARY_HOUR_UTC && off.summaryDay !== today) {
        await send(summary());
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
  else if (process.argv.includes("summary")) send(summary());
  else if (process.argv.includes("snapshot")) send(snapshot() ?? "no open positions");
  else if (process.argv.includes("test")) send("✅ Dexter notifier connected.");
  else watch();
}
