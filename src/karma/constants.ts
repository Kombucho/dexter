export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const PUMP_FUN_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
/** pump.fun's fee program: a coin whose creator fees are shared points its curve's creator at a config this program owns. */
export const PUMP_FEE_PROGRAM = "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ";

/** Infra owners that must never be "scored" as holders: burn, AMM authorities, lockers. */
export const INFRA_OWNERS = new Set([
  "1nc1nerator11111111111111111111111111111111", // burn
  "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1", // Raydium V4 authority
  "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL", // Raydium CPMM authority
  "3ckQZncmgmS1aZCC5oJmyPTaT1zGzGMKZ7VGVV8h8T1r", // Meteora vault authority
  // Meteora DAMM v2 pool authority: owns every DAMM v2 pool's vaults (~20 swaps a second, measured 2026-10-14).
  // Counted as a holder it showed up as a 3–28% "top holder" of all nine Meteora coins checked, and linked them.
  "HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC",
])

/** Stables and majors: trading these is portfolio rotation, not a call. Excluded from the live strip. */
export const MAJOR_MINTS = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB", // USD1 (World Liberty): routes and wallets pay in it (scribes, 23 Oct 2026)
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", // WBTC (Portal)
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", // WETH (Portal)
  "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", // jitoSOL
  "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", // mSOL
]);

/** PUMP: pump.fun now pairs coins against it ("Paired asset: PUMP"), bonding curve and PumpSwap pool both. */
export const PUMP_MINT = "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn";

/**
 * wSOL, USDC, USDT, PUMP: the quotes DexScreener can actually value. A pool against an illiquid junk token reports
 * liquidity and market cap in that token's made-up price (STONK/SJ on Orca, 16 Oct 2026: $8.1M "liquidity",
 * a $108B market cap, 1,000x the real one) and wins any "deepest pool" pick. Prefer real-quote pools; a coin
 * with none (or an EVM coin) keeps all its pools. Leaving PUMP out (16 Oct 2026, $Twin) dropped the coin's real
 * PumpSwap pool ($18k) for a $99 Meteora SOL pool: a $185k market cap against pump.fun's $47k.
 */
export const REAL_QUOTES = new Set([WSOL_MINT, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", PUMP_MINT]);
/** A pool priced this far off the busiest real pool is dust or stale, not the market. */
const OFF_MARKET_RATIO = 1.5;
type MarketPair = { quoteToken?: { address?: string }; priceUsd?: string; volume?: { h24?: number } };

/**
 * The coin's real market: real-quote pools, minus any whose price sits more than 1.5x off the busiest one's
 * ($Twin, 16 Oct 2026: a $99 Meteora SOL pool at 3.9x the PumpSwap price claimed a $185k cap). A pool with no
 * price (a pump.fun bonding curve on DexScreener) stays: it is the market before graduation.
 */
export function realQuotePairs<T extends MarketPair>(pairs: T[]): T[] {
  const real = pairs.filter((p) => REAL_QUOTES.has(p.quoteToken?.address ?? ""));
  const quoted = real.length ? real : pairs;
  const priced = quoted.filter((p) => Number(p.priceUsd) > 0);
  if (priced.length < 2) return quoted;
  const ref = Number(priced.reduce((a, b) => ((b.volume?.h24 ?? 0) > (a.volume?.h24 ?? 0) ? b : a)).priceUsd);
  return quoted.filter((p) => {
    const px = Number(p.priceUsd);
    return !(px > 0) || Math.max(px / ref, ref / px) <= OFF_MARKET_RATIO;
  });
}
