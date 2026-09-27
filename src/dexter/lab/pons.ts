import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { earlyBuyers, earlyFeatures } from "./features";
import type { Tape, Trade } from "./tape";

/**
 * The EVM lab: Robinhood Chain's Pons launchpad, the cleanest dataset we have. Every launch is one factory
 * event and every curve trade is one event, all on one free RPC (verified 27 Sep 2026, see memory
 * evm-launchpads). Unlike the Solana run, nothing here is sampled from a leaderboard: the cohort is EVERY
 * ETH-paired launch in a 24h window, so winners and non-winners arrive in their true proportions.
 *
 * Same study as Solana: cutoff = first trade at ≥ $10k market cap, features on the tape up to it (the same
 * feature code, ETH in place of SOL, tx.from as the real wallet because routers hide it in the event), and
 * the outcome = peak market cap within 24h of launch, from curve trades and, after graduation, from the
 * Uniswap v4 pool's swap prices. Launch window is 48h→24h ago so every outcome is complete.
 */
const RPC = "https://rpc.mainnet.chain.robinhood.com";
const FACTORY = "0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e";
const T_LAUNCHED = "0x8d4aad4953d0ca700d468f3753aa14432d1b35b43ec6409f051fb6aa43a89607";
const T_BUY = "0xec36bf571f136799e8dc0b0b8bea4b04d8bd3d43de838aab0d5fc21d4cbfc455";
const T_SELL = "0x8113d738abdcb6b38357e9d53a54a7157861a09031b453651f0fe7fe151f59df";
const POOL_MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const T_V4_INIT = "0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438";
const T_V4_SWAP = "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f";
const BLOCKS_PER_S = 10;
const CHUNK = 36_000; // one hour of blocks per first log request (halved while busy)
const CUTOFF_USD = 10_000;
const WIN_USD = 70_000;
const OUT = path.join(process.cwd(), "data", "lab", "dataset.jsonl");

interface Log {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  logIndex: string;
}

async function rpc<T>(method: string, params: unknown[], maxAttempts = 5): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const j = (await r.json().catch(() => ({}))) as { result?: T; error?: { message: string } };
    if (j.result !== undefined) return j.result;
    if (attempt >= maxAttempts - 1 || /exceeds limit/i.test(j.error?.message ?? "")) throw new Error(`${method}: ${j.error?.message ?? r.status}`);
    await new Promise((res) => setTimeout(res, Math.min(30_000, 1500 * 2 ** attempt)));
  }
}

async function rpcBatch<T>(calls: { method: string; params: unknown[] }[]): Promise<(T | null)[]> {
  const out: (T | null)[] = [];
  for (let i = 0; i < calls.length; i += 50) {
    const body = calls.slice(i, i + 50).map((c, k) => ({ jsonrpc: "2.0", id: i + k, ...c }));
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const raw = await r.json().catch(() => []);
    // A throttled RPC answers the whole batch with one error object: those senders stay unknown and the
    // trade falls back to the event's buyer field.
    const arr = (Array.isArray(raw) ? raw : []) as { id: number; result?: T }[];
    await new Promise((res) => setTimeout(res, 400));
    const byId = new Map(arr.map((x) => [x.id, x.result ?? null]));
    body.forEach((b) => out.push(byId.get(b.id) ?? null));
  }
  return out;
}

/**
 * Logs come from Blockscout Pro's etherscan-style API, not the public RPC: the RPC throttles this IP after a
 * few hundred calls (429 on everything, 27 Sep 2026), Blockscout has its own quota and returns real
 * timestamps. It caps a response at 1,000 logs and takes one topic0, so busy ranges are halved until they fit.
 */
const BS = "https://api.blockscout.com/4663/api";
let lastBs = 0;
async function bs<T>(q: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const wait = lastBs + 150 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastBs = Date.now();
    const r = await fetch(`${BS}?${q}&apikey=${process.env.BLOCKSCOUT_API_KEY}`).catch(() => null);
    const j = r?.ok ? ((await r.json().catch(() => null)) as { status: string; message: string; result: T } | null) : null;
    if (j && (j.status === "1" || /no (records|logs)/i.test(j.message))) return (j.status === "1" ? j.result : ([] as unknown as T));
    if (attempt >= 6) throw new Error(`blockscout ${q.slice(0, 80)}: ${r?.status} ${j?.message ?? ""}`);
    await new Promise((res) => setTimeout(res, Math.min(20_000, 1000 * 2 ** attempt)));
  }
}

async function logs(filter: { address?: string; topic0: string; topic1?: string }, from: number, to: number): Promise<Log[]> {
  const out: Log[] = [];
  const base = `module=logs&action=getLogs${filter.address ? `&address=${filter.address}` : ""}&topic0=${filter.topic0}${filter.topic1 ? `&topic1=${filter.topic1}&topic0_1_opr=and` : ""}`;
  const range = async (a: number, b: number): Promise<void> => {
    const r = await bs<(Log & { timeStamp: string })[]>(`${base}&fromBlock=${a}&toBlock=${b}`);
    if (r.length >= 1000 && b > a) {
      const mid = Math.floor((a + b) / 2);
      await range(a, mid);
      await range(mid + 1, b);
      return;
    }
    out.push(...r);
  };
  for (let a = from; a <= to; a += CHUNK) await range(a, Math.min(to, a + CHUNK - 1));
  return out;
}

const word = (data: string, i: number) => BigInt("0x" + data.slice(2 + i * 64, 2 + (i + 1) * 64));
const addr = (topic: string) => "0x" + topic.slice(26);
const eth = (x: bigint) => Number(x) / 1e18;

async function ethUsd(): Promise<number> {
  // Binance's keyless API isn't reachable from here (returned NaN); Coinbase's public spot price is.
  const j = (await (await fetch("https://api.coinbase.com/v2/prices/ETH-USD/spot")).json()) as { data: { amount: string } };
  const v = Number(j.data.amount);
  if (!Number.isFinite(v) || v <= 0) throw new Error("no ETH price");
  return v;
}

async function main() {
  mkdirSync(path.dirname(OUT), { recursive: true });
  const [headRes, usd] = await Promise.all([bs<{ blockNumber: string }>(`module=block&action=getblocknobytime&timestamp=${Math.floor(Date.now() / 1000)}&closest=before`), ethUsd()]);
  const head = Number(headRes.blockNumber);
  const headT = Math.floor(Date.now() / 1000);
  const tOf = (block: number) => headT - (head - block) / BLOCKS_PER_S;
  const launchFrom = head - 48 * 3600 * BLOCKS_PER_S;
  const launchTo = head - 24 * 3600 * BLOCKS_PER_S;
  console.log(`ETH $${usd.toFixed(0)} · launches from blocks ${launchFrom}–${launchTo} (48h→24h ago)`);

  // 1. Every launch in the window. ETH-paired only: stock- and USDG-paired coins price in other units.
  const launched = await logs({ address: FACTORY, topic0: T_LAUNCHED }, launchFrom, launchTo);
  const coins = launched
    .map((l) => ({ token: addr(l.topics[1]), curve: addr(l.topics[2]), creator: addr(l.topics[3]), pair: "0x" + l.data.slice(26, 66), block: Number(l.blockNumber) }))
    .filter((c) => /^0x0{40}$/.test(c.pair));
  console.log(`${launched.length} launches, ${coins.length} ETH-paired`);
  const byCurve = new Map(coins.map((c) => [c.curve, c]));

  // 2. Every curve trade from the first launch to now, all curves at once (topic filter), then keep ours.
  const tradeLogs = [...(await logs({ topic0: T_BUY }, launchFrom, head)), ...(await logs({ topic0: T_SELL }, launchFrom, head))];
  const perCurve = new Map<string, Log[]>();
  for (const l of tradeLogs) {
    const c = l.address.toLowerCase();
    if (!byCurve.has(c)) continue;
    const a = perCurve.get(c) ?? [];
    a.push(l);
    perCurve.set(c, a);
  }
  console.log(`${tradeLogs.length} curve trades read, ${perCurve.size} of our coins traded`);

  // 3. Price every trade → market cap; find cutoff and curve peak per coin.
  interface Parsed { block: number; idx: number; tx: string; kind: "buy" | "sell"; wallet: string; recipient: string; quote: number; tokens: number; mcapUsd: number }
  const parsed = new Map<string, Parsed[]>();
  for (const [curve, ls] of perCurve) {
    const rows: Parsed[] = ls
      .map((l) => {
        const buy = l.topics[0] === T_BUY;
        const q = eth(buy ? word(l.data, 0) : word(l.data, 1));
        const tk = eth(buy ? word(l.data, 1) : word(l.data, 0));
        return { block: Number(l.blockNumber), idx: Number(l.logIndex || 0), tx: l.transactionHash, kind: (buy ? "buy" : "sell") as "buy" | "sell", wallet: addr(l.topics[1]), recipient: addr(l.topics[2]), quote: q, tokens: tk, mcapUsd: tk > 0 ? (q / tk) * 1e9 * usd : 0 };
      })
      .sort((a, b) => a.block - b.block || a.idx - b.idx);
    parsed.set(curve, rows);
  }
  const reached = coins.filter((c) => (parsed.get(c.curve) ?? []).some((p) => p.mcapUsd >= CUTOFF_USD));
  console.log(`${reached.length} coins reached $10k (${((reached.length / coins.length) * 100).toFixed(1)}% of ETH launches)`);

  // 4. Graduates: the v4 pool (Initialize with currency1 = token) and its swaps within 24h of launch.
  const inits = await logs({ address: POOL_MANAGER, topic0: T_V4_INIT }, launchFrom, head);
  const poolOf = new Map<string, string>();
  for (const l of inits) {
    const c0 = addr(l.topics[2]);
    const c1 = addr(l.topics[3]);
    if (/^0x0{40}$/.test(c0)) poolOf.set(c1, l.topics[1]);
  }
  const postPeak = new Map<string, number>();
  for (const c of reached) {
    const pool = poolOf.get(c.token);
    if (!pool) continue;
    const end = Math.min(head, c.block + 24 * 3600 * BLOCKS_PER_S);
    const swaps = await logs({ address: POOL_MANAGER, topic0: T_V4_SWAP, topic1: pool }, c.block, end);
    let best = 0;
    for (const s of swaps) {
      const sqrtP = Number(word(s.data, 2)) / 2 ** 96; // currency0 = ETH, currency1 = token → sqrtP² = tokens per ETH
      if (sqrtP > 0) best = Math.max(best, (1 / (sqrtP * sqrtP)) * 1e9 * usd);
    }
    postPeak.set(c.token, best);
  }
  console.log(`${poolOf.size} v4 pools seen, ${[...postPeak.keys()].length} of the $10k coins graduated`);

  // 5. Real wallets (tx.from) for trades up to each cutoff, batched.
  const early = new Map<string, Parsed[]>();
  for (const c of reached) {
    const rows = parsed.get(c.curve)!;
    const cut = rows.findIndex((p) => p.mcapUsd >= CUTOFF_USD);
    early.set(c.curve, rows.slice(0, cut + 1));
  }
  const hashes = [...new Set([...early.values()].flat().map((p) => p.tx))];
  const txs = await rpcBatch<{ from: string }>(hashes.map((h) => ({ method: "eth_getTransactionByHash", params: [h] })));
  const fromOf = new Map(hashes.map((h, i) => [h, txs[i]?.from?.toLowerCase() ?? null]));
  console.log(`${hashes.length} early transactions resolved to their senders`);

  // 6. One dataset row per coin, through the same feature code as Solana.
  let n = 0;
  for (const c of reached) {
    const rows = early.get(c.curve)!;
    const created = tOf(c.block);
    let cum = 0;
    const perTx = new Map<string, number>();
    for (const p of rows) if (p.kind === "buy") perTx.set(p.tx, (perTx.get(p.tx) ?? 0) + 1);
    const trades: Trade[] = rows.map((p) => {
      const from = fromOf.get(p.tx) ?? p.wallet;
      cum += p.kind === "buy" ? p.quote : -p.quote;
      return {
        t: tOf(p.block),
        slot: p.block,
        sig: p.tx,
        signer: from,
        owner: from,
        kind: p.kind,
        tokens: p.tokens,
        sol: p.quote,
        forwarded: p.kind === "buy" && p.wallet === from && p.recipient !== from,
        co_buyers: perTx.get(p.tx) ?? 1,
        real_sol_after: cum,
      };
    });
    const tape: Tape = {
      mint: c.token,
      curve: c.curve,
      created_t: created,
      create_slot: c.block,
      creator: c.creator,
      trades,
      cutoff_t: trades.at(-1)!.t,
      txs_read: rows.length,
      mayhem_agent: null,
    };
    const f = await earlyFeatures(tape, { custom_curve: false }, { probeWallets: false });
    const curvePeak = Math.max(...(parsed.get(c.curve) ?? []).filter((p) => p.block <= c.block + 24 * 3600 * BLOCKS_PER_S).map((p) => p.mcapUsd));
    const peak = Math.max(curvePeak, postPeak.get(c.token) ?? 0);
    appendFileSync(
      OUT,
      JSON.stringify({
        mint: c.token,
        chain: "robinhood",
        source: "pons",
        created_t: created,
        cutoff_t: tape.cutoff_t,
        built_t: Math.floor(Date.now() / 1000),
        quote_usd: usd,
        features: { ...f, quote_asset_eth: true },
        early_buyers: earlyBuyers(tape),
        creator: c.creator,
        outcome: { graduated: postPeak.has(c.token), peak_usd_24h: peak, win70: peak >= WIN_USD, observed_h: 24 },
      }) + "\n",
    );
    n++;
  }
  console.log(`wrote ${n} Pons rows · winners ${reached.filter((c) => Math.max(0, postPeak.get(c.token) ?? 0) >= WIN_USD).length} via pool (curve-only peaks counted too)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
