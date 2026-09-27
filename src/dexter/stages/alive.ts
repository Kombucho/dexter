import { dexPrices } from "../feeds/dexscreener";
import { db, now } from "../store";
import { mcapNow } from "./read";

/**
 * The liveness gate, checked right before a read is spent (~60 Helius calls). The launch loop hunts coins
 * being loaded while they trade; a dead coin can't be "about to pump" on this timescale, it just burns budget.
 * (Dead coins aren't forgotten: `coins.dead` keeps them for a separate revival hunt, where the fingerprint
 * is a flat price with supply concentrating into fewer wallets. That's a different detector.)
 *
 *   mcap ≥ MIN_MCAP_USD   pump.fun launches at ~28 SOL (~$3.4k); below ~$6k the coin already dumped or never lived
 *   activity              DexScreener last hour: ≥ MIN_VOL_H1_USD volume or ≥ MIN_TXNS_H1 trades, summed over pairs.
 *                         A curve coin DexScreener hasn't indexed yet passes if its curve moved in the last 10 min.
 */
const MIN_MCAP_USD = 6_000;
const MIN_VOL_H1_USD = 3_000;
const MIN_TXNS_H1 = 30;
const CURVE_FRESH_S = 600;

export async function alive(mint: string): Promise<{ ok: boolean; why: string }> {
  const [dex, px] = await Promise.all([dexPrices([mint]).then((m) => m.get(mint)), mcapNow([mint])]);
  const mcap = px.get(mint)?.mcap_usd ?? dex?.mcap_usd ?? 0;
  if (mcap < MIN_MCAP_USD) return { ok: false, why: `mcap $${Math.round(mcap)}` };
  if (dex && (dex.vol_h1_usd >= MIN_VOL_H1_USD || dex.txns_h1 >= MIN_TXNS_H1)) return { ok: true, why: "" };
  const c = db().prepare("select last_t from coins where mint = ?").get(mint) as { last_t: number | null } | undefined;
  if (px.get(mint)?.on_curve && c?.last_t && now() - c.last_t <= CURVE_FRESH_S) return { ok: true, why: "" };
  return { ok: false, why: dex ? `h1 vol $${Math.round(dex.vol_h1_usd)}, ${dex.txns_h1} txns` : "no trades seen" };
}
