import type { KV } from "../cache";
import { MINUTE_1, getCandles } from "../sources/geckoterminal";

/**
 * The call's first hour, minute by minute: price over the call price from 10 min before the call to 60 min after
 * (71 points). Selling into followers is decided in this hour, so this is what the call timeline draws.
 * Minute closes from GeckoTerminal 1m candles; a minute with no trade carries the last close forward, minutes
 * before the first trade in view are null. One request per call; a settled window never changes, so it's cached.
 */
export const PATH_FROM = -600;
export const PATH_TO = 3600;

export async function firstHourPath(pool: string, mint: string, callTime: number, entry: number, cache: KV): Promise<Array<number | null> | null> {
  if (!(entry > 0)) return null;
  const cs = await getCandles(pool, mint, MINUTE_1, callTime + PATH_FROM - 60, callTime + PATH_TO + 60, cache, 1);
  if (!cs.length) return null;
  const out: Array<number | null> = [];
  let last: number | null = null;
  let i = 0;
  for (let s = PATH_FROM; s <= PATH_TO; s += 60) {
    const t = callTime + s;
    while (i < cs.length && cs[i].t <= t) last = cs[i++].c;
    out.push(last === null ? null : Math.round((last / entry) * 1e4) / 1e4);
  }
  return out.some((v) => v !== null) ? out : null;
}
