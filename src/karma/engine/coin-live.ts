import type { KV } from "../cache";
import type { ScoringConfig } from "../scoring.config";
import type { SolanaRpc } from "../sources/solana";
import { gmgnCoinRead, gmgnTopHolders, originsOf, seedScanCaches } from "../sources/gmgn";
import { scanCoin, type CoinScan, type WalletRegistry } from "./coin";

/**
 * The scan a person asked for (coin page, coin API): GMGN first, then the normal scan. GMGN's top holders arrive with
 * their birth time and first funder, which fill the scan's per-holder caches so only the misses cost RPC; its named
 * exchange funders join the excluded set; its read (smart money, fresh wallets, tags, dev funder) rides on the scan.
 * Without a key, or with GMGN refusing, this is exactly scanCoin, and no slower.
 */
export async function scanCoinLive(
  rpc: SolanaRpc,
  mint: string,
  cfg: ScoringConfig,
  now: number,
  cache: KV,
  registry: WalletRegistry,
  excludedFunders: Set<string> = new Set(),
): Promise<CoinScan> {
  // One GMGN call before the scan (top holders: births and funders for its caches), two more while it runs.
  const top = await gmgnTopHolders(mint, cache).catch(() => null);
  let seeded = 0;
  let excluded = excludedFunders;
  if (top) {
    const s = await seedScanCaches(originsOf(top), cache).catch(() => ({ seeded: 0, services: new Set<string>() }));
    seeded = s.seeded;
    if (s.services.size) excluded = new Set([...excludedFunders, ...s.services]);
  }
  const [scan, read] = await Promise.all([
    scanCoin(rpc, mint, cfg, now, cache, registry, excluded),
    top ? gmgnCoinRead(mint, cache, top).catch(() => null) : Promise.resolve(null),
  ]);
  if (read) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { origins, ...rest } = read;
    scan.gmgn = { ...rest, seeded };
  }
  return scan;
}
