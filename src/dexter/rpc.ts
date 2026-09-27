import { FileCache } from "../karma/cache";
import { SolanaRpc } from "../karma/sources/solana";

/** One cache and one rate-limited Helius client for the whole process: reads, follows and curve polling
 *  share a single ~8 calls/s budget, so none of them can starve the others into 429s. */
export const cache = new FileCache();
export const rpc = SolanaRpc.fromEnv(cache);
