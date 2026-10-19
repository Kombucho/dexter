import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { avoided, belowFloor } from "./floor";
import { chartHealth, type Bar } from "./ichimoku";
import { NEED } from "./decide";
import { dexPair, logCall, STAIRCASE_FAMILY } from "./read";
import { get as gecko } from "../feeds/gecko";

/**
 * The day's winners and their watch (Pedro, 18 Oct: "run it on a daily schedule, pick the winners of the day and monitor
 * them throughout the day"; alerts as Mac notifications).
 *   winners   after a sweep: the cards of the latest rank files with a live plan and an edge of 0.25R+ (or +25%-first at 48%+)
 *             (P(TP1 first) x R - (1 - P)), not a staircase, Karma not coordinated / danger, not on the avoid list, at the
 *             floor and up; the top WINNERS_N go to data/quant/winners.json with their levels in mcap and are logged as
 *             "watch" calls by "winners" (scored like every call). Until a combination survives the combined backtest
 *             (quant -- combo) these are experimental.
 *   monitor   every 30 min: each open winner's live mcap against entry / stop / TP1 / TP2, and the staircase check on its
 *             1h candles. A notification only on a change of state: filled, stopped, TP1, TP2, staircase, plan expired.
 * Levels are on the live supply (GMGN / DexScreener basis), as on the cards.
 */
const DIR = () => path.join(process.cwd(), "data", "quant");
const FILE = () => path.join(DIR(), "winners.json");
const WINNERS_N = 5;
const EXPIRE_H = 72; // a plan not filled in 72h is dropped
// 19 Oct: "edge > 0" alerted SI at 0.01R and ELON at 0.06R on an all-bear day, coin flips that fees eat. A winner needs
// 0.25R+ or a card that clears the ledger's after-costs bar (+25% before -20% in 24h at NEED, 48%).
const MIN_EDGE = 0.25;
type H = Record<string, any>;
type W = { mint: string; symbol: string; chain: string; at: number; from: string; style: string; entry: number; sl: number; tp1: number; tp2: number; p_tp1: number; rr1: number; edge: number; state: "waiting" | "in" | "tp1" | "stopped" | "tp2" | "expired" | "staircase"; filled_at?: number; last_mcap?: number; notes: string[] };

const m = (v: number) => (v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : `$${Math.round(v / 1e3)}k`);
export function notify(title: string, body: string) {
  // Mac notification center; best effort (no GUI session = no banner, the log still has it)
  try { execFileSync("osascript", ["-e", `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)} sound name "Glass"`]); } catch {}
  console.log(`[notify] ${title}: ${body}`);
}
const load = (): W[] => { try { return JSON.parse(readFileSync(FILE(), "utf8")); } catch { return []; } };
const save = (L: W[]) => writeFileSync(FILE(), JSON.stringify(L, null, 1));

export async function winners() {
  const files = readdirSync(DIR()).filter((f) => /^rank-(more-)?\d{4}-\d\d-\d\dT\d{4}\.json$/.test(f)).sort();
  const latest = files.filter((f) => f.includes(files.at(-1)!.replace(/^rank-(more-)?/, "")));
  // only a fresh sweep's cards (18 Oct: CLAUDIA's 3h-old card said +0.27R, its fresh read said negative)
  const stampT = (f: string) => Date.parse(`${f.replace(/^rank-(more-)?/, "").slice(0, 13)}:${f.replace(/^rank-(more-)?/, "").slice(13, 15)}:00Z`);
  if (!latest.length || Date.now() - stampT(latest[0]) > 8 * 3600_000) return console.log(`winners: the latest sweep (${latest[0] ?? "none"}) is over 8h old: run a sweep first`);
  const seen = new Set(load().filter((w) => ["waiting", "in"].includes(w.state)).map((w) => w.mint));
  const cand: W[] = [];
  for (const f of latest) {
    const R = JSON.parse(readFileSync(path.join(DIR(), f), "utf8")) as H;
    for (const r of R.rows ?? []) {
      const F = r.facts ?? {}, T = r.thesis ?? {}, p = T.plan;
      if (!p || p.stand_aside || typeof p.p_tp1_first !== "number" || !(p.entry_mcap > 0)) continue;
      const edge = p.p_tp1_first * p.rr1 - (1 - p.p_tp1_first);
      const mcap = Number(F.price_now?.mcap_usd || F.mcap_usd) || 0;
      const v = F.karma_scan?.verdict;
      if (!(edge >= MIN_EDGE || (T.scenarios?.up_first ?? 0) >= NEED) || edge <= 0 || belowFloor(mcap) || avoided(F.mint) || v === "coordinated" || v === "danger" || T.pillars?.chart?.health?.manufactured || STAIRCASE_FAMILY.has(String(F.symbol ?? "").toUpperCase()) || seen.has(F.mint)) continue;
      // the staircase check live, on the pool's last 120 1h bars: a saved card may predate the guard (ATFS, WOTF 18 Oct)
      // the plan against the live mcap: a card can be hours old by the time winners runs (18 Oct VEIL: card $3.8M,
      // alert at $3.1M, already under its $3.18M stop)
      const live = (await dexPair(F.mint, F.chain ?? "solana").catch(() => null)) as H | null;
      const mcLive = Number(live?.marketCap ?? 0);
      if (mcLive > 0 && mcLive <= p.sl_mcap) { console.log(`  ${F.symbol}: already at ${m(mcLive)}, under its stop ${m(p.sl_mcap)}, skipped`); continue; }
      if (mcLive > 0 && mcLive >= p.tp1_mcap) { console.log(`  ${F.symbol}: already at ${m(mcLive)}, past TP1 ${m(p.tp1_mcap)}, skipped`); continue; }
      if (mcLive > 0 && belowFloor(mcLive)) { console.log(`  ${F.symbol}: ${m(mcLive)} now, under the floor, skipped`); continue; }
      const pair = F.pair ?? live?.pairAddress;
      if (pair && (F.chain ?? "solana") === "solana") {
        const j = await gecko<H>(`/pools/${pair}/ohlcv/hour?aggregate=1&limit=120&token=${F.mint}`);
        const bars = ((j?.data?.attributes?.ohlcv_list ?? []) as number[][]).map(([t, o, h, l, c, vv]) => ({ t, o, h, l, c, v: vv }) as Bar).sort((a, b) => a.t - b.t);
        if (chartHealth(bars, mcap)?.manufactured) { console.log(`  ${F.symbol}: staircase chart now, skipped`); continue; }
      }
      cand.push({ mint: F.mint, symbol: F.symbol, chain: F.chain ?? "solana", at: Math.floor(Date.now() / 1000), from: f, style: p.style, entry: p.entry_mcap, sl: p.sl_mcap, tp1: p.tp1_mcap, tp2: p.tp2_mcap, p_tp1: p.p_tp1_first, rr1: p.rr1, edge: +edge.toFixed(2), state: "waiting", notes: [] });
    }
  }
  const pick = cand.sort((a, b) => b.edge - a.edge).slice(0, WINNERS_N);
  const L = [...load(), ...pick];
  save(L);
  for (const w of pick) await logCall(w.mint, "watch", "weak", "winners", `winner ${w.style}: entry ${m(w.entry)} stop ${m(w.sl)} TP1 ${m(w.tp1)} edge ${w.edge}R (p ${w.p_tp1}, ${w.rr1}R)`).catch((e) => console.log(`  ledger ${w.symbol}: ${(e as Error).message}`));
  console.log(`winners: ${pick.length} new from ${latest.join(", ")}${pick.length ? "" : ` (no card with a live plan and an edge of ${MIN_EDGE}R+ or +25%-first at ${Math.round(NEED * 100)}%+ passed the filters)`}`);
  for (const w of pick) console.log(`  ${w.symbol.padEnd(10)} ${w.mint} · ${w.style} · entry ${m(w.entry)} · stop ${m(w.sl)} · TP1 ${m(w.tp1)} · TP2 ${m(w.tp2)} · edge ${w.edge}R`);
  notify("Dexter winners", pick.length ? pick.map((w) => `${w.symbol} in ${m(w.entry)} SL ${m(w.sl)} TP1 ${m(w.tp1)}`).join(" · ") : `No winner this sweep: nothing with a live plan and an edge of ${MIN_EDGE}R+.`);
}

export async function monitor() {
  const L = load();
  await walletWatch();
  const open = L.filter((w) => ["waiting", "in"].includes(w.state));
  if (!open.length) return console.log("monitor: no open winners");
  const now = Math.floor(Date.now() / 1000);
  for (const w of open) {
    const p = (await dexPair(w.mint, w.chain).catch(() => null)) as H | null;
    const mc = Number(p?.marketCap ?? 0);
    if (!(mc > 0)) { w.notes.push(`${new Date().toISOString()} no price`); continue; }
    w.last_mcap = mc;
    const before = w.state;
    // the staircase check on the pool's last 120 1h bars
    if (p?.pairAddress && w.chain === "solana") {
      const j = await gecko<H>(`/pools/${p.pairAddress}/ohlcv/hour?aggregate=1&limit=120&token=${w.mint}`);
      const bars = ((j?.data?.attributes?.ohlcv_list ?? []) as number[][]).map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }) as Bar).sort((a, b) => a.t - b.t);
      if (chartHealth(bars, mc)?.manufactured) w.state = "staircase";
    }
    if (w.state === "waiting") {
      const breakout = /breakout|reclaim/.test(w.style);
      if (breakout ? mc >= w.entry : mc <= w.entry) { w.state = "in"; w.filled_at = now; }
      else if (now - w.at > EXPIRE_H * 3600) w.state = "expired";
      // 19 Oct: Dacity's pullback plan (entry $3.0M, TP1 $4.0M) sat "waiting" with the coin at $6.6M, and that blocked
      // the new 0.76R Dacity card; a pullback that ran past TP1 without filling is gone
      else if (!breakout && mc >= w.tp1) { w.state = "expired"; w.notes.push(`ran past TP1 ${m(w.tp1)} unfilled (now ${m(mc)})`); }
    }
    if (w.state === "in") {
      if (mc <= w.sl) w.state = "stopped";
      else if (mc >= w.tp2) w.state = "tp2";
      else if (mc >= w.tp1) w.state = "tp1";
    }
    if (w.state !== before) {
      w.notes.push(`${new Date().toISOString()} ${before} → ${w.state} at ${m(mc)}`);
      const msg: Record<string, string> = {
        in: `entry ${m(w.entry)} reached (now ${m(mc)}): stop ${m(w.sl)}, TP1 ${m(w.tp1)}`,
        stopped: `STOP ${m(w.sl)} hit (now ${m(mc)})`,
        tp1: `TP1 ${m(w.tp1)} hit (now ${m(mc)}): TP2 ${m(w.tp2)}`,
        tp2: `TP2 ${m(w.tp2)} hit (now ${m(mc)})`,
        expired: `entry ${m(w.entry)} not reached in ${EXPIRE_H}h: plan dropped`,
        staircase: `chart turned into a staircase (now ${m(mc)}): stand aside`,
      };
      notify(`Dexter · ${w.symbol}`, msg[w.state] ?? w.state);
    }
    console.log(`  ${w.symbol.padEnd(10)} ${w.state.padEnd(9)} now ${m(mc)} · entry ${m(w.entry)} · stop ${m(w.sl)} · TP1 ${m(w.tp1)}`);
  }
  // a winner that hit TP1 keeps being watched for TP2 / the stop
  for (const w of L) if (w.state === "tp1") {
    const mc = Number(((await dexPair(w.mint, w.chain).catch(() => null)) as H | null)?.marketCap ?? 0);
    if (mc >= w.tp2) { w.state = "tp2"; notify(`Dexter · ${w.symbol}`, `TP2 ${m(w.tp2)} hit (now ${m(mc)})`); }
    else if (mc > 0 && mc <= w.sl) { w.state = "stopped"; notify(`Dexter · ${w.symbol}`, `back to the stop ${m(w.sl)} after TP1 (now ${m(mc)})`); }
  }
  save(L);
}


/**
 * Wallet watch (Pedro, 18 Oct, on WTH's team Safe holding 16.4%: "do 1 and 2"): a token balance per (chain, token, wallet),
 * read every monitor run; a drop of WATCH_DROP or more of the last balance notifies (treasury selling or distributing).
 * EVM via the chain's RPC (balanceOf), Solana via getTokenAccountsByOwner. data/quant/wallet-watch.json:
 *   [{ "label": "WTH team Safe", "chain": "robinhood", "token": "0x…", "wallet": "0x…", "decimals": 18 }]
 */
const WATCH = () => path.join(DIR(), "wallet-watch.json");
const WATCH_DROP = 0.01;
const RPC: Record<string, string> = { robinhood: "https://rpc.mainnet.chain.robinhood.com", base: "https://base-rpc.publicnode.com", bsc: "https://bsc-rpc.publicnode.com" };
async function evmBalance(chain: string, token: string, wallet: string, decimals: number) {
  const data = "0x70a08231" + wallet.slice(2).toLowerCase().padStart(64, "0");
  const r = await fetch(RPC[chain], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: token, data }, "latest"] }), signal: AbortSignal.timeout(15_000) }).then((x) => x.json()).catch(() => null) as H | null;
  return r?.result ? Number(BigInt(r.result)) / 10 ** decimals : null;
}
async function solBalance(token: string, wallet: string) {
  const url = process.env.HELIUS_API_KEY ? `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}` : "https://api.mainnet-beta.solana.com";
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [wallet, { mint: token }, { encoding: "jsonParsed" }] }), signal: AbortSignal.timeout(15_000) }).then((x) => x.json()).catch(() => null) as H | null;
  const accs = r?.result?.value ?? null;
  return accs ? accs.reduce((a: number, x: H) => a + Number(x.account?.data?.parsed?.info?.tokenAmount?.uiAmount ?? 0), 0) : null;
}
export async function walletWatch() {
  let W: H[] = [];
  try { W = JSON.parse(readFileSync(WATCH(), "utf8")); } catch { return; }
  for (const w of W) {
    const bal = w.chain === "solana" ? await solBalance(w.token, w.wallet) : RPC[w.chain] ? await evmBalance(w.chain, w.token, w.wallet, w.decimals ?? 18) : null;
    if (bal == null) { console.log(`  watch ${w.label}: no balance read`); continue; }
    const last = typeof w.last === "number" ? w.last : null;
    if (last != null && bal < last * (1 - WATCH_DROP)) notify(`Dexter · ${w.label}`, `balance down ${(((last - bal) / last) * 100).toFixed(1)}%: ${Math.round(last).toLocaleString("en-US")} → ${Math.round(bal).toLocaleString("en-US")} tokens moved out`);
    if (last != null && bal > last * (1 + WATCH_DROP)) console.log(`  watch ${w.label}: balance up ${(((bal - last) / last) * 100).toFixed(1)}%`);
    console.log(`  watch ${w.label}: ${Math.round(bal).toLocaleString("en-US")} tokens${last != null ? ` (was ${Math.round(last).toLocaleString("en-US")})` : " (first read)"}`);
    w.last = bal; w.checked_at = new Date().toISOString();
  }
  writeFileSync(WATCH(), JSON.stringify(W, null, 1));
}
