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
/** A pool priced this far off the busiest trusted pool is dust or stale, not the market. */
const OFF_MARKET_RATIO = 1.5;
/** A quote token with at least this much real-quote liquidity of its own prices honestly in USD. */
const VALUED_QUOTE_MIN_LIQ_USD = 10_000;
type MarketPair = { quoteToken?: { address?: string }; priceUsd?: string; volume?: { h24?: number } };

/**
 * The coin's real market. Trusted pools are real-quote ones plus any quoted in a token with a real market of its own
 * (`valued`, from valuedQuotes): CPU (29 Oct 2026) trades $1.3M/day in a Raydium pool quoted in INTCx (tokenized
 * Intel), and pump.fun coins now launch against other coins (HYPE 98sMh…); trusting only SOL/USDC/USDT/PUMP made a
 * $19–$257 Meteora SOL pool "the market", a false sub-1% liquidity and a market cap off by up to 4x. The busiest
 * trusted pool sets the price; every pool more than 1.5x off it goes ($Twin, 16 Oct 2026: a $99 Meteora SOL pool at
 * 3.9x the PumpSwap price claimed a $185k cap). A pool with no price (a pump.fun bonding curve on DexScreener) stays
 * when trusted: it is the market before graduation. An untrusted pool stays when its price agrees: a junk quote's
 * made-up price shows in the coin's price too (STONK, 1,000x), while a major's doesn't (FAUCET's WBTC pool, 27 Oct).
 */
export function realQuotePairs<T extends MarketPair>(pairs: T[], valued: ReadonlySet<string> = new Set()): T[] {
  const trusted = (p: T) => REAL_QUOTES.has(p.quoteToken?.address ?? "") || valued.has(p.quoteToken?.address ?? "");
  const real = pairs.filter(trusted);
  const quoted = real.length ? real : pairs;
  const priced = quoted.filter((p) => Number(p.priceUsd) > 0);
  if (!priced.length || (priced.length < 2 && quoted.length === pairs.length)) return quoted;
  const ref = Number(priced.reduce((a, b) => ((b.volume?.h24 ?? 0) > (a.volume?.h24 ?? 0) ? b : a)).priceUsd);
  const near = (p: T) => {
    const px = Number(p.priceUsd);
    return px > 0 && Math.max(px / ref, ref / px) <= OFF_MARKET_RATIO;
  };
  return pairs.filter((p) => (quoted.includes(p) ? !(Number(p.priceUsd) > 0) || near(p) : near(p)));
}

/**
 * Quote tokens outside REAL_QUOTES that have a real market of their own (a real-quote pool holding $10k+), so
 * DexScreener's USD figures for pools quoted in them can be trusted. One DexScreener call for up to 30 quotes;
 * empty when every quote is already real or the lookup fails (realQuotePairs then falls back to price agreement).
 */
export async function valuedQuotes(
  chain: string,
  pairs: { quoteToken?: { address?: string } }[],
  get: (url: string) => Promise<unknown>,
): Promise<Set<string>> {
  const quotes = [...new Set(pairs.map((p) => p.quoteToken?.address ?? "").filter((q) => q && !REAL_QUOTES.has(q)))].slice(0, 30);
  // REAL_QUOTES holds Solana mints only: an EVM quote could never prove a real market here.
  if (chain !== "solana" || !quotes.length) return new Set();
  try {
    const own = await get(`https://api.dexscreener.com/tokens/v1/${chain}/${quotes.join(",")}`);
    const rows = (Array.isArray(own) ? own : []) as { baseToken?: { address?: string }; quoteToken?: { address?: string }; liquidity?: { usd?: number } }[];
    return new Set(
      rows
        .filter((r) => REAL_QUOTES.has(r.quoteToken?.address ?? "") && (r.liquidity?.usd ?? 0) >= VALUED_QUOTE_MIN_LIQ_USD)
        .map((r) => r.baseToken?.address ?? "")
        .filter((q) => quotes.includes(q)),
    );
  } catch {
    return new Set();
  }
}
