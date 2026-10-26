import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fetchWalletTrades } from "../../karma/callouts";
import { FactCache } from "../../karma/fact-cache";
import { calloutsOf, topCallers } from "./read";

/**
 * A level under the call (Pedro, 22 Oct: "see the trades of top-tier callers in the last 72 hours? Exclude those who
 * don't trade like humans (like hundreds of time per day)"). Every S/A caller in Karma's top list: their pump.fun wallet
 * (plus a side wallet seed/side_wallets.json proves), GMGN wallet_activity over `hours`, 7d wallet_stats beside it.
 * A wallet trading more than BOT_PER_DAY times a day is a bot or a terminal farm and is dropped from the coin table.
 * Per coin: who of the human top callers bought it, SOL in/out, still holding, and the buy against their own callout.
 *
 *   npm run quant -- callertrades [callers=40] [hours=72]
 */
type H = Record<string, any>;
const BOT_PER_DAY = 100;
const num = (v: unknown) => (v == null || v === "" ? 0 : Number(v) || 0);

function sideWallets(caller: string): string[] {
  try {
    const j = JSON.parse(readFileSync(path.join(process.cwd(), "seed", "side_wallets.json"), "utf8"));
    return (j.callers ?? []).filter((c: H) => c.caller === caller).flatMap((c: H) => c.candidates ?? []).filter((k: H) => k.proof && !k.copy_bot).map((k: H) => k.wallet);
  } catch { return []; }
}

/**
 * The wallet's swaps since `since`, read from the chain with Karma's on-chain trade log (fetchWalletTrades: SOL and
 * stablecoin legs, the durable wtrades:<wallet> log Karma keeps too). Was GMGN's wallet_activity; Pedro, 26 Oct:
 * "leave GMGN for Karma only", Dexter reads the RPCs and is the slower reader. MAX_TRADES is where we stop and
 * measure the pace over the span covered.
 */
const MAX_TRADES = 400;
const cache = new FactCache();
type Row = { at: number; side: "buy" | "sell"; mint: string; symbol: string; usd: number; sol: number; sig: string };
async function activity(wallet: string, since: number) {
  const got = await fetchWalletTrades(wallet, since, MAX_TRADES / 200, cache).catch(() => null);
  if (!got) return { rows: [] as Row[], capped: false, failed: true, sample: null as H | null };
  const rows: Row[] = got.map((t) => ({ at: Math.floor(Date.parse(t.timestamp) / 1000), side: t.isBuy ? ("buy" as const) : ("sell" as const), mint: t.mint, symbol: t.mint.slice(0, 6), usd: num(t.amountUsd), sol: 0, sig: t.tx ?? "" }))
    .filter((r) => r.at >= since);
  // the walk stopped before reaching `since` (trade cap or deadline): the pace is over what it covered
  return { rows, capped: got.reach > since, failed: false, sample: (got[0] as H | undefined) ?? null };
}

type Caller = ReturnType<typeof topCallers>[number];

/**
 * Each caller's swaps over `hours` from the chain (their pump.fun wallet plus proven side wallets), with
 * the pace that decides human or bot. A failed read is never "human": no answer is not a clean wallet.
 */
export async function humanSwaps(top: Caller[], hours: number, log = true) {
  const since = Math.floor(Date.now() / 1000) - hours * 3600;
  const out: { caller: Caller; wallets: string[]; swaps: (Row & { wallet: string })[]; per_day: number; covered_h: number; capped: boolean; failed: boolean; human: boolean; sample: H | null }[] = [];
  for (const c of top) {
    const wallets = [c.wallet, ...sideWallets(c.wallet)];
    const trades: (Row & { wallet: string })[] = [];
    let capped = false, failed = false, sample: H | null = null;
    for (const w of wallets) {
      const a = await activity(w, since);
      sample ??= a.sample;
      capped ||= a.capped; failed ||= a.failed && w === c.wallet;
      trades.push(...a.rows.map((r) => ({ ...r, wallet: w })));
    }
    const swaps = trades.filter((t) => t.side === "buy" || t.side === "sell");
    // a capped read did not reach back `hours`: its pace is over the span it did cover
    const span = capped && swaps.length ? Math.max(3600, Date.now() / 1000 - Math.min(...swaps.map((t) => t.at))) : hours * 3600;
    const perDay = swaps.length / (span / 86400);
    const human = !failed && perDay <= BOT_PER_DAY;
    out.push({ caller: c, wallets, swaps, per_day: +perDay.toFixed(1), covered_h: +(span / 3600).toFixed(1), capped, failed, human, sample });
    if (log) console.log(`${c.handle.padEnd(18)} ${c.grade} ${c.karma} (low ${c.karma_low}) ${failed ? "no answer" : `${human ? "" : "BOT "}${swaps.length}${capped ? "+" : ""} swaps (${perDay.toFixed(1)}/day${capped ? `, last ${(span / 3600).toFixed(0)}h only` : ""})`}`);
  }
  return out;
}

export async function callerTrades(nCallers = 40, hours = 72) {
  const since = Math.floor(Date.now() / 1000) - hours * 3600;
  const top = topCallers(nCallers).filter((c) => c.grade === "S" || c.grade === "A");
  console.log(`${top.length} S/A callers in Karma's top ${nCallers}, trades in the last ${hours}h (bot line: ${BOT_PER_DAY}/day)\n`);
  const callers: H[] = [];
  let sample: H | null = null;
  for (const r of await humanSwaps(top, hours)) {
    const c = r.caller;
    sample ??= r.sample;
    const calls = r.human && r.swaps.length ? (await calloutsOf(c.wallet)).filter((x) => x.createdAt / 1000 >= since) : [];
    callers.push({ handle: c.handle, grade: c.grade, karma: c.karma, karma_low: c.karma_low, wallets: r.wallets, failed: r.failed, capped: r.capped, swaps: r.swaps.length, per_day: r.per_day, covered_h: r.covered_h, human: r.human,
      stats_7d: null, // was GMGN 7d wallet_stats; GMGN is Karma's only (26 Oct)
      trades: r.human ? r.swaps : [], calls: calls.map((x) => ({ mint: x.coinMint, at: Math.floor(x.createdAt / 1000), mcap: Math.round(x.marketCap ?? 0) })) });
  }

  // one row per coin the human callers swapped
  const coins = new Map<string, H>();
  for (const c of callers.filter((x) => x.human)) {
    for (const t of c.trades) {
      if (!t.mint) continue;
      const k = coins.get(t.mint) ?? { ca: t.mint, coin: t.symbol, by: new Map<string, H>() };
      const b = k.by.get(c.handle) ?? { caller: c.handle, grade: c.grade, buys: 0, sells: 0, usd_in: 0, usd_out: 0, sol_in: 0, sol_out: 0, first_buy: 0, last_trade: 0 };
      if (t.side === "buy") { b.buys++; b.usd_in += t.usd; b.sol_in += t.sol; b.first_buy = b.first_buy ? Math.min(b.first_buy, t.at) : t.at; }
      else { b.sells++; b.usd_out += t.usd; b.sol_out += t.sol; }
      b.last_trade = Math.max(b.last_trade, t.at);
      const call = c.calls.find((x: H) => x.mint === t.mint);
      if (call) b.called = { at: call.at, mcap: call.mcap };
      k.by.set(c.handle, b); coins.set(t.mint, k);
    }
  }
  const now = Date.now() / 1000;
  const table = [...coins.values()].map((k) => {
    const by = [...k.by.values()].map((b) => ({ ...b, usd_in: Math.round(b.usd_in), usd_out: Math.round(b.usd_out), sol_in: +b.sol_in.toFixed(2), sol_out: +b.sol_out.toFixed(2),
      first_buy_h_ago: b.first_buy ? +((now - b.first_buy) / 3600).toFixed(1) : null,
      // the buy against his own callout: minutes before (+) or after (-) he called it
      buy_vs_call_min: b.called && b.first_buy ? Math.round((b.called.at - b.first_buy) / 60) : null }));
    return { ca: k.ca, coin: k.coin, callers: by.length, usd_in: by.reduce((s, b) => s + b.usd_in, 0), by };
  }).sort((a, b) => b.callers - a.callers || b.usd_in - a.usd_in);

  const human = callers.filter((c) => c.human);
  console.log(`\nhuman: ${human.length} · bots dropped: ${callers.filter((c) => !c.human && !c.failed).length} · no answer: ${callers.filter((c) => c.failed).length}`);
  console.log(`${table.length} coins swapped by human S/A callers in ${hours}h; ${table.filter((t) => t.callers > 1).length} by two or more\n`);
  for (const t of table.slice(0, 40))
    console.log(`  ${t.coin.padEnd(10)} ${t.ca}  ${t.callers}× $${t.usd_in} in · ${t.by.map((b: H) => `${b.caller} ${b.buys}b/${b.sells}s $${b.usd_in}→$${b.usd_out}${b.buy_vs_call_min != null ? ` called ${b.buy_vs_call_min}m after buy` : ""}`).join(" · ")}`);
  const dir = path.join(process.cwd(), "data", "quant");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `callertrades-${new Date().toISOString().slice(0, 16).replace(":", "")}.json`);
  writeFileSync(file, JSON.stringify({ kind: "callertrades", at: Math.floor(now), hours, bot_per_day: BOT_PER_DAY, activity_sample: sample, callers, coins: table }, null, 1));
  console.log(`\nsaved ${file}`);
}
