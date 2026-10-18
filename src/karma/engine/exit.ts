import { SCORING } from "../scoring.config";

/**
 * What the caller did with their own bag around the call, read off their trades. This is the integrity read:
 * it asks what the caller did, not whether the coin pumped.
 *
 * Measured 2026-10-15 on 408 calls by 25 callers (pump.fun user-trades against call time): callers are in
 * ~1.5 min before they post. On calls the old model branded DUMP, half the bag was out a median 8.6 min
 * after the call at 1.4× their buy; on RUGs, 35 min after at 0.5× (94% at a loss: they lost with you).
 * Sold-into counts flatten by ~30 min; past that, most extra exits are calls followers could double on.
 *
 *   sold_into    half the bag out within 30 min of the call, at a profit. Followers' buying was the exit.
 *   out_first    half out later at a profit, and followers never got a fair window: the coin never reached
 *                1.5× the call price, then fell ≥50%. They got out; you never could.
 *   took_profit  out at a profit any other way. Fair.
 *   rode         still holding, or sold at a loss. Lost with you.
 *   no_position  no buys of this coin in their trades.
 */
export type CallerAct = "sold_into" | "out_first" | "took_profit" | "rode" | "no_position";

export interface CallerExit {
  act: CallerAct;
  /** Seconds from the call to the caller's first buy (negative: bought before calling). */
  first_buy_s: number | null;
  /** Seconds from the call to the trade that took half the bag out; null if half was never sold. */
  half_out_s: number | null;
  /** Average price of the sells up to half out ÷ average buy price. Above 1 = sold at a profit. */
  sell_vs_buy: number | null;
}

export interface WalletTrade {
  isBuy: boolean;
  timestamp: string;
  mint: string;
  baseAmount?: number;
  amountUsd?: number;
}

export const SOLD_INTO_S = 30 * 60;
/** Sells stamped a moment before the call still land on its first buyers (post and trade race). */
const SKEW_S = 60;

export function callerExit(
  trades: WalletTrade[],
  callTime: number,
  coin: { copy_peak_multiple?: number | null; max_drop_from_peak_24h?: number | null },
): CallerExit {
  const at = (t: WalletTrade) => Math.floor(new Date(t.timestamp).getTime() / 1000);
  const tr = [...trades].sort((a, b) => at(a) - at(b));
  const buys = tr.filter((t) => t.isBuy && Number(t.baseAmount) > 0);
  const bought = buys.reduce((a, t) => a + Number(t.baseAmount), 0);
  const cost = buys.reduce((a, t) => a + Number(t.amountUsd ?? 0), 0);
  if (!buys.length || bought <= 0) return { act: "no_position", first_buy_s: null, half_out_s: null, sell_vs_buy: null };

  let sold = 0;
  let proceeds = 0;
  let half: WalletTrade | null = null;
  for (const t of tr) {
    if (t.isBuy) continue;
    sold += Number(t.baseAmount ?? 0);
    proceeds += Number(t.amountUsd ?? 0);
    if (sold >= bought / 2) {
      half = t;
      break;
    }
  }
  const first_buy_s = at(buys[0]) - callTime;
  const half_out_s = half ? at(half) - callTime : null;
  const sell_vs_buy = half && sold > 0 && cost > 0 ? proceeds / sold / (cost / bought) : null;
  const profit = sell_vs_buy !== null && sell_vs_buy > 1;

  let act: CallerAct;
  if (half_out_s === null || !profit) act = "rode";
  else if (half_out_s >= -SKEW_S && half_out_s <= SOLD_INTO_S) act = "sold_into";
  else if (
    half_out_s > SOLD_INTO_S &&
    (coin.copy_peak_multiple ?? 0) < SCORING.win.fairWindowMultiple &&
    coin.max_drop_from_peak_24h != null &&
    coin.max_drop_from_peak_24h <= SCORING.dump.maxDrawdownAfterExit
  )
    act = "out_first";
  else act = "took_profit";
  return { act, first_buy_s, half_out_s, sell_vs_buy };
}

/**
 * Did the caller dump on followers? sold_into only. Measured 2026-10-15 on 324 callers / 5,844 timed calls:
 * sold_into alone persists better (split-half 0.75) than sold_into + out_first (0.70), and out_first adds little.
 * out_first stays recorded on the call, unscored.
 */
export const dumpedOnYou = (act: CallerAct) => act === "sold_into";

/**
 * Traders (apes, Fomo): what copying them in AND out did, per coin. Buy when they buy, sell when they sell; what
 * they still hold is marked at the call's 24h price (`mark` = 24h price ÷ entry). USD out plus that mark, over USD
 * in. Null when there are no buys, or most of the bag is still held and there is no mark to value it.
 */
export function tradeCopy(trades: WalletTrade[], mark: number | null): number | null {
  const buys = trades.filter((t) => t.isBuy);
  const bought = buys.reduce((a, t) => a + Number(t.baseAmount ?? 0), 0);
  const cost = buys.reduce((a, t) => a + Number(t.amountUsd ?? 0), 0);
  if (bought <= 0 || cost <= 0) return null;
  const sells = trades.filter((t) => !t.isBuy);
  const sold = Math.min(bought, sells.reduce((a, t) => a + Number(t.baseAmount ?? 0), 0));
  const out = sells.reduce((a, t) => a + Number(t.amountUsd ?? 0), 0);
  const held = (bought - sold) / bought;
  if (held > 0.1 && mark == null) return null;
  return Math.round(((out + held * cost * (mark ?? 0)) / cost) * 1000) / 1000;
}
