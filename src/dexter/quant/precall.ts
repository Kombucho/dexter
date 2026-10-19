/**
 * Who is in before the good callers? (Pedro, 19 Oct: "investigate the top 50 karma callers, the conditions behind them
 * aping in, which wallets were involved 15 minutes before they aped in and profited after… I wanna see if there's a
 * pre-accumulation pattern behind these callers and wallets, and these are the crews we'll monitor". Then: "not just
 * pumpfun, use gmgn, all wallets".)
 *
 * Karma's side-wallets job asks a different question (which wallet works ONE caller's calls) and drops a wallet that
 * front-runs many callers as a generic bot. Here that wallet is the point: a hand that keeps buying 15 minutes before
 * DIFFERENT good callers, on the calls that then worked, is either informed or a crew feeding the callers.
 *
 * Per call of Karma's top callers (lower karma bound, n >= 8): every WIN call, plus as many LOSS/RUG calls as a control.
 *   pump.fun swap feed  every trade from 15 min before the call to 15 min after (all wallets, pump + PumpSwap);
 *                       a pre-buyer that sold after the call for more SOL than it paid = profited
 *   GMGN token traders  the coin's top 100 by profit on every venue: one whose first hold falls in the 15 min before the
 *                       call and is in profit = profited (catches Meteora / Raydium and wallets held past 15 min)
 * A wallet's evidence is how often it is a profitable pre-buyer on WIN calls, against how often it is a pre-buyer at
 * all on the control calls: a sniper bot buys before everything, so it shows up before the losers too.
 * Conditions: the 15-minute pre-window of WIN calls against the control (flow, buyers, drift, concentration, clones).
 *
 *   npm run quant -- precall [callers=50]      → data/quant/precall-<date>.json (saved every 20 calls; reruns hit cache)
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FileCache } from "../../karma/cache";
import { tradesBetween, type CoinTrade } from "../../karma/side-wallets";
import { traders } from "../feeds/gmgn";
import { topCallers } from "./read";

const PRE = 15 * 60, POST = 15 * 60;
const KARMA_DIR = process.env.KARMA_DIR ?? path.join(process.env.HOME ?? "", "Desktop", "03_Code", "Karma");
const OUT = () => path.join(process.cwd(), "data", "quant", `precall-${new Date().toISOString().slice(0, 10)}.json`);
type H = Record<string, any>;
type Call = { caller: string; handle: string; mint: string; symbol: string; at: number; label: string; peak: number | null; ret24: number | null };
type Hit = { wallet: string; src: "pump" | "gmgn"; profited: boolean; sol_in?: number; sol_out?: number; profit_usd?: number; first_at?: number; role?: string[]; platform?: string[]; name?: string | null; funder?: string | null; funder_name?: string | null };
type Read = Call & { ok: boolean; feat: Record<string, number | null>; hits: Hit[] };

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const median = (a: number[]) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
/** P(a random WIN call scores higher than a random control call): 0.5 = no signal. */
const auc = (w: number[], c: number[]) => { let s = 0, n = 0; for (const x of w) for (const y of c) { s += x > y ? 1 : x === y ? 0.5 : 0; n++; } return n ? s / n : null; };

function callsOf(n: number): Call[] {
  const top = new Map(topCallers(n).map((c) => [c.wallet, c]));
  const out: Call[] = [];
  for (const f of readdirSync(path.join(KARMA_DIR, "validation"))) {
    if (!f.endsWith(".json")) continue;
    let j: H; try { j = JSON.parse(readFileSync(path.join(KARMA_DIR, "validation", f), "utf8")); } catch { continue; }
    if (!top.has(j.wallet)) continue;
    const scored = (j.tokens ?? []).filter((t: H) => t.status === "scored" && t.entry_time && t.mint && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t.mint));
    const mk = (t: H): Call => ({ caller: j.wallet, handle: j.handle, mint: t.mint, symbol: t.symbol ?? "?", at: t.entry_time, label: t.label, peak: t.copy_peak_multiple ?? null, ret24: t.copy_return_24h ?? null });
    const wins = scored.filter((t: H) => t.label === "WIN");
    const ctrl = scored.filter((t: H) => t.label === "LOSS" || t.label === "RUG").sort((a: H, b: H) => b.entry_time - a.entry_time).slice(0, Math.max(wins.length, 2));
    out.push(...wins.map(mk), ...ctrl.map(mk));
  }
  return out.sort((a, b) => b.at - a.at);
}

function preFeatures(pre: CoinTrade[]): Record<string, number | null> {
  const buys = pre.filter((t) => t.buy), sells = pre.filter((t) => !t.buy);
  const buySol = buys.reduce((a, t) => a + t.sol, 0), sellSol = sells.reduce((a, t) => a + t.sol, 0);
  const per = new Map<string, number>(); for (const t of buys) per.set(t.wallet, (per.get(t.wallet) ?? 0) + t.sol);
  const asc = [...pre].filter((t) => t.price_usd).sort((a, b) => a.at - b.at);
  // the same SOL amount bought by 3+ different wallets in the window: one bag spread over many hands
  const amt = new Map<string, Set<string>>(); for (const t of buys) { const k = t.sol.toFixed(2); if (t.sol >= 0.05) amt.set(k, (amt.get(k) ?? new Set()).add(t.wallet)); }
  return {
    trades: pre.length, buyers: per.size, sellers: new Set(sells.map((t) => t.wallet)).size,
    buy_sol: +buySol.toFixed(2), net_sol: +(buySol - sellSol).toFixed(2), buy_share: pre.length ? +(buys.length / pre.length).toFixed(2) : null,
    drift: asc.length >= 2 ? +(asc[asc.length - 1].price_usd! / asc[0].price_usd! - 1).toFixed(3) : null,
    top_buyer_share: buySol ? +(Math.max(...per.values()) / buySol).toFixed(2) : null,
    clone_groups: [...amt.values()].filter((s) => s.size >= 3).length,
  };
}

async function readCall(c: Call, anchor: { slot: number; at: number }, cache: FileCache): Promise<Read> {
  const hits: Hit[] = [];
  const pre = await tradesBetween(c.mint, c.at - PRE, c.at, anchor, cache).catch(() => null);
  let feat: Record<string, number | null> = {};
  if (pre) {
    feat = preFeatures(pre.filter((t) => t.wallet !== c.caller));
    const post = pre.some((t) => t.buy) ? await tradesBetween(c.mint, c.at + 1, c.at + POST, anchor, cache).catch(() => null) : [];
    const by = new Map<string, { in: number; out: number; first: number }>();
    for (const t of pre) if (t.buy && t.wallet !== c.caller) { const w = by.get(t.wallet) ?? { in: 0, out: 0, first: t.at }; w.in += t.sol; w.first = Math.min(w.first, t.at); by.set(t.wallet, w); }
    for (const t of post ?? []) if (!t.buy && by.has(t.wallet)) by.get(t.wallet)!.out += t.sol;
    for (const [wallet, w] of by) hits.push({ wallet, src: "pump", profited: w.out > w.in * 1.05, sol_in: +w.in.toFixed(3), sol_out: +w.out.toFixed(3), first_at: w.first });
  }
  const tr = (await traders(c.mint, "profit", 7 * 86_400).catch(() => null)) as H[] | null;
  for (const r of tr ?? []) {
    const first = num(r.start_holding_at);
    if (r.address === c.caller || !first || first < c.at - PRE || first >= c.at) continue;
    hits.push({ wallet: r.address, src: "gmgn", profited: num(r.profit) > 0, profit_usd: Math.round(num(r.profit)), first_at: first, role: r.maker_token_tags ?? [], platform: r.tags ?? [], name: r.twitter_username || r.name || null, funder: r.native_transfer?.from_address || null, funder_name: r.native_transfer?.name || null });
  }
  feat.gmgn_profitable_prebuyers = tr ? hits.filter((h) => h.src === "gmgn" && h.profited).length : null;
  return { ...c, ok: !!pre || !!tr, feat, hits };
}

function analyse(reads: Read[]) {
  const ok = reads.filter((r) => r.ok), win = ok.filter((r) => r.label === "WIN"), ctl = ok.filter((r) => r.label !== "WIN");
  // conditions: the pre-window of WIN calls against the control
  const keys = [...new Set(ok.flatMap((r) => Object.keys(r.feat)))];
  const conditions = keys.map((k) => {
    const w = win.map((r) => r.feat[k]).filter((v): v is number => v != null), c = ctl.map((r) => r.feat[k]).filter((v): v is number => v != null);
    return { feature: k, win_median: median(w), ctrl_median: median(c), auc: auc(w, c) == null ? null : +auc(w, c)!.toFixed(2), n: [w.length, c.length] };
  }).sort((a, b) => Math.abs((b.auc ?? 0.5) - 0.5) - Math.abs((a.auc ?? 0.5) - 0.5));

  // wallets: profitable pre-buys on WIN calls vs any pre-buy on the control
  type W = { wallet: string; win: Set<string>; ctrl: Set<string>; callers: Set<string>; profit_usd: number; sol_net: number; roles: Set<string>; platforms: Set<string>; name: string | null; funders: Set<string>; leads_s: number[] };
  const W = new Map<string, W>();
  const get = (w: string) => W.get(w) ?? (W.set(w, { wallet: w, win: new Set(), ctrl: new Set(), callers: new Set(), profit_usd: 0, sol_net: 0, roles: new Set(), platforms: new Set(), name: null, funders: new Set(), leads_s: [] }), W.get(w)!);
  for (const r of ok) {
    const id = `${r.handle}:${r.mint}`;
    for (const h of r.hits) {
      const w = get(h.wallet);
      if (r.label === "WIN") {
        if (!h.profited) continue;
        if (!w.win.has(id)) w.leads_s.push(r.at - (h.first_at ?? r.at));
        w.win.add(id); w.callers.add(r.handle);
        w.profit_usd += h.profit_usd ?? 0; w.sol_net += (h.sol_out ?? 0) - (h.sol_in ?? 0);
      } else w.ctrl.add(id);
      h.role?.forEach((x) => w.roles.add(x)); h.platform?.forEach((x) => w.platforms.add(x));
      if (h.name) w.name = h.name;
      if (h.funder) w.funders.add(h.funder_name ? `${h.funder_name}` : h.funder);
    }
  }
  const nW = Math.max(win.length, 1), nC = Math.max(ctl.length, 1);
  const wallets = [...W.values()].filter((w) => w.win.size >= 2).map((w) => ({
    wallet: w.wallet, name: w.name, win_hits: w.win.size, ctrl_hits: w.ctrl.size, callers: [...w.callers], distinct_callers: w.callers.size,
    enrichment: +((w.win.size / nW) / ((w.ctrl.size + 0.5) / nC)).toFixed(1), profit_usd: Math.round(w.profit_usd), sol_net: +w.sol_net.toFixed(2),
    median_lead_min: median(w.leads_s) == null ? null : +(median(w.leads_s)! / 60).toFixed(1), roles: [...w.roles], platforms: [...w.platforms], funders: [...w.funders],
    // a hand before a third of everything, winners and losers alike, is a sniper or an aggregator, not an edge
    bot_like: (w.win.size + w.ctrl.size) / (nW + nC) > 0.3 || w.roles.has("dex_bot") || w.ctrl.size >= w.win.size,
    calls: [...w.win],
  })).sort((a, b) => b.distinct_callers - a.distinct_callers || b.win_hits - a.win_hits || b.enrichment - a.enrichment);

  // crews: candidates that were in together on 3+ of the same WIN calls (union-find), or share a plain funder
  const cand = wallets.filter((w) => !w.bot_like && w.win_hits >= 3);
  const parent = new Map(cand.map((w) => [w.wallet, w.wallet]));
  const find = (x: string): string => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x)!)), parent.get(x)!));
  for (let i = 0; i < cand.length; i++) for (let j = i + 1; j < cand.length; j++) {
    const a = cand[i], b = cand[j], shared = a.calls.filter((x) => b.calls.includes(x)).length;
    const sameFunder = a.funders.some((f) => f.length > 30 && b.funders.includes(f));
    if (shared >= 3 || sameFunder) parent.set(find(a.wallet), find(b.wallet));
  }
  const groups = new Map<string, typeof cand>();
  for (const w of cand) groups.set(find(w.wallet), [...(groups.get(find(w.wallet)) ?? []), w]);
  const crews = [...groups.values()].filter((g) => g.length >= 2).map((g) => ({
    wallets: g.map((w) => w.wallet), size: g.length, shared_calls: [...new Set(g.flatMap((w) => w.calls))].filter((x) => g.filter((w) => w.calls.includes(x)).length >= 2),
    callers: [...new Set(g.flatMap((w) => w.callers))], profit_usd: g.reduce((a, w) => a + w.profit_usd, 0),
  })).sort((a, b) => b.shared_calls.length - a.shared_calls.length);
  return { calls_read: ok.length, win: win.length, ctrl: ctl.length, conditions, wallets, crews };
}

export async function precall(n = 50) {
  const calls = callsOf(n);
  const cache = new FileCache();
  const r = await fetch("https://api.mainnet-beta.solana.com", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [{ commitment: "confirmed" }] }) });
  const anchor = { slot: ((await r.json()) as { result: number }).result, at: Math.floor(Date.now() / 1000) };
  const nCallers = new Set(calls.map((c) => c.caller)).size;
  console.log(`precall: ${calls.length} calls of ${nCallers} top callers (${calls.filter((c) => c.label === "WIN").length} WIN, the rest LOSS/RUG control) · window ${PRE / 60} min before, ${POST / 60} after`);
  mkdirSync(path.dirname(OUT()), { recursive: true });
  const reads: Read[] = [];
  const save = () => writeFileSync(OUT(), JSON.stringify({ generated_at: new Date().toISOString(), window: { pre_s: PRE, post_s: POST }, ...analyse(reads), reads }, null, 1));
  for (const [i, c] of calls.entries()) {
    const t0 = Date.now();
    const rd = await readCall(c, anchor, cache);
    reads.push(rd);
    console.log(`  ${String(i + 1).padStart(4)}/${calls.length} ${c.label.padEnd(4)} ${c.handle.slice(0, 16).padEnd(16)} ${c.symbol.slice(0, 10).padEnd(10)} pre trades ${rd.feat.trades ?? "-"} · profitable pre-buyers pump ${rd.hits.filter((h) => h.src === "pump" && h.profited).length} gmgn ${rd.hits.filter((h) => h.src === "gmgn" && h.profited).length} · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    if ((i + 1) % 20 === 0) save();
  }
  save();
  const A = analyse(reads);
  console.log(`\nPRE-CALL STUDY · ${A.calls_read} calls read (${A.win} WIN, ${A.ctrl} control) · saved ${OUT()}`);
  console.log(`\nconditions in the 15 min before the call (AUC: 0.5 = no difference, >0.5 higher before winners):`);
  for (const k of A.conditions) console.log(`  ${k.feature.padEnd(26)} WIN ${String(k.win_median).padEnd(8)} control ${String(k.ctrl_median).padEnd(8)} AUC ${k.auc}  (n ${k.n.join("/")})`);
  console.log(`\nwallets in profit before 2+ WIN calls (not bot-like first):`);
  for (const w of [...A.wallets.filter((w) => !w.bot_like), ...A.wallets.filter((w) => w.bot_like)].slice(0, 40))
    console.log(`  ${w.wallet} ${w.name ? `(${w.name}) ` : ""}· WIN ${w.win_hits} · control ${w.ctrl_hits} · callers ${w.distinct_callers} (${w.callers.slice(0, 4).join(", ")}) · enrich ${w.enrichment}x · lead ${w.median_lead_min} min · $${w.profit_usd} · ${w.sol_net} SOL${w.roles.length ? ` · ${w.roles.join("/")}` : ""}${w.bot_like ? " · BOT-LIKE" : ""}`);
  console.log(`\ncrews (3+ shared WIN calls or a shared funder): ${A.crews.length}`);
  for (const c of A.crews.slice(0, 15)) console.log(`  ${c.size} wallets · ${c.shared_calls.length} shared calls · callers ${c.callers.join(", ")} · $${c.profit_usd}\n    ${c.wallets.join("\n    ")}`);
}
