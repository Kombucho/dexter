import { rpc } from "../rpc";

/**
 * Ground truth for a price move: the swaps themselves. Candle vendors disagree (GMGN printed phantom pumps that
 * GeckoTerminal and the pool's swaps didn't show), so a pump counts only if the pool's own trades confirm it.
 *
 * Price of one swap = |Δ quote| ÷ |Δ token| for the owner whose token and quote balances moved in opposite
 * directions (vault or trader, same ratio up to fees; the vault authority differs by AMM, so none is assumed).
 * Three traps, each found on real pools 27 Sep 2026:
 *   - aggregator routes move SOL AND USDC in one tx: prices are kept per quote mint and only the pool's dominant
 *     quote is used (mixing them read GY9mZfyP as 257x);
 *   - Meteora DLMM pool history is mostly liquidity-bin updates, not swaps: one page per 10-minute slice, so the
 *     whole window is sampled instead of its first minutes;
 *   - one fat-fingered swap: the pre-pump price is a median, the peak a 90th percentile.
 */
const QUOTES = new Set([
  "So11111111111111111111111111111111111111112",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
]);
const SLICE_S = 600;

interface Bal {
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string; decimals: number };
}
type Tx = { meta: { err: unknown; preTokenBalances?: Bal[]; postTokenBalances?: Bal[] } | null };

/** Swap prices in [from, to), grouped by quote mint. */
async function swapPrices(pool: string, mint: string, from: number, to: number): Promise<Map<string, number[]>> {
  // Busy pools (Meteora DLMM: thousands of market-maker bin updates per hour) fill a page with non-swaps in the
  // first minutes of a window. Read one page from each SLICE_S slice instead, so the whole window is sampled.
  const out = new Map<string, number[]>();
  const slices: [number, number][] = [];
  for (let a = from; a < to; a += SLICE_S) slices.push([a, Math.min(to, a + SLICE_S)]);
  const pages = await Promise.all(
    slices.map(([a, b]) =>
      rpc
        .call<{ data: Tx[] }>("getTransactionsForAddress", [
          pool,
          { transactionDetails: "full", sortOrder: "asc", limit: 100, encoding: "json", maxSupportedTransactionVersion: 1, filters: { blockTime: { gte: a, lt: b } } },
        ])
        .catch(() => ({ data: [] as Tx[] })),
    ),
  );
  for (const r of pages)
    for (const tx of r.data) {
      if (!tx.meta || tx.meta.err) continue;
      const by = new Map<string, { tok: number; q: Map<string, number> }>();
      const add = (arr: Bal[] | undefined, sign: number) => {
        for (const b of arr ?? []) {
          if (!b.owner) continue;
          const v = (sign * Number(b.uiTokenAmount.amount)) / 10 ** b.uiTokenAmount.decimals;
          const e = by.get(b.owner) ?? { tok: 0, q: new Map() };
          if (b.mint === mint) e.tok += v;
          else if (QUOTES.has(b.mint)) e.q.set(b.mint, (e.q.get(b.mint) ?? 0) + v);
          by.set(b.owner, e);
        }
      };
      add(tx.meta.preTokenBalances, -1);
      add(tx.meta.postTokenBalances, +1);
      const best = new Map<string, number>();
      const bestQ = new Map<string, number>();
      for (const e of by.values())
        for (const [qm, q] of e.q)
          if (e.tok !== 0 && q !== 0 && Math.sign(e.tok) !== Math.sign(q) && Math.abs(q) > (bestQ.get(qm) ?? 0)) {
            bestQ.set(qm, Math.abs(q));
            best.set(qm, Math.abs(q / e.tok));
          }
      for (const [qm, p] of best) out.set(qm, [...(out.get(qm) ?? []), p]);
    }
  return out;
}

const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) * q)] : null;
};

/** On-chain multiple for a pump: median swap price in the hour before onset vs the 90th percentile around the peak. */
export async function onchainMultiple(pool: string, mint: string, onset: number, peak: number, candleS = 900, curve?: string | null, migratedAt?: number | null) {
  // A pump before migration happened on the pump.fun bonding curve, not in the pool it later moved to.
  const venue = (t: number) => (curve && migratedAt && t < migratedAt ? curve : pool);
  // Peak candles are stamped at their START: the top can be anywhere inside the candle.
  const [a, b] = await Promise.all([
    swapPrices(venue(onset), mint, onset - 3600, onset + 300),
    swapPrices(venue(peak), mint, peak - 900, peak + candleS + 900),
  ]);
  // The pool's dominant quote: most observations across both windows.
  const count = new Map<string, number>();
  for (const m of [a, b]) for (const [qm, ps] of m) count.set(qm, (count.get(qm) ?? 0) + ps.length);
  const quote = [...count].sort((x, y) => y[1] - x[1])[0]?.[0];
  const pa = quote ? quantile(a.get(quote) ?? [], 0.5) : null;
  const pb = quote ? quantile(b.get(quote) ?? [], 0.9) : null;
  return { x: pa && pb ? pb / pa : null, swaps_before: quote ? (a.get(quote) ?? []).length : 0, swaps_peak: quote ? (b.get(quote) ?? []).length : 0 };
}
