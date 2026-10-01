import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * DEGEN TELEGRAM REPORTS (Pedro, 30 Sep: "adjust the telegram reports they're all messed up"). The degen book is the
 * only thing Telegram reports on: the bags table (every 2h and on ask) and the daily report, both sent by
 * lp/notify.ts. Money is counted from the wallet (free SOL + coins at live sell quotes) against what was funded,
 * never from the book alone: on 30 Sep the book wrote off 10 coins the wallet still held.
 */
const DIR = process.env.DEGEN_DIR ?? path.join(process.cwd(), "data", "degen");
const BOT = process.env.DEXTER_BOT_PUBKEY ?? "AACAmvvRmuAm5XuKJB9BUBYMjx3Rq6MQAsNQfn95nqj5";
const FUNDED = Number(process.env.DEGEN_FUNDED_SOL ?? 3.82);
const TRAIL = 0.3;

type Pos = { id: string; mint: string; symbol: string; mode: string; opened: number; cost: number; realized: number; lastValue: number; lastRet: number; tp1Done: boolean; ladderHit?: number; peakPx?: number; entryPx?: number; stop?: number; tp1?: number; closed?: number; pnl?: number; ret?: number; exitReason?: string; why?: { p?: number } };
type State = { cash: number; open: Pos[]; closed: Pos[] };

export const degenActive = () => existsSync(path.join(DIR, "state.json"));
const state = (): State => JSON.parse(readFileSync(path.join(DIR, "state.json"), "utf8"));
const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const pad = (t: string, n: number) => (t.length >= n ? t + " " : t + " ".repeat(n - t.length));
const sgn = (x: number, d = 3) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
const pc = (x: number) => `${sgn(x * 100, 1)}%`;
const age = (s: number) => (s < 3600 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(s < 36000 ? 1 : 0)}h`);
const reasons: Record<string, string> = { stop_loss: "stop", trail: "trail", no_route_rugged: "rugged", fee_raise: "fee raised" };

/** Wallet marked to market: free SOL plus every open coin at its last live sell quote. The balance is read BEFORE the
 *  book, so a sell landing in between is counted once (still a coin in the book), never twice. */
async function freeSol() {
  let sol: number | null = null;
  for (const url of [process.env.SOLANA_RPC_URL, process.env.SOLANA_FALLBACK_RPC_URL, "https://api.mainnet-beta.solana.com"].filter(Boolean) as string[]) {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [BOT] }), signal: AbortSignal.timeout(10_000) }).catch(() => null);
    const v = r?.ok ? ((await r.json().catch(() => null)) as { result?: { value: number } } | null)?.result?.value : undefined;
    if (typeof v === "number") { sol = v / 1e9; break; }
  }
  return sol;
}
function wallet(sol: number | null, st: State) {
  const coins = st.open.reduce((a, q) => a + q.lastValue, 0);
  return sol === null ? null : { sol, coins, total: sol + coins };
}
const walletLine = (w: ReturnType<typeof wallet>) =>
  w ? `wallet ${w.total.toFixed(3)} SOL (${w.sol.toFixed(3)} free + ${w.coins.toFixed(3)} in coins) · ${sgn(w.total - FUNDED)} vs ${FUNDED} funded` : "wallet: RPC unavailable";

/** The bags table: coin · P&L (fees and banked TP1 included) · what Dexter is waiting for. */
export async function degenBags(prev: Record<string, number> = {}): Promise<string> {
  const sol = await freeSol();
  const st = state();
  const now = Date.now() / 1000;
  const paused = existsSync(path.join(DIR, "PAUSE"));
  const head = `👜 <b>Bags</b> · ${new Date().toLocaleTimeString("en-GB", { timeZone: "Europe/Rome", hour: "2-digit", minute: "2-digit" })}${paused ? " · ⏸ PAUSED (no new buys)" : ""}`;
  const rows: string[] = [];
  const open = [...st.open].sort((a, b) => b.lastRet - a.lastRet);
  const dipEx = (JSON.parse(readFileSync(path.join(DIR, "params.json"), "utf8")) as { dip: { exits: { sl: number; tp1: number } } }).dip.exits;
  for (const q of open) {
    const pnl = q.realized + q.lastValue - q.cost;
    const lv = q.mode === "dip" ? null : [1.5, 2, 3].map((m) => m + Math.max(0, (q.tp1 ?? 0.25) - 0.25));
    const hit = q.ladderHit ?? (q.tp1Done ? 1 : 0);
    const peakX = q.peakPx && q.entryPx ? q.peakPx / q.entryPx : 0;
    const trail = `trails ${peakX >= 2 ? `20% (peak ${peakX.toFixed(1)}x)` : `${TRAIL * 100}%`} off the peak`;
    const nextSell = lv && hit < lv.length ? `next 25% at ${lv[hit].toFixed(1)}x` : "";
    let note = q.tp1Done ? [`runner: ${hit} sold`, nextSell, trail].filter(Boolean).join(" · ") : lv ? `stop -35% · ${nextSell}` : `dip · stop ${pc(-(q.stop ?? dipEx.sl))} · TP1 ${pc(q.tp1 ?? dipEx.tp1)}`;
    note += ` · ${age(now - q.opened)}`;
    if (typeof prev[q.id] === "number") note += ` · was ${pc(prev[q.id])}`;
    prev[q.id] = q.lastRet;
    rows.push(`${pad(q.symbol.slice(0, 9), 10)}${pad(sgn(pnl), 8)}${pc(q.lastRet)}`, `  ↳ ${note}`);
  }
  for (const k of Object.keys(prev)) if (!st.open.some((q) => q.id === k)) delete prev[k];
  const since = now - 2 * 3600;
  const closes = st.closed.filter((q) => (q.closed ?? 0) >= since);
  const openPnl = open.reduce((a, q) => a + q.realized + q.lastValue - q.cost, 0);
  const lines = [head];
  lines.push(open.length ? `<pre>${[`${pad("Coin", 10)}${pad("SOL", 8)}P&L`, ...rows].map(esc).join("\n")}</pre>` : "no open coins");
  if (closes.length) lines.push(esc(`closed (2h): ${closes.map((q) => `${q.symbol} ${sgn(q.pnl ?? 0)} (${reasons[q.exitReason ?? ""] ?? q.exitReason})`).join(" · ")}`));
  lines.push(esc(`${open.length} open ${sgn(openPnl)} SOL · ${walletLine(wallet(sol, st))}`));
  lines.push(...rhSection(2));
  return lines.join("\n");
}

/** The Robinhood paper watcher (degen/robinhood.ts), booked in USD: a short section under the Solana numbers. */
const RH = path.join(process.cwd(), "data", "degen", "robinhood", "state.json");
type RhPos = { symbol: string; opened: number; cost: number; realized: number; lastValue: number; lastRet: number; ladderHit: number; closed?: number; pnl?: number; exitReason?: string };
function rhSection(sinceH: number): string[] {
  if (!existsSync(RH)) return [];
  const st = JSON.parse(readFileSync(RH, "utf8")) as { cash: number; open: RhPos[]; closed: RhPos[] };
  const now = Date.now() / 1000;
  const usd = (x: number) => `${x >= 0 ? "+" : "-"}$${Math.abs(x).toFixed(2)}`;
  const open = [...st.open].sort((a, b) => b.lastRet - a.lastRet);
  const closes = st.closed.filter((q) => (q.closed ?? 0) >= now - sinceH * 3600);
  const all = st.closed.reduce((a, q) => a + (q.pnl ?? 0), 0);
  const equity = st.cash + st.open.reduce((a, q) => a + q.lastValue, 0);
  const lines = [`🟢 <b>Robinhood</b> (paper, USD)`];
  if (open.length) lines.push(`<pre>${open.map((q) => `${pad(q.symbol.slice(0, 9), 10)}${pad(usd(q.realized + q.lastValue - q.cost), 9)}${pc(q.lastRet)}${q.ladderHit ? ` · ${q.ladderHit} sold` : ""} · ${age(now - q.opened)}`).map(esc).join("\n")}</pre>`);
  if (closes.length) lines.push(esc(`closed (${sinceH}h): ${closes.map((q) => `${q.symbol} ${usd(q.pnl ?? 0)} (${reasons[q.exitReason ?? ""] ?? q.exitReason})`).join(" · ")}`));
  lines.push(esc(`${open.length} open · ${st.closed.length} closed ${usd(all)} · book $${equity.toFixed(0)} of $1000`));
  return lines;
}

/** The daily report: the last 24h of trades, what Jev called, Claude's tuning, and the wallet vs funded. */
export async function degenDaily(): Promise<string> {
  const sol = await freeSol();
  const st = state();
  const day = Date.now() / 1000 - 86400;
  const c = st.closed.filter((q) => (q.closed ?? 0) >= day);
  const net = c.reduce((a, q) => a + (q.pnl ?? 0), 0);
  const green = c.filter((q) => (q.pnl ?? 0) > 0);
  const log = existsSync(path.join(DIR, "log.jsonl")) ? readFileSync(path.join(DIR, "log.jsonl"), "utf8").trim().split("\n").slice(-20000) : [];
  const ev = log.map((l) => { try { return JSON.parse(l) as { t: number; ev: string; applied?: Record<string, [unknown, unknown]>; suggested?: Record<string, [unknown, unknown]>; rationale?: string; to?: number }; } catch { return null; } }).filter((e) => e && e.t >= day) as { t: number; ev: string; applied?: Record<string, [unknown, unknown]>; suggested?: Record<string, [unknown, unknown]>; rationale?: string; to?: number }[];
  const buys = ev.filter((e) => e.ev === "open").length;
  const lines = [`📊 Dexter daily · ${new Date().toISOString().slice(0, 10)}${existsSync(path.join(DIR, "PAUSE")) ? " · ⏸ PAUSED" : ""}`, walletLine(wallet(sol, st))];
  lines.push(`24h: ${buys} buys · ${c.length} closed · ${green.length} green · net ${sgn(net)} SOL`);
  if (c.length) {
    const s = [...c].sort((a, b) => (b.pnl ?? 0) - (a.pnl ?? 0));
    lines.push(`${green.length ? `best ${s[0].symbol} ${sgn(s[0].pnl ?? 0)} · ` : ""}worst ${s.at(-1)!.symbol} ${sgn(s.at(-1)!.pnl ?? 0)} (${reasons[s.at(-1)!.exitReason ?? ""] ?? s.at(-1)!.exitReason})`);
    const avgP = (xs: Pos[]) => (xs.length ? (xs.reduce((a, q) => a + (q.why?.p ?? 0), 0) / xs.length).toFixed(2) : "–");
    lines.push(`Jev: avg call ${avgP(green)} on green trades, ${avgP(c.filter((q) => (q.pnl ?? 0) <= 0))} on red`);
  }
  const runners = st.open.filter((q) => q.tp1Done).length;
  lines.push(`open ${st.open.length}${runners ? ` (${runners} runner${runners > 1 ? "s" : ""})` : ""} · ${sgn(st.open.reduce((a, q) => a + q.realized + q.lastValue - q.cost, 0))} SOL unrealised`);
  for (const r of ev.filter((e) => e.ev === "review" && e.suggested)) {
    const sug = Object.entries(r.suggested ?? {}).map(([k, [a, b]]) => `${k} ${a}→${b}`).join(", ");
    lines.push(`🧠 Claude suggests (your call): ${sug || "no changes"}${r.rationale ? `\n   why: ${r.rationale.slice(0, 300)}` : ""}`);
  }
  lines.push(...rhSection(24));
  return lines.join("\n");
}

if (path.basename(process.argv[1] ?? "") === "report.ts") (process.argv.includes("daily") ? degenDaily() : degenBags()).then(console.log);
