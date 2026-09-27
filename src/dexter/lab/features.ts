import { excludedFunders } from "../../karma/registry";
import { SCORING } from "../../karma/scoring.config";
import { resolveHolderClusters } from "../../karma/sources/holder-clusters";
import { sigPage } from "../../karma/sources/wallet-history";
import { cache, rpc } from "../rpc";
import type { Tape, Trade } from "./tape";

/**
 * Early-window features: everything is measured from launch to the cutoff (the first moment ~21 real SOL
 * sat in the curve, ≈ $10k). Plain names on purpose, because Jev reads these fields as they are.
 * Supply percentages assume pump.fun's fixed 1B supply.
 */
const SUPPLY = 1_000_000_000;
const PROBE_TOP = 8;

const pct = (tokens: number) => (tokens / SUPPLY) * 100;
const median = (a: number[]) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const cv = (a: number[]) => {
  if (a.length < 3) return null;
  const m = a.reduce((s, x) => s + x, 0) / a.length;
  if (m <= 0) return null;
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length) / m;
};
const r3 = (x: number | null) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000);

export type Features = Record<string, number | boolean | string | null>;

export async function earlyFeatures(tape: Tape, meta: { custom_curve: boolean }, opts: { probeWallets: boolean } = { probeWallets: true }): Promise<Features> {
  const T0 = tape.created_t ?? 0;
  const cut = tape.cutoff_t ?? Infinity;
  const tr = tape.trades.filter((x) => x.t <= cut);
  const buys = tr.filter((x) => x.kind === "buy");
  const sells = tr.filter((x) => x.kind === "sell");
  const dev = tape.creator;

  const net = new Map<string, number>();
  for (const x of tr) net.set(x.owner, (net.get(x.owner) ?? 0) + (x.kind === "buy" ? x.tokens : -x.tokens));
  const holders = [...net].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const topPct = (n: number) => pct(holders.slice(0, n).reduce((s, [, v]) => s + v, 0));
  const shares = holders.map(([, v]) => v / holders.reduce((s, [, w]) => s + w, 0));

  const devBuy = buys.filter((x) => x.owner === dev && x.slot === tape.create_slot).reduce((s, x) => s + x.tokens, 0);
  const devBuySol = buys.filter((x) => x.owner === dev && x.slot === tape.create_slot).reduce((s, x) => s + x.sol, 0);
  const devSold = sells.filter((x) => x.owner === dev).reduce((s, x) => s + x.tokens, 0);

  const sameSlot = buys.filter((x) => x.slot === tape.create_slot && x.owner !== dev);
  const within = (s: number) => buys.filter((x) => x.t - T0 <= s && x.owner !== dev);
  const sum = (a: Trade[]) => a.reduce((s, x) => s + x.tokens, 0);
  const uniq = (a: Trade[]) => new Set(a.map((x) => x.owner)).size;

  const buySol = buys.map((x) => x.sol).filter((s) => s > 0);
  const sizeCounts = new Map<string, number>();
  for (const s of buySol) sizeCounts.set(s.toFixed(3), (sizeCounts.get(s.toFixed(3)) ?? 0) + 1);
  const repeatedSize = buySol.filter((s) => (sizeCounts.get(s.toFixed(3)) ?? 0) >= 3).length;

  const bt = buys.map((x) => x.t).sort((a, b) => a - b);
  const gaps = bt.slice(1).map((t, i) => t - bt[i]);

  let peak = 0;
  let dd = 0;
  for (const x of tr) {
    peak = Math.max(peak, x.real_sol_after);
    if (peak > 0) dd = Math.max(dd, (peak - x.real_sol_after) / peak);
  }

  const buyerSet = new Set(buys.map((x) => x.owner));
  const sellerSet = new Set(sells.map((x) => x.owner));
  const flippers = [...buyerSet].filter((w) => sellerSet.has(w));
  const multi = buys.filter((x) => x.co_buyers >= 2);
  const fwd = buys.filter((x) => x.forwarded && x.owner !== dev);

  // Wallet probes on the biggest holders at the cutoff: born just before they bought, and shared funders.
  const top = holders.slice(0, PROBE_TOP);
  const firstBuy = new Map<string, number>();
  for (const x of buys) if (!firstBuy.has(x.owner)) firstBuy.set(x.owner, x.t);
  // Wallet probes are Solana RPC reads; EVM rows skip them (their fields come back null, never zero).
  const probes = !opts.probeWallets ? [] : await Promise.all(
    top.map(async ([w, v]) => {
      const p = await sigPage(rpc, w, cache).catch(() => null);
      const entry = firstBuy.get(w) ?? cut;
      const fresh = !!p && p.count < 1000 && p.oldest_t !== null && entry - p.oldest_t <= 2 * 86400;
      return { w, v, fresh, txs: p?.count ?? null };
    }),
  );
  const clusters = !opts.probeWallets ? null : await resolveHolderClusters(
    rpc,
    cache,
    SCORING,
    top.map(([w, v]) => ({ wallet: w, pct_supply: pct(v) })),
    excludedFunders(),
  ).catch(() => []);
  const devPage = dev && opts.probeWallets ? await sigPage(rpc, dev, cache).catch(() => null) : null;

  const f: Features = {
    seconds_to_10k: tape.cutoff_t ? tape.cutoff_t - T0 : null,
    custom_curve: meta.custom_curve,
    mayhem_mode: tape.mayhem_agent !== null,
    launch_hour_utc: T0 ? new Date(T0 * 1000).getUTCHours() : null,
    trades: tr.length,
    buys: buys.length,
    sells: sells.length,
    unique_buyers: buyerSet.size,
    unique_sellers: sellerSet.size,
    sol_bought: r3(buys.reduce((s, x) => s + x.sol, 0)),
    sol_sold: r3(sells.reduce((s, x) => s + x.sol, 0)),
    sell_to_buy_sol_ratio: r3(sells.reduce((s, x) => s + x.sol, 0) / Math.max(1e-9, buys.reduce((s, x) => s + x.sol, 0))),
    dev_buy_sol: r3(devBuySol),
    dev_buy_pct: r3(pct(devBuy)),
    dev_sold_pct: r3(pct(devSold)),
    dev_holds_pct_at_10k: r3(pct(Math.max(0, net.get(dev ?? "") ?? 0))),
    dev_wallet_txs: devPage?.count ?? null,
    dev_wallet_age_h: devPage && devPage.count < 1000 && devPage.oldest_t && T0 ? r3((T0 - devPage.oldest_t) / 3600) : null,
    same_block_buyers: uniq(sameSlot),
    same_block_pct: r3(pct(sum(sameSlot))),
    buyers_first_60s: uniq(within(60)),
    pct_bought_first_60s: r3(pct(sum(within(60)))),
    buyers_first_5m: uniq(within(300)),
    multi_wallet_buy_txs: new Set(multi.map((x) => x.sig)).size,
    multi_wallet_buy_pct: r3(pct(sum(multi))),
    forwarded_buy_pct: r3(pct(sum(fwd))),
    forwarded_buy_wallets: uniq(fwd),
    top1_pct_at_10k: r3(topPct(1)),
    top5_pct_at_10k: r3(topPct(5)),
    top10_pct_at_10k: r3(topPct(10)),
    holders_at_10k: holders.length,
    holder_hhi: r3(shares.reduce((s, x) => s + x * x, 0)),
    median_buy_sol: r3(median(buySol)),
    buy_size_cv: r3(cv(buySol)),
    micro_buy_share: r3(buySol.filter((s) => s < 0.05).length / Math.max(1, buySol.length)),
    whale_buy_share: r3(buySol.filter((s) => s >= 2).length / Math.max(1, buySol.length)),
    repeated_size_share: r3(repeatedSize / Math.max(1, buySol.length)),
    buy_gap_cv: r3(cv(gaps)),
    buys_per_minute: tape.cutoff_t && tape.cutoff_t > T0 ? r3(buys.length / ((tape.cutoff_t - T0) / 60)) : null,
    max_drawdown_before_10k: r3(dd),
    flipper_share_of_buyers: r3(flippers.length / Math.max(1, buyerSet.size)),
    top8_fresh_wallets: opts.probeWallets ? probes.filter((p) => p.fresh).length : null,
    top8_fresh_pct: opts.probeWallets ? r3(pct(probes.filter((p) => p.fresh).reduce((s, p) => s + p.v, 0))) : null,
    top8_median_wallet_txs: opts.probeWallets ? median(probes.map((p) => p.txs ?? 0)) : null,
    top8_shared_funder_pct: clusters ? r3(clusters.reduce((s, c) => s + c.pct_total, 0)) : null,
    top8_shared_funder_groups: clusters ? clusters.length : null,
  };
  return f;
}

/** Early buyers (owners), for cross-coin overlap at analysis time. */
export function earlyBuyers(tape: Tape): string[] {
  const cut = tape.cutoff_t ?? Infinity;
  return [...new Set(tape.trades.filter((x) => x.kind === "buy" && x.t <= cut && x.owner !== tape.creator).map((x) => x.owner))];
}
