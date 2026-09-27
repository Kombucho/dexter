/**
 * Exits: where Dexter takes profit and where it stops out. Pedro's floors are hard minimums:
 * TP1 ≥ +25%, TP2 ≥ +55%, stop never deeper than −35%.
 *
 * The honest maths first (martingale / gambler's ruin). With no edge, price is a fair game in dollars, so the
 * chance of reaching +a before −b is b / (a + b), and every bracket's expected P&L is exactly zero:
 *   TP +25 / SL −35 → 58.3% wins, EV 0.   TP +55 / SL −35 → 38.9%, EV 0.
 *   Half at +25, half at +55, stop to breakeven after TP1 → TP1 58.3%, then TP2 45.5% (0.25/0.55), EV ≈ 0.
 * Levels don't create edge; they set the win rate the SIGNAL must deliver. With round-trip cost c:
 *   break-even P(TP first) = (b + c) / (a + b)   → 25/35 with 3% costs needs 63.3%.
 *
 * Placement (Kakushadze & Serur, 151 Trading Strategies, §3.14-3.15): the accumulation zone IS a Donchian
 * channel (ceiling = zone high, floor = zone low). Stop just under the floor when the floor is within 35%,
 * else −35%. Targets snap UP to the nearest resistance at/above each floor (pivot R = 2C − L with
 * C = (H+L+Close)/3, or any supplied level), never below the floors.
 */
export const FLOORS = { tp1: 0.25, tp2: 0.55, maxStop: 0.35 };
export const STOP_BUFFER = 0.03; // below the channel floor, so a wick to the floor doesn't stop us out

export interface ExitPlan {
  entry: number;
  tp1: number;
  tp2: number;
  sl: number;
  /** Fraction closed at TP1; the rest rides to TP2 with the stop moved to entry. */
  scale: number;
  why: { tp1: string; tp2: string; sl: string };
}

export function pivotLevels(high: number, low: number, close: number) {
  const c = (high + low + close) / 3;
  return { c, r: 2 * c - low, s: 2 * c - high };
}

export function planExits(p: { entry: number; zoneHigh: number; zoneLow: number; zoneClose: number; resistances?: number[] }): ExitPlan {
  const { entry } = p;
  const floorStop = p.zoneLow * (1 - STOP_BUFFER);
  const depth = 1 - floorStop / entry;
  const useFloor = depth > 0.05 && depth <= FLOORS.maxStop;
  const sl = useFloor ? floorStop : entry * (1 - FLOORS.maxStop);
  const piv = pivotLevels(p.zoneHigh, p.zoneLow, p.zoneClose);
  const res = [...(p.resistances ?? []), piv.r].filter((x) => x > entry).sort((a, b) => a - b);
  const snap = (min: number) => res.find((x) => x >= entry * (1 + min));
  const t1 = snap(FLOORS.tp1);
  const tp1 = t1 ?? entry * (1 + FLOORS.tp1);
  const t2 = res.find((x) => x >= Math.max(tp1 * 1.1, entry * (1 + FLOORS.tp2)));
  const tp2 = t2 ?? entry * (1 + FLOORS.tp2);
  return {
    entry,
    tp1,
    tp2,
    sl,
    scale: 0.5,
    why: {
      tp1: t1 ? `resistance at +${((t1 / entry - 1) * 100).toFixed(0)}%` : "floor +25%",
      tp2: t2 ? `resistance at +${((t2 / entry - 1) * 100).toFixed(0)}%` : "floor +55%",
      sl: useFloor ? `under channel floor (−${(depth * 100).toFixed(0)}%)` : "cap −35%",
    },
  };
}

/** No-edge (martingale) odds and the break-even win rate the signal has to beat, with round-trip cost c. */
export function noEdge(plan: ExitPlan, c = 0.03) {
  const a1 = plan.tp1 / plan.entry - 1;
  const a2 = plan.tp2 / plan.entry - 1;
  const b = 1 - plan.sl / plan.entry;
  const pTp1 = b / (a1 + b);
  const pTp2After = (plan.tp1 - plan.entry) / (plan.tp2 - plan.entry); // from TP1, stop at entry
  return { pTp1, pTp2After, breakevenTp1: (b + c) / (a1 + b), a1, a2, b };
}

export interface Candle {
  t: number;
  h: number;
  l: number;
  c: number;
}

/**
 * Walk real candles after entry. Conservative fills: a stop fills at min(stop, candle low) because on-chain
 * stops are bot market sells into a dumping pool; if a candle spans both a stop and a target, the stop wins.
 * Returns the realised P&L fraction (before costs) and what happened.
 */
export function simulate(plan: ExitPlan, after: Candle[]): { pnl: number; outcome: string; hours: number | null } {
  let stop = plan.sl;
  let open = 1;
  let pnl = 0;
  let hitTp1 = false;
  const t0 = after[0]?.t ?? 0;
  for (const k of after) {
    if (k.l <= stop) {
      const fill = Math.min(stop, k.l);
      pnl += open * (fill / plan.entry - 1);
      return { pnl, outcome: hitTp1 ? "tp1_then_stop" : "stop", hours: (k.t - t0) / 3600 };
    }
    if (!hitTp1 && k.h >= plan.tp1) {
      hitTp1 = true;
      pnl += plan.scale * (plan.tp1 / plan.entry - 1);
      open -= plan.scale;
      stop = plan.entry; // breakeven on the runner
    }
    if (hitTp1 && k.h >= plan.tp2) {
      pnl += open * (plan.tp2 / plan.entry - 1);
      return { pnl, outcome: "tp2", hours: (k.t - t0) / 3600 };
    }
  }
  const last = after.at(-1)?.c ?? plan.entry;
  pnl += open * (last / plan.entry - 1);
  return { pnl, outcome: hitTp1 ? "tp1_open" : "open", hours: null };
}
