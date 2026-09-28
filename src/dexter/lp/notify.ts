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
  // Live lines carry no variant; label them by log so Pedro always sees paper vs LIVE.
  e.variant ??= src.startsWith("live_dry") ? "live-dry" : src.startsWith("live") ? "LIVE" : "paper";
  switch (e.ev) {
    case "ALERT":
      return null; // sent from the ALERT_*.json file itself, with its details
    case "treasury":
      return `⚠️ Treasury stop (${e.variant}): ${(e.last as { note?: string } | undefined)?.note ?? e.action}. All positions closed.`;
    case "payout":
      return `💸 Payout (${e.variant}): ${sol(e.sol)} to Pedro · equity now ${typeof e.equity === "number" ? e.equity.toFixed(3) : "?"} SOL${e.sig ? `\nhttps://solscan.io/tx/${e.sig}` : ""}`;
    case "payout_booked_only":
      return `💸 Payout booked (${e.variant}, no transfer): ${sol(e.sol)}`;
    case "postmortem":
      return `🔎 Post-mortem ${String(e.id).split(":").slice(0, 2).join(":")}: cause ${e.cause ?? "?"}, avoidable ${typeof e.avoidable === "number" ? `${Math.round(e.avoidable * 100)}%` : "?"} (${e.trigger})`;
    case "open":
      // Every LIVE open (Pedro wants to see each one); paper opens stay quiet.
      return e.variant === "LIVE" ? `🟢 LIVE opened ${e.name} · ${typeof e.size === "number" ? e.size.toFixed(3) : "?"} SOL · mcap $${typeof e.mcap === "number" ? Math.round(e.mcap / 1000) : "?"}k${e.sig ? `\nhttps://solscan.io/tx/${e.sig}` : ""}` : null;
    case "close":
      if (e.variant === "LIVE") return `${typeof e.pnl === "number" && e.pnl >= 0 ? "✅" : "🔻"} LIVE closed ${e.name} at ${sol(e.pnl)} (${e.reason}, ${e.held_h ?? "?"}h)`;
      return typeof e.pnl === "number" && e.pnl <= -0.15 ? `📉 ${e.variant} closed ${e.name} at ${sol(e.pnl)} (${e.reason}, ${e.held_h}h)` : null;
    default:
      return null;
  }
}

export function summary(): string {
  if (!existsSync(STATE)) return "Dexter: no paper state yet.";
  const st = JSON.parse(readFileSync(STATE, "utf8")) as {
    open: { variant: string; value: number; fees: number; size: number }[];
    closed: { variant: string; pnl?: number; closed?: number }[];
    treasury?: Record<string, { equity: number; swept: number; hwm: number; costs: number; killed: boolean; pausedUntil: number }>;
  };
  const day = Date.now() / 1000 - 86400;
  const lines = ["📊 Dexter daily (paper)"];
  for (const [v, t] of Object.entries(st.treasury ?? {})) {
    const open = st.open.filter((p) => p.variant === v);
    const unreal = open.reduce((a, p) => a + p.value + p.fees - p.size, 0);
    const c24 = st.closed.filter((p) => p.variant === v && (p.closed ?? 0) > day);
    const wins = c24.filter((p) => (p.pnl ?? 0) > 0).length;
    lines.push(
      `${v}: equity ${t.equity.toFixed(3)} (${unreal >= 0 ? "+" : ""}${unreal.toFixed(3)} open, ${open.length} pos) · paid ${t.swept.toFixed(3)} · 24h ${c24.length} closed, ${c24.length ? Math.round((wins / c24.length) * 100) : 0}% won, ${sol(c24.reduce((a, p) => a + (p.pnl ?? 0), 0))}${t.killed ? " · KILLED" : ""}${t.pausedUntil > Date.now() / 1000 ? " · paused" : ""}`,
    );
  }
  return lines.join("\n");
}

async function watch() {
  type Off = { bytes: Record<string, number>; alerts: string[]; summaryDay: string };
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
  else if (process.argv.includes("test")) send("✅ Dexter notifier connected.");
  else watch();
}
