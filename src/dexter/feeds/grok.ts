import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

/**
 * Pedro's quant Grok bot (17 Oct: "I want you to talk with my Grokbot"). xAI's Responses API with Grok's own search
 * tools on: X search (posts, accounts, live) and web search. The bot's instructions live in prompts/grok-quant.md
 * (copied from Pedro's grok.com bot; the app's bots have no API, so the API runs Grok with those instructions).
 *
 *   npm run grok -- "message"        talk: continues the open thread (previous_response_id), prints the answer + sources
 *   npm run grok -- new "message"    start a fresh thread
 *   npm run grok -- log              the thread so far
 *
 * Every turn is appended to data/grok/thread.jsonl (who said what, sources, tokens, cost), so Pedro reads the same chat.
 */
const API = "https://api.x.ai/v1";
const MODEL = () => process.env.GROK_MODEL ?? "grok-4";
const DIR = () => path.join(process.cwd(), "data", "grok");
const LOG = () => path.join(DIR(), "thread.jsonl");
const STATE = () => path.join(DIR(), "thread.json");
const PROMPT = () => path.join(process.cwd(), "prompts", "grok-quant.md");

const DEFAULT_SYSTEM = `You are Pedro's quant research bot for Solana memecoins. Pedro only trades coins at $2M+ market cap (floor.ts ACT), at least an hour old.
You have live X search and web search: use them, and cite the posts and accounts you read. Separate paid or coordinated
shilling (KOL rounds, copy-paste posts, fresh bot accounts) from organic talk. Give numbers where you can (mention pace,
accounts, follower sizes, time), say what you could not verify, and never invent a post. You talk with Dexter, Pedro's
quant system (an AI agent that reads on-chain holders via Karma and asks a calibrated model for drop odds); answer it
plainly and briefly, like a colleague.`;

export const grokReady = () => !!process.env.XAI_API_KEY;
const system = () => (existsSync(PROMPT()) && readFileSync(PROMPT(), "utf8").trim()) || DEFAULT_SYSTEM;

type Out = { text: string; sources: string[]; id: string; usage: Record<string, unknown> | null; cost_usd: number | null };

/** One Grok turn. `thread` continues a conversation by the previous response id; `search` turns X + web search on. */
export async function grokAsk(input: string, opts: { thread?: string | null; search?: boolean; timeoutMs?: number } = {}): Promise<Out> {
  if (!grokReady()) throw new Error("XAI_API_KEY is not set (Dexter/.env.local)");
  const body: Record<string, unknown> = {
    model: MODEL(),
    input: opts.thread ? [{ role: "user", content: input }] : [{ role: "system", content: system() }, { role: "user", content: input }],
    ...(opts.thread ? { previous_response_id: opts.thread } : {}),
    ...(opts.search !== false ? { tools: [{ type: "x_search" }, { type: "web_search" }] } : {}),
    store: true,
  };
  const r = await fetch(`${API}/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.XAI_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 240_000),
  });
  const j = (await r.json().catch(() => null)) as any;
  if (!r.ok) throw new Error(`xAI ${r.status}: ${JSON.stringify(j?.error ?? j).slice(0, 400)}`);
  const msgs = (j.output ?? []).filter((o: any) => o.type === "message");
  const parts = msgs.flatMap((m: any) => m.content ?? []).filter((c: any) => c.type === "output_text");
  const text = parts.map((c: any) => c.text).join("\n").trim() || j.output_text || "";
  const sources = [...new Set<string>([
    ...(j.citations ?? []).map((c: any) => (typeof c === "string" ? c : c?.url)),
    ...parts.flatMap((c: any) => (c.annotations ?? []).map((a: any) => a.url)),
  ].filter(Boolean))];
  const cost = j.usage?.cost_in_usd_ticks != null ? j.usage.cost_in_usd_ticks / 1e10 : (j.usage?.cost ?? null);
  return { text, sources, id: j.id, usage: j.usage ?? null, cost_usd: cost };
}

/** The open thread on disk: Dexter (or Claude, through Dexter) and Grok, turn by turn. */
export async function grokTalk(message: string, fresh = false) {
  mkdirSync(DIR(), { recursive: true });
  const st = !fresh && existsSync(STATE()) ? (JSON.parse(readFileSync(STATE(), "utf8")) as { last: string; started: number }) : null;
  const at = Date.now();
  writeFileSync(LOG(), JSON.stringify({ at, who: "dexter", text: message, thread_start: !st }) + "\n", { flag: "a" });
  const out = await grokAsk(message, { thread: st?.last ?? null });
  writeFileSync(LOG(), JSON.stringify({ at: Date.now(), who: "grok", text: out.text, sources: out.sources, id: out.id, usage: out.usage, cost_usd: out.cost_usd }) + "\n", { flag: "a" });
  writeFileSync(STATE(), JSON.stringify({ last: out.id, started: st?.started ?? at }));
  return out;
}

if (process.argv[1]?.endsWith("grok.ts")) {
  const [a, ...rest] = process.argv.slice(2);
  (async () => {
    if (a === "log") {
      if (!existsSync(LOG())) return console.log("no thread yet");
      for (const l of readFileSync(LOG(), "utf8").trim().split("\n").map((x) => JSON.parse(x))) console.log(`\n${l.thread_start ? "──── new thread ────\n" : ""}[${l.who}] ${new Date(l.at).toISOString().slice(5, 16)}\n${l.text}${l.sources?.length ? `\n  sources: ${l.sources.slice(0, 8).join(" · ")}` : ""}`);
      return;
    }
    const fresh = a === "new", msg = (fresh ? rest : [a, ...rest]).join(" ").trim();
    if (!msg) return console.log('usage: npm run grok -- [new] "message" | log');
    const out = await grokTalk(msg, fresh);
    console.log(out.text);
    if (out.sources.length) console.log(`\nsources (${out.sources.length}): ${out.sources.slice(0, 10).join(" · ")}`);
    console.log(`\n${MODEL()} · ${out.usage ? `${(out.usage as any).input_tokens ?? "?"} in / ${(out.usage as any).output_tokens ?? "?"} out` : ""}${out.cost_usd != null ? ` · $${out.cost_usd.toFixed(4)}` : ""} · thread ${out.id}`);
  })().catch((e) => { console.error((e as Error).message); process.exit(1); });
}
