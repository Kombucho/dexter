import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * TELEGRAM NOTIFIER for Pedro. A watcher, not a hook: it tails data/lp/paper_log.jsonl (and later the live log),
 * so the trading loop never waits on Telegram and never changes to add a message.
 *
 *   sends     kill-switch ALERTs (immediately), treasury stops, payouts, post-mortem verdicts, closes worse
 *             than −15%, and one daily summary (equity, paid to Pedro, win rate per variant)
 *   env       TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID. Missing → logs "would send" lines instead (no-op).
 *   chat-id   `npm run lp:notify -- chat-id` reads getUpdates after Pedro messages the bot and prints his chat id.
 * The read offset is kept in data/lp/notify_offset.json, so a restart doesn't resend history.
 */
const DIR = path.join(process.cwd(), "data", "lp");
const LOG = path.join(DIR, process.env.NOTIFY_LOG ?? "paper_log.jsonl");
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
function format(e: Record<string, unknown>): string | null {
  switch (e.ev) {
    case "ALERT":
      return `🛑 KILL SWITCH (${e.variant}): −30% from high-water mark. Dexter stopped this bankroll; post-mortems are running. Restart only by hand after review.`;
    case "treasury":
      return `⚠️ Treasury stop (${e.variant}): ${(e.last as { note?: string } | undefined)?.note ?? e.action}. All positions closed.`;
    case "payout":
      return `💸 Payout (${e.variant}): ${sol(e.sol)} to Pedro · equity now ${typeof e.equity === "number" ? e.equity.toFixed(3) : "?"} SOL`;
    case "postmortem":
      return `🔎 Post-mortem ${String(e.id).split(":").slice(0, 2).join(":")}: cause ${e.cause ?? "?"}, avoidable ${typeof e.avoidable === "number" ? `${Math.round(e.avoidable * 100)}%` : "?"} (${e.trigger})`;
    case "close":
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
  let off = existsSync(OFFSET) ? (JSON.parse(readFileSync(OFFSET, "utf8")) as { bytes: number; summaryDay: string }) : { bytes: existsSync(LOG) ? statSync(LOG).size : 0, summaryDay: "" };
  console.log(`[notify] watching ${path.basename(LOG)} from byte ${off.bytes} · telegram ${TOKEN && CHAT ? "on" : "OFF (missing env)"}`);
  for (;;) {
    try {
      if (existsSync(LOG)) {
        const size = statSync(LOG).size;
        if (size < off.bytes) off.bytes = 0; // log rotated
        if (size > off.bytes) {
          const fd = readFileSync(LOG);
          const chunk = fd.subarray(off.bytes, size).toString("utf8");
          const lastNl = chunk.lastIndexOf("\n");
          if (lastNl >= 0) {
            for (const l of chunk.slice(0, lastNl).split("\n")) {
              if (!l) continue;
              try {
                const msg = format(JSON.parse(l));
                if (msg) await send(msg);
              } catch {}
            }
            off.bytes += Buffer.byteLength(chunk.slice(0, lastNl + 1));
          }
        }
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
