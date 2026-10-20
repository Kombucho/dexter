import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { avoided } from "./floor";
import { calloutsOf, topCallers } from "./read";
import { thesisFile } from "./thesisfile";

/**
 * The full sweep since 20 Oct (Pedro: "run a full sweep on the latest coins the best callers on Karma have called ...
 * from now on, the full sweep means this"). Karma's top callers by lower karma bound (n >= 8), their pump.fun calls in
 * the last `hours`, one row per coin with who called it, at what mcap and when; then every coin gets the thesis card
 * (market, Karma chart read, Karma's full holder scan, thesis) through thesisFile. The ACT floor applies to the coin's
 * mcap now, not at the call.
 *
 *   npm run full-sweep  =  npm run quant -- callsweep [callers=20] [hours=72]
 */
type H = Record<string, any>;
/** Pedro, 20 Oct: "go lower than 2 million for the S and A callers". A coin an S or A caller called is read under the
 *  ACT floor (the card still flags it); only a dead one (no pool, or under this mcap) is skipped. */
const SA_MIN_MCAP = 10_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function mcapsNow(mints: string[]) {
  const out = new Map<string, H>();
  for (let i = 0; i < mints.length; i += 30) {
    const r = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${mints.slice(i, i + 30).join(",")}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    const pairs = (r?.ok ? await r.json().catch(() => []) : []) as H[];
    // the deepest pair per coin
    for (const p of pairs) { const m = p.baseToken?.address, o = out.get(m); if (m && (!o || (p.liquidity?.usd ?? 0) > (o.liquidity?.usd ?? 0))) out.set(m, p); }
    await sleep(300);
  }
  return out;
}

export async function callSweep(nCallers = 20, hours = 72) {
  const top = topCallers(nCallers);
  const calls: H[] = [];
  for (const c of top) {
    // a callout can name a ticker (PUMP, WLD, ZEC) instead of a mint: those have no Solana coin to read
    const cs = (await calloutsOf(c.wallet)).filter((x) => Date.now() - x.createdAt <= hours * 3600_000 && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(x.coinMint));
    console.log(`${c.handle.padEnd(18)} ${c.grade} ${c.karma} (low ${c.karma_low}, n ${c.n}): ${cs.length} calls in ${hours}h`);
    for (const x of cs) calls.push({ mint: x.coinMint, caller: c.handle, grade: c.grade, karma: c.karma, karma_low: c.karma_low, call_mcap: Math.round(x.marketCap ?? 0), at: x.createdAt, max_multiple: x.maxMultiplier ?? null, thesis: (x.thesis ?? "").slice(0, 200) });
    await sleep(1000); // on top of calloutsOf's 2s: Karma's daily hunt may be reading pump.fun too
  }
  const mints = [...new Set(calls.map((c) => c.mint))];
  const now = await mcapsNow(mints);
  const coins = mints.map((m) => {
    const cs = calls.filter((c) => c.mint === m).sort((a, b) => a.at - b.at), p = now.get(m);
    return { ca: m, coin: p?.baseToken?.symbol ?? "?", mcap_usd: Math.round(Number(p?.marketCap ?? p?.fdv ?? 0)), liquidity_usd: Math.round(Number(p?.liquidity?.usd ?? 0)),
      callers: cs.map((c) => ({ caller: c.caller, grade: c.grade, karma: c.karma, karma_low: c.karma_low, call_mcap: c.call_mcap, hours_ago: +((Date.now() - c.at) / 3600_000).toFixed(1), max_multiple: c.max_multiple, thesis: c.thesis })),
      floor_exempt: cs.some((c) => c.grade === "S" || c.grade === "A") && Number(p?.marketCap ?? p?.fdv ?? 0) >= SA_MIN_MCAP && Number(p?.liquidity?.usd ?? 0) > 0,
      // thesisFile reads the best first: more top callers on a coin, then the stronger caller
      organic_score: cs.length * 100 + Math.max(...cs.map((c) => c.karma_low)) };
  }).sort((a, b) => b.organic_score - a.organic_score);
  console.log(`\n${calls.length} calls on ${coins.length} coins from ${top.length} callers in ${hours}h`);
  for (const c of coins) console.log(`  ${c.coin.padEnd(10)} ${c.ca} now $${(c.mcap_usd / 1e6).toFixed(2)}M · ${c.callers.map((x: H) => `${x.caller} @$${(x.call_mcap / 1e6).toFixed(2)}M ${x.hours_ago}h ago`).join(", ")}${avoided(c.ca) ? " · AVOID" : ""}`);
  const dir = path.join(process.cwd(), "data", "quant");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `callsweep-${new Date().toISOString().slice(0, 16).replace(":", "")}.json`);
  writeFileSync(file, JSON.stringify({ kind: "callsweep", at: Math.floor(Date.now() / 1000), hours, callers: top, coins }, null, 1));
  const dead = coins.filter((c) => !c.floor_exempt && c.mcap_usd < 2_000_000);
  if (dead.length) console.log(`dead (no pool or under $${SA_MIN_MCAP / 1e3}k, not read): ${dead.length} · the floor line below counts these`);
  console.log(`saved ${file}\n`);
  await thesisFile(file);
}
