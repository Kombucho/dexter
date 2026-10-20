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
type Hit = { wallet: string; src: "pump" | "gmgn"; profited: boolean; sol_in?: number; sol_out?: number; profit_usd?: number; first_at?: number; role?: string[]; platform?: string[]; name?: string | null; funder?: string | null; funder_name?: string | null;
  /** after the call (19 Oct, Pedro: "we should make a post-call on the same wallets as well") */
  first_sell_s?: number | null; into_followers?: number | null; added_after?: boolean; exit_s?: number | null; sold_pct?: number | null; realized_usd?: number; unrealized_usd?: number; style?: Style };
/** dump: out within 15 min of the call, most of the bag (sold into the followers) · ride: still holding or out after 1h+ · swing: in between */
type Style = "dump" | "swing" | "ride";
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
    const by = new Map<string, { in: number; out: number; first: number; sell: number | null; added: boolean }>();
    for (const t of pre) if (t.buy && t.wallet !== c.caller) { const w = by.get(t.wallet) ?? { in: 0, out: 0, first: t.at, sell: null, added: false }; w.in += t.sol; w.first = Math.min(w.first, t.at); by.set(t.wallet, w); }
    // the followers: wallets buying after the call that weren't in before it (nor the caller)
    const followerSol = (post ?? []).filter((t) => t.buy && !by.has(t.wallet) && t.wallet !== c.caller).reduce((a, t) => a + t.sol, 0);
    for (const t of post ?? []) {
      const w = by.get(t.wallet); if (!w) continue;
      if (t.buy) w.added = true; else { w.out += t.sol; w.sell = w.sell === null ? t.at - c.at : Math.min(w.sell, t.at - c.at); }
    }
    for (const [wallet, w] of by) hits.push({ wallet, src: "pump", profited: w.out > w.in * 1.05, sol_in: +w.in.toFixed(3), sol_out: +w.out.toFixed(3), first_at: w.first,
      first_sell_s: w.sell, into_followers: followerSol ? +(w.out / followerSol).toFixed(3) : null, added_after: w.added,
      style: w.sell !== null && w.out >= w.in * 0.8 ? "dump" : w.sell !== null ? "swing" : "ride" });
    feat.post_follower_sol = +followerSol.toFixed(2);
    feat.prebuyers_sold_into_followers = followerSol ? +([...by.values()].reduce((a, w) => a + w.out, 0) / followerSol).toFixed(2) : null;
  }
  const tr = (await traders(c.mint, "profit", 7 * 86_400).catch(() => null)) as H[] | null;
  for (const r of tr ?? []) {
    const first = num(r.start_holding_at);
    if (r.address === c.caller || !first || first < c.at - PRE || first >= c.at) continue;
    hits.push({ wallet: r.address, src: "gmgn", profited: num(r.profit) > 0, profit_usd: Math.round(num(r.profit)), first_at: first, role: r.maker_token_tags ?? [], platform: r.tags ?? [], name: r.twitter_username || r.name || null, funder: r.native_transfer?.from_address || null, funder_name: r.native_transfer?.name || null,
      exit_s: num(r.end_holding_at) ? num(r.end_holding_at) - c.at : null, sold_pct: r.sell_amount_percentage != null ? +num(r.sell_amount_percentage).toFixed(2) : null,
      realized_usd: Math.round(num(r.realized_profit)), unrealized_usd: Math.round(num(r.unrealized_profit)),
      style: num(r.end_holding_at) && num(r.end_holding_at) - c.at <= 15 * 60 && num(r.sell_amount_percentage) >= 0.8 ? "dump" : !num(r.end_holding_at) || num(r.end_holding_at) - c.at > 3600 ? "ride" : "swing" });
  }
  feat.gmgn_profitable_prebuyers = tr ? hits.filter((h) => h.src === "gmgn" && h.profited).length : null;
  return { ...c, ok: !!pre || !!tr, feat, hits };
}

/**
 * The wallets come from Karma, not GMGN (Pedro, 20 Oct: "GMGN was a tool to see what the wallet distribution was in the
 * minutes before and after the call, Karma was where you pick the wallets, as in the colors"). GMGN's top 100 by profit
 * is every profitable sniper and bundle bot, so the first read (19 Oct) was a sniper census. The universe is Karma's
 * graded wallets, coloured by the board's bands (grade-ui karmaColor): green S/A 56+, lime B 46+, amber C 36+, orange D
 * 24+, red under 24, grey = in Karma but no grade yet. GMGN and the full pump tape stay as the distribution around the call.
 */
type KW = { handle: string | null; karma: number | null; grade: string | null; colour: string };
const colour = (k: number | null) => (k == null ? "grey" : k >= 56 ? "green" : k >= 46 ? "lime" : k >= 36 ? "amber" : k >= 24 ? "orange" : "red");
let KARMA: Map<string, KW> | null = null;
function karmaWallets() {
  if (KARMA) return KARMA;
  KARMA = new Map();
  for (const f of readdirSync(path.join(KARMA_DIR, "validation"))) {
    if (!f.endsWith(".json")) continue;
    try { const j = JSON.parse(readFileSync(path.join(KARMA_DIR, "validation", f), "utf8")) as H; const k = j.trust?.karma ?? null; KARMA.set(j.wallet, { handle: j.handle ?? null, karma: k, grade: j.trust?.grade ?? null, colour: colour(k) }); } catch { /* unreadable file: skip */ }
  }
  return KARMA;
}
/** A read with only the Karma wallets that bought in the 15 min before (one hit per wallet: pump's tape, GMGN's if pump missed it). */
function karmaOnly(r: Read): Read {
  const K = karmaWallets(), best = new Map<string, Hit>();
  for (const h of r.hits) if (h.wallet !== r.caller && K.has(h.wallet) && (!best.has(h.wallet) || h.src === "gmgn")) best.set(h.wallet, { ...h, name: h.name || K.get(h.wallet)!.handle });
  return { ...r, hits: [...best.values()] };
}

/** P(X >= k) for X ~ Binomial(n, p): how often luck alone puts a wallet in front of k of n calls. */
function binomTail(k: number, n: number, p: number) {
  let s = 0, c = 1;
  for (let i = 0; i <= n; i++) { if (i >= k) s += c * p ** i * (1 - p) ** (n - i); c = (c * (n - i)) / (i + 1); }
  return Math.min(1, s);
}

/** What a wallet did AFTER the calls it was in before: GMGN's read wins over pump's when both saw it (it sees every venue). */
function postOf(hs: Hit[]) {
  const best = new Map<string, Hit>(); // one read per call
  for (const h of hs) { const k = (h as Hit & { _call?: string })._call ?? ""; if (!best.has(k) || h.src === "gmgn") best.set(k, h); }
  const L = [...best.values()], n = (st: Style) => L.filter((h) => h.style === st).length;
  const exits = L.map((h) => h.exit_s ?? h.first_sell_s).filter((v): v is number => v != null);
  const into = L.map((h) => h.into_followers).filter((v): v is number => v != null);
  const style = n("dump") > L.length / 2 ? "DUMPER" : n("ride") > L.length / 2 ? "RIDER" : "MIXED";
  return { style, dump: n("dump"), swing: n("swing"), ride: n("ride"), median_exit_min: median(exits) == null ? null : +(median(exits)! / 60).toFixed(1), median_into_followers: median(into), added_after: L.filter((h) => h.added_after).length };
}

/**
 * Wallets TIED to one caller (Pedro, 19 Oct: "it's not just wallet repeating, it's wallet repeating tied to a caller").
 * For caller C and Karma wallet w: bought in the 15 min before k of C's n WIN calls (in profit or not: pump's "profited"
 * means sold within 15 min of the call, which only picks dumpers; what it did after is the post read). The luck rate is w's pre-buy rate on every OTHER
 * caller's calls (floored at one call in that pool): a sniper that is in front of everyone gets a high rate and no tie;
 * a hand that is in front of C and nobody else gets a tiny one, and k of n by luck becomes very unlikely.
 *   funded_by_caller: GMGN's first funder of w is C's wallet (the hard link)
 */
function tiedToCaller(ok: Read[]) {
  const pre = new Map<string, Set<string>>(); // wallet -> every call it pre-bought (any label, profit or not)
  for (const r of ok) for (const h of r.hits) pre.set(h.wallet, (pre.get(h.wallet) ?? new Set()).add(`${r.caller}:${r.mint}`));
  const out: H[] = [];
  for (const caller of new Set(ok.map((r) => r.caller))) {
    const mine = ok.filter((r) => r.caller === caller), wins = mine.filter((r) => r.label === "WIN"), others = ok.filter((r) => r.caller !== caller);
    if (wins.length < 2) continue;
    const per = new Map<string, { k: number; calls: string[]; profit: number; leads: number[]; funded: boolean; name: string | null; roles: Set<string>; hs: Hit[] }>();
    for (const r of wins) for (const h of r.hits) {
      const e = per.get(h.wallet) ?? { k: 0, calls: [], profit: 0, leads: [], funded: false, name: null, roles: new Set<string>(), hs: [] as Hit[] };
      e.hs.push({ ...h, _call: r.mint } as Hit);
      if (!e.calls.includes(r.symbol + ":" + r.mint)) { e.k++; e.calls.push(r.symbol + ":" + r.mint); e.leads.push(r.at - (h.first_at ?? r.at)); }
      e.profit += h.profit_usd ?? 0; e.funded ||= h.funder === caller; e.name ||= h.name ?? null; h.role?.forEach((x) => e.roles.add(x));
      per.set(h.wallet, e);
    }
    for (const [wallet, e] of per) {
      if (e.k < 2) continue;
      const elsewhere = [...(pre.get(wallet) ?? [])].filter((id) => !id.startsWith(caller + ":")).length;
      const ctrlHere = mine.filter((r) => r.label !== "WIN" && r.hits.some((h) => h.wallet === wallet)).length;
      const pLuck = Math.max(elsewhere, 1) / Math.max(others.length, 1);
      const pv = binomTail(e.k, wins.length, pLuck);
      const kw = karmaWallets().get(wallet);
      out.push({ caller, handle: mine[0].handle, wallet, name: e.name, karma: kw?.karma ?? null, colour: kw?.colour ?? "grey", wins_read: wins.length, hits: e.k, hit_rate: +(e.k / wins.length).toFixed(2), ctrl_hits: ctrlHere, ctrl_read: mine.length - wins.length, elsewhere, others_read: others.length, p_luck: +pv.toPrecision(2), funded_by_caller: e.funded, median_lead_min: median(e.leads) == null ? null : +(median(e.leads)! / 60).toFixed(1), profit_usd: Math.round(e.profit), roles: [...e.roles], post: postOf(e.hs), calls: e.calls });
    }
  }
  // with hundreds of (caller, wallet) pairs, keep only what survives the number of pairs tested (Bonferroni-style)
  const bar = 0.01 / Math.max(out.length, 1);
  for (const t of out) t.tied = t.funded_by_caller || (t.p_luck <= bar && t.elsewhere <= t.hits);
  return out.sort((a, b) => Number(b.tied) - Number(a.tied) || a.p_luck - b.p_luck || b.hits - a.hits);
}

function analyse(reads: Read[]) {
  const all = reads.filter((r) => r.ok);
  // the Karma wallets in the pre-window, by colour, are conditions too
  for (const r of all) {
    const kh = karmaOnly(r).hits, by = (c: string) => kh.filter((h) => karmaWallets().get(h.wallet)!.colour === c).length;
    Object.assign(r.feat, { karma_prebuyers: kh.length, karma_green_lime: by("green") + by("lime"), karma_orange_red: by("orange") + by("red") });
  }
  const ok = all.map(karmaOnly), win = ok.filter((r) => r.label === "WIN"), ctl = ok.filter((r) => r.label !== "WIN");
  const tied = tiedToCaller(ok);
  // conditions: the pre-window of WIN calls against the control
  const keys = [...new Set(ok.flatMap((r) => Object.keys(r.feat)))];
  const conditions = keys.map((k) => {
    const w = win.map((r) => r.feat[k]).filter((v): v is number => v != null), c = ctl.map((r) => r.feat[k]).filter((v): v is number => v != null);
    return { feature: k, win_median: median(w), ctrl_median: median(c), auc: auc(w, c) == null ? null : +auc(w, c)!.toFixed(2), n: [w.length, c.length] };
  }).sort((a, b) => Math.abs((b.auc ?? 0.5) - 0.5) - Math.abs((a.auc ?? 0.5) - 0.5));

  // wallets: profitable pre-buys on WIN calls vs any pre-buy on the control
  type W = { wallet: string; win: Set<string>; ctrl: Set<string>; callers: Set<string>; profit_usd: number; sol_net: number; roles: Set<string>; platforms: Set<string>; name: string | null; funders: Set<string>; leads_s: number[]; hs: Hit[] };
  const W = new Map<string, W>();
  const get = (w: string) => W.get(w) ?? (W.set(w, { wallet: w, win: new Set(), ctrl: new Set(), callers: new Set(), profit_usd: 0, sol_net: 0, roles: new Set(), platforms: new Set(), name: null, funders: new Set(), leads_s: [], hs: [] }), W.get(w)!);
  for (const r of ok) {
    const id = `${r.handle}:${r.mint}`;
    for (const h of r.hits) {
      const w = get(h.wallet);
      if (r.label === "WIN") {
        if (!w.win.has(id)) w.leads_s.push(r.at - (h.first_at ?? r.at));
        w.win.add(id); w.callers.add(r.handle);
        w.hs.push({ ...h, _call: r.mint } as Hit);
        w.profit_usd += h.profit_usd ?? 0; w.sol_net += (h.sol_out ?? 0) - (h.sol_in ?? 0);
      } else w.ctrl.add(id);
      h.role?.forEach((x) => w.roles.add(x)); h.platform?.forEach((x) => w.platforms.add(x));
      if (h.name) w.name = h.name;
      if (h.funder) w.funders.add(h.funder_name ? `${h.funder_name}` : h.funder);
    }
  }
  const nW = Math.max(win.length, 1), nC = Math.max(ctl.length, 1);
  const wallets = [...W.values()].filter((w) => w.win.size >= 2).map((w) => ({
    wallet: w.wallet, name: w.name, karma: karmaWallets().get(w.wallet)?.karma ?? null, colour: karmaWallets().get(w.wallet)?.colour ?? "grey", win_hits: w.win.size, ctrl_hits: w.ctrl.size, callers: [...w.callers], distinct_callers: w.callers.size,
    enrichment: +((w.win.size / nW) / ((w.ctrl.size + 0.5) / nC)).toFixed(1), profit_usd: Math.round(w.profit_usd), sol_net: +w.sol_net.toFixed(2),
    median_lead_min: median(w.leads_s) == null ? null : +(median(w.leads_s)! / 60).toFixed(1), roles: [...w.roles], platforms: [...w.platforms], funders: [...w.funders],
    // a hand before a third of everything, winners and losers alike, is a sniper or an aggregator, not an edge
    bot_like: (w.win.size + w.ctrl.size) / (nW + nC) > 0.3 || w.roles.has("dex_bot") || w.ctrl.size >= w.win.size,
    post: postOf(w.hs),
    calls: [...w.win],
  })).sort((a, b) => b.distinct_callers - a.distinct_callers || b.win_hits - a.win_hits || b.enrichment - a.enrichment);

  // crews: Karma wallets in together on 2+ of the same WIN calls (union-find), or share a plain funder
  const cand = wallets.filter((w) => !w.bot_like && w.win_hits >= 2);
  const parent = new Map(cand.map((w) => [w.wallet, w.wallet]));
  const find = (x: string): string => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x)!)), parent.get(x)!));
  for (let i = 0; i < cand.length; i++) for (let j = i + 1; j < cand.length; j++) {
    const a = cand[i], b = cand[j], shared = a.calls.filter((x) => b.calls.includes(x)).length;
    const sameFunder = a.funders.some((f) => f.length > 30 && b.funders.includes(f));
    if (shared >= 2 || sameFunder) parent.set(find(a.wallet), find(b.wallet));
  }
  const groups = new Map<string, typeof cand>();
  for (const w of cand) groups.set(find(w.wallet), [...(groups.get(find(w.wallet)) ?? []), w]);
  const crews = [...groups.values()].filter((g) => g.length >= 2).map((g) => ({
    wallets: g.map((w) => w.wallet), size: g.length, shared_calls: [...new Set(g.flatMap((w) => w.calls))].filter((x) => g.filter((w) => w.calls.includes(x)).length >= 2),
    callers: [...new Set(g.flatMap((w) => w.callers))], profit_usd: g.reduce((a, w) => a + w.profit_usd, 0),
  })).sort((a, b) => b.shared_calls.length - a.shared_calls.length);
  return { calls_read: ok.length, win: win.length, ctrl: ctl.length, conditions, tied, wallets, crews };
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
  print(analyse(reads), OUT());
}

/** Re-read a saved study (also mid-run) and print it with the current analysis. */
export function precallReport(file?: string) {
  const dir = path.join(process.cwd(), "data", "quant");
  const f = file ? path.resolve(file) : path.join(dir, readdirSync(dir).filter((x) => /^precall-\d{4}-\d\d-\d\d\.json$/.test(x)).sort().pop()!);
  const A = analyse((JSON.parse(readFileSync(f, "utf8")) as { reads: Read[] }).reads);
  print(A, f);
}

function print(A: ReturnType<typeof analyse>, f: string) {
  console.log(`\nPRE-CALL STUDY · ${A.calls_read} calls read (${A.win} WIN, ${A.ctrl} control) · wallets = Karma's ${karmaWallets().size} graded wallets (colour = karma band) · ${f}`);
  console.log(`\nconditions around the call: 15 min before, and post_* = 15 min after (AUC: 0.5 = no difference, >0.5 higher on winners):`);
  for (const k of A.conditions) console.log(`  ${k.feature.padEnd(26)} WIN ${String(k.win_median).padEnd(8)} control ${String(k.ctrl_median).padEnd(8)} AUC ${k.auc}  (n ${k.n.join("/")})`);
  const T = A.tied as H[];
  console.log(`\nKarma wallets TIED to a caller: bought before 2+ of that caller's WIN calls, rare elsewhere (${T.filter((t) => t.tied).length} pass the bar of ${T.length} pairs):`);
  for (const t of T.slice(0, 30)) console.log(`  ${t.tied ? "TIED " : "     "}${t.handle.padEnd(16)} ← ${String(t.name ?? "?").padEnd(16)} ${t.colour.padEnd(6)} karma ${t.karma ?? "-"} ${t.wallet} · ${t.hits}/${t.wins_read} WIN calls · control ${t.ctrl_hits}/${t.ctrl_read} · elsewhere ${t.elsewhere}/${t.others_read} · luck p ${t.p_luck}${t.funded_by_caller ? " · FUNDED BY CALLER" : ""} · after: ${t.post.style} (dump ${t.post.dump} / swing ${t.post.swing} / ride ${t.post.ride}, exit ${t.post.median_exit_min} min after the call) · lead ${t.median_lead_min} min · $${t.profit_usd}${t.roles.length ? ` · ${t.roles.join("/")}` : ""}\n         ${t.calls.join(", ")}`);
  console.log(`\nKarma wallets before WIN calls of 2+ callers (not bot-like first):`);
  for (const w of [...A.wallets.filter((w) => !w.bot_like), ...A.wallets.filter((w) => w.bot_like)].slice(0, 25))
    console.log(`  ${String(w.name ?? "?").padEnd(16)} ${w.colour.padEnd(6)} karma ${w.karma ?? "-"} ${w.wallet} · WIN ${w.win_hits} · control ${w.ctrl_hits} · callers ${w.distinct_callers} (${w.callers.slice(0, 4).join(", ")}) · enrich ${w.enrichment}x · lead ${w.median_lead_min} min · after: ${w.post.style}, exit ${w.post.median_exit_min} min · $${w.profit_usd} · ${w.sol_net} SOL${w.roles.length ? ` · ${w.roles.join("/")}` : ""}${w.bot_like ? " · BOT-LIKE" : ""}`);
  console.log(`\ncrews (Karma wallets in together on 2+ WIN calls, or a shared funder): ${A.crews.length}`);
  for (const c of A.crews.slice(0, 15)) console.log(`  ${c.size} wallets · ${c.shared_calls.length} shared calls · callers ${c.callers.join(", ")} · $${c.profit_usd}\n    ${c.wallets.join("\n    ")}`);
}
