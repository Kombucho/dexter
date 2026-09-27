import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isOffCurveAddress, address, getBase58Encoder } from "@solana/kit";
import { execFile } from "node:child_process";
import { kline, tokenInfo } from "../feeds/gmgn";
import { cache, rpc } from "../rpc";
import { karmaGrade } from "./karma";
import type { Zone } from "./zones";

/**
 * Step 4: what happened INSIDE each zone, rebuilt from the pool's own transactions in the zone's time window
 * (Helius getTransactionsForAddress with a blockTime filter). Only information inside the zone is used, so a
 * feature can never see the pump that follows.
 *
 *   absorption   is a small set of wallets soaking up supply while the price stays flat?
 *                top-5 net buyers' share of gross buying, % of supply netted by the top 10, buy/sell USD,
 *                volume per unit of price movement.
 *   who          the top net buyers, from GMGN 30d stats (win rate, ≥2x-trade share, hold time, tags, funding
 *                source + time) and Karma's calibrated grades.
 *   repeat       (analysis time) net buyers who were also net buyers in ANOTHER coin's pre-pump zone.
 *
 * Budget: ≤ MAX_TX_PAGES Helius calls per zone (100 txs each); coverage is recorded, never hidden. GMGN wallet
 * stats weigh 3 on a 5/s bucket, one call per wallet (batch returns only the first), cached for a week.
 */
const MAX_TX_PAGES = 12;
const TOP_WHO = 5;
const OUT = path.join(process.cwd(), "data", "lab", "zone_features.jsonl");
const CEX = /binance|bybit|okx|coinbase|kraken|bitget|kucoin|mexc|gate|htx|huobi|crypto\.com|bitfinex|upbit/i;
const SOL = "So11111111111111111111111111111111111111112";

interface RawTx {
  blockTime: number | null;
  slot?: number;
  meta: {
    err: unknown;
    preBalances?: number[];
    postBalances?: number[];
    preTokenBalances?: { mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } }[];
    postTokenBalances?: { mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } }[];
    loadedAddresses?: { writable: string[]; readonly: string[] };
  } | null;
  transaction?: { message: { accountKeys: (string | { pubkey: string })[]; instructions?: { programIdIndex: number; data: string }[] } };
}

/**
 * TOOL FINGERPRINTS. Groups rotate wallets but not tools: a bundler / volume bot / sniper script builds every
 * transaction the same way. Per buy we keep the compute-budget settings (unit limit, priority price), whether
 * it tips Jito (bundles do), the set of programs it calls, and whether someone other than the buyer signed and
 * paid (relayer / hidden buy). Exchange hops can't erase any of this.
 */
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const JITO_TIPS = new Set([
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5", "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY", "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh", "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL", "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
]);
const b58 = getBase58Encoder();
interface Buy { t: number; slot: number; buyer: string; signer: string; fp: string; jito: boolean }
function fingerprint(tx: RawTx): { fp: string; jito: boolean; signer: string } {
  const keys = [
    ...(tx.transaction?.message.accountKeys ?? []).map((k) => (typeof k === "string" ? k : k.pubkey)),
    ...(tx.meta?.loadedAddresses?.writable ?? []),
    ...(tx.meta?.loadedAddresses?.readonly ?? []),
  ];
  let cuLimit = 0;
  let cuPrice = 0;
  const programs = new Set<string>();
  for (const ix of tx.transaction?.message.instructions ?? []) {
    const prog = keys[ix.programIdIndex];
    if (!prog) continue;
    if (prog === COMPUTE_BUDGET) {
      try {
        const d = b58.encode(ix.data);
        const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
        if (d[0] === 2 && d.length >= 5) cuLimit = v.getUint32(1, true);
        if (d[0] === 3 && d.length >= 9) cuPrice = Number(v.getBigUint64(1, true));
      } catch {}
    } else programs.add(prog.slice(0, 6));
  }
  let jito = false;
  keys.forEach((k, i) => {
    if (JITO_TIPS.has(k) && (tx.meta?.postBalances?.[i] ?? 0) > (tx.meta?.preBalances?.[i] ?? 0)) jito = true;
  });
  // Price bucketed by order of magnitude so jitter inside one tool's setting doesn't split the fingerprint.
  const priceBucket = cuPrice > 0 ? Math.round(Math.log10(cuPrice) * 2) : -1;
  return { fp: `${cuLimit}|${priceBucket}|${jito ? "J" : "-"}|${[...programs].sort().join(",")}`, jito, signer: keys[0] ?? "" };
}

const isWallet = (a: string) => {
  try {
    return !isOffCurveAddress(address(a));
  } catch {
    return false;
  }
};

async function zoneTrades(pool: string, mint: string, from: number, to: number) {
  const net = new Map<string, number>();
  const gross = { buy: 0, sell: 0 };
  let txs = 0;
  let truncated = false;
  const traders = new Set<string>();
  const buys: Buy[] = [];
  // Sample the WHOLE zone: one page from each of MAX_TX_PAGES equal slices. Reading the first pages only covered
  // minutes of a busy DLMM pool (mostly liquidity-bin updates) and saw 8 traders in 800 txs.
  const sliceS = Math.max(60, Math.floor((to - from) / MAX_TX_PAGES));
  const slices: [number, number][] = [];
  for (let a = from; a < to; a += sliceS) slices.push([a, Math.min(to, a + sliceS)]);
  const pages = await Promise.all(
    slices.map(([a, b]) =>
      rpc
        .call<{ data: RawTx[]; paginationToken?: string | null }>("getTransactionsForAddress", [
          pool,
          { transactionDetails: "full", sortOrder: "asc", limit: 100, encoding: "json", maxSupportedTransactionVersion: 1, filters: { blockTime: { gte: a, lt: b } } },
        ])
        .catch(() => ({ data: [] as RawTx[], paginationToken: null })),
    ),
  );
  for (const res of pages) {
    if (res.paginationToken) truncated = true; // a slice had more than one page: sampled, not complete
    for (const tx of res.data) {
      if (!tx.meta || tx.meta.err) continue;
      txs++;
      const d = new Map<string, number>();
      const add = (b: { mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } }, sign: number) => {
        if (b.mint !== mint || !b.owner || b.owner === pool || !isWallet(b.owner)) return;
        d.set(b.owner, (d.get(b.owner) ?? 0) + (sign * Number(b.uiTokenAmount.amount)) / 10 ** b.uiTokenAmount.decimals);
      };
      for (const b of tx.meta.preTokenBalances ?? []) add(b, -1);
      for (const b of tx.meta.postTokenBalances ?? []) add(b, +1);
      const fpInfo = fingerprint(tx);
      for (const [o, v] of d) if (v > 1e-9) buys.push({ t: tx.blockTime ?? 0, slot: tx.slot ?? 0, buyer: o, signer: fpInfo.signer, fp: fpInfo.fp, jito: fpInfo.jito });
      for (const [o, v] of d) {
        if (Math.abs(v) < 1e-9) continue;
        traders.add(o);
        net.set(o, (net.get(o) ?? 0) + v);
        if (v > 0) gross.buy += v;
        else gross.sell -= v;
      }
    }
  }
  return { net, gross, txs, traders: traders.size, truncated, buys };
}

let nextFree = 0;
function gmgnStats(wallet: string): Promise<Record<string, unknown> | null> {
  const key = `gmgn:stats30d:${wallet}`;
  return cache.get<Record<string, unknown> | null>(key).then(
    (hit) =>
      hit !== undefined
        ? hit
        : new Promise((resolve) => {
            const wait = Math.max(0, nextFree - Date.now());
            nextFree = Math.max(nextFree, Date.now()) + 800;
            setTimeout(() => {
              execFile("gmgn-cli", ["portfolio", "stats", "--chain", "sol", "--wallet", wallet, "--period", "30d", "--raw"], { timeout: 25_000 }, async (err, stdout) => {
                let v: Record<string, unknown> | null = null;
                try {
                  v = err ? null : JSON.parse(stdout);
                } catch {}
                if (v) await cache.set(key, v, 7 * 86400);
                resolve(v);
              });
            }, wait);
          }),
  );
}

const median = (a: number[]) => {
  const s = a.filter(Number.isFinite).sort((x, y) => x - y);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null;
};

export async function zoneFeatures(z: Zone) {
  const info = await tokenInfo(z.mint, "sol", 3600);
  const pool = (info as { biggest_pool_address?: string }).biggest_pool_address;
  const supply = Number(info.circulating_supply ?? info.total_supply ?? 0);
  if (!pool || !supply) throw new Error("no pool or supply");
  const [tr, cs] = await Promise.all([zoneTrades(pool, z.mint, z.zone_from, z.zone_to), kline(z.mint, "15m", z.zone_from, z.zone_to)]);
  const closes = cs.map((c) => Number(c.close)).filter((x) => x > 0);
  const px = closes.length ? closes.reduce((s, x) => s + x, 0) / closes.length : 0;
  const netSorted = [...tr.net].sort((a, b) => b[1] - a[1]);
  const buyers = netSorted.filter(([, v]) => v > 0);
  const top5 = buyers.slice(0, 5).reduce((s, [, v]) => s + v, 0);
  const top10 = buyers.slice(0, 10).reduce((s, [, v]) => s + v, 0);
  const firstLast = closes.length > 1 ? closes[closes.length - 1] / closes[0] : 1;

  // Who absorbed: the top net buyers.
  const who = await Promise.all(
    buyers.slice(0, TOP_WHO).map(async ([w]) => {
      const s = (await gmgnStats(w)) as {
        realized_profit?: string;
        pnl_stat?: { token_num?: number; winrate?: number; pnl_2x_5x_num?: number; pnl_gt_5x_num?: number; avg_holding_period?: number };
        common?: { tags?: string[]; fund_from?: string; fund_from_ts?: number };
      } | null;
      const n = s?.pnl_stat?.token_num ?? 0;
      const k = karmaGrade(w);
      return {
        winrate: s?.pnl_stat?.winrate ?? null,
        rate2x: n ? ((s?.pnl_stat?.pnl_2x_5x_num ?? 0) + (s?.pnl_stat?.pnl_gt_5x_num ?? 0)) / n : null,
        hold: s?.pnl_stat?.avg_holding_period ?? null,
        realized: s ? Number(s.realized_profit ?? 0) : null,
        tokens: n,
        smart: (s?.common?.tags ?? []).some((t) => /smart|kol|renowned/i.test(t)),
        cex: CEX.test(s?.common?.fund_from ?? ""),
        fresh: s?.common?.fund_from_ts ? z.zone_to - s.common.fund_from_ts <= 2 * 86400 && z.zone_to - s.common.fund_from_ts >= 0 : false,
        karma: k,
      };
    }),
  );
  const cnt = (f: (x: (typeof who)[number]) => boolean) => who.filter(f).length;

  // Fingerprint + timing features over the zone's buys.
  const B = tr.buys;
  const fpCount = new Map<string, { n: number; buyers: Set<string> }>();
  for (const b of B) {
    const e = fpCount.get(b.fp) ?? { n: 0, buyers: new Set() };
    e.n++;
    e.buyers.add(b.buyer);
    fpCount.set(b.fp, e);
  }
  const topFp = [...fpCount.values()].sort((a, c) => c.buyers.size - a.buyers.size)[0];
  const topBuyers = new Set(buyers.slice(0, 10).map(([w]) => w));
  const tb = B.filter((b) => topBuyers.has(b.buyer)).map((b) => b.t).sort((a, c) => a - c);
  const gaps = tb.slice(1).map((t, k) => t - tb[k]).filter((g) => g > 0);
  const gm = gaps.length ? gaps.reduce((a, c) => a + c, 0) / gaps.length : 0;
  const gcv = gaps.length >= 3 && gm > 0 ? Math.sqrt(gaps.reduce((a, c) => a + (c - gm) ** 2, 0) / gaps.length) / gm : null;
  const bucket = new Map<number, number>();
  for (const t of tb) bucket.set(Math.floor(t / 600), (bucket.get(Math.floor(t / 600)) ?? 0) + 1);
  const slotBuyers = new Map<number, Set<string>>();
  for (const b of B) slotBuyers.set(b.slot, new Set([...(slotBuyers.get(b.slot) ?? []), b.buyer]));

  return {
    fp_top_distinct_buyers: topFp ? topFp.buyers.size : 0,
    fp_top_share: B.length && topFp ? +(topFp.n / B.length).toFixed(3) : null,
    fp_distinct: fpCount.size,
    fp_jito_share: B.length ? +(B.filter((b) => b.jito).length / B.length).toFixed(3) : null,
    fp_relayer_share: B.length ? +(B.filter((b) => b.signer && b.signer !== b.buyer).length / B.length).toFixed(3) : null,
    t_top_gap_cv: gcv === null ? null : +gcv.toFixed(3),
    t_top_burst_share: tb.length ? +(Math.max(...bucket.values()) / tb.length).toFixed(3) : null,
    t_same_slot_multi: [...slotBuyers.values()].filter((set) => set.size >= 2).length,
    z_txs: tr.txs,
    z_truncated: tr.truncated,
    z_traders: tr.traders,
    z_net_buyers: buyers.length,
    z_buy_sell_ratio: tr.gross.sell > 0 ? +(tr.gross.buy / tr.gross.sell).toFixed(3) : null,
    z_top5_absorb_share: tr.gross.buy > 0 ? +(top5 / tr.gross.buy).toFixed(3) : null,
    z_top10_net_pct_supply: +((top10 / supply) * 100).toFixed(3),
    z_net_flow_pct_supply: +(((tr.gross.buy - tr.gross.sell) / supply) * 100).toFixed(3),
    z_volume_usd: Math.round((tr.gross.buy + tr.gross.sell) * px),
    z_price_drift: +firstLast.toFixed(3),
    // Measured from the zone's own candles for EVERY row (never copied from zone metadata: leak).
    z_range_x: closes.length > 1 ? +(Math.max(...closes) / Math.min(...closes)).toFixed(3) : null,
    z_volume_per_move: closes.length > 1 && Math.max(...closes) / Math.min(...closes) > 1 ? Math.round(((tr.gross.buy + tr.gross.sell) * px) / (Math.max(...closes) / Math.min(...closes) - 1)) : null,
    z_mcap: z.mcap_at_zone_end,
    z_age_h: z.age_h_at_zone_end,
    w_median_winrate: median(who.map((x) => x.winrate ?? NaN)),
    w_median_2x_rate: median(who.map((x) => x.rate2x ?? NaN)),
    w_median_hold_s: median(who.map((x) => x.hold ?? NaN)),
    w_median_realized: median(who.map((x) => x.realized ?? NaN)),
    w_chance_givers: cnt((x) => (x.rate2x ?? 0) >= 0.15 && (x.hold ?? 0) >= 1800),
    w_flippers: cnt((x) => x.hold !== null && x.hold < 300),
    w_smart: cnt((x) => x.smart),
    w_cex_funded: cnt((x) => x.cex),
    w_fresh_funded: cnt((x) => x.fresh),
    w_karma_graded: cnt((x) => !!x.karma),
    w_karma_dumpers: cnt((x) => !!x.karma && (x.karma.dump_vs_market ?? 0) >= 1.2),
    top_net_buyers: buyers.slice(0, 10).map(([w, v]) => [w, +((v / supply) * 100).toFixed(4)]),
  };
}

async function main() {
  const zones = readFileSync(path.join(process.cwd(), "data", "lab", "zones.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Zone);
  const key = (z: Zone) => `${z.mint}:${z.zone_from}`;
  const done = new Set(existsSync(OUT) ? readFileSync(OUT, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).key) : []);
  // Controls outnumber pumps; keep up to CONTROLS_PER_PUMP per coin with a pump, and a few from pump-free coins.
  const pre = zones.filter((z) => z.kind === "pre_pump");
  const pumpCoins = new Set(pre.map((z) => z.mint));
  const byCoin = new Map<string, Zone[]>();
  for (const z of zones.filter((z) => z.kind === "control")) byCoin.set(z.mint, [...(byCoin.get(z.mint) ?? []), z]);
  const controls: Zone[] = [];
  for (const [m, cs] of byCoin) controls.push(...cs.filter((_, i) => i % Math.max(1, Math.floor(cs.length / (pumpCoins.has(m) ? 3 : 2))) === 0).slice(0, pumpCoins.has(m) ? 3 : 2));
  const todo = [...pre, ...controls].filter((z) => !done.has(key(z)));
  console.log(`zone features: ${pre.length} pre-pump, ${controls.length} controls sampled; ${todo.length} to build`);
  let i = 0;
  for (const z of todo) {
    const t0 = Date.now();
    try {
      const f = await zoneFeatures(z);
      appendFileSync(OUT, JSON.stringify({ key: key(z), ...z, features: f }) + "\n");
      console.log(`[${++i}/${todo.length}] ${z.kind} ${z.mint.slice(0, 8)} txs ${f.z_txs}${f.z_truncated ? "+" : ""} top5 absorb ${f.z_top5_absorb_share} · ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    } catch (e) {
      console.log(`[${++i}/${todo.length}] ${z.mint.slice(0, 8)} failed: ${(e as Error).message.slice(0, 100)}`);
    }
  }
}

if (process.argv[1]?.endsWith("zonefeatures.ts")) main();
