/**
 * The coin's clock, in rungs that widen with age: hourly to 6h, every 6h to a day, daily to a week, weekly to a
 * month. Minute one and hour one are different coins; by day three an hour is noise. Pure, shared by the
 * snapshot store (which keeps the snapshot nearest each rung) and the timeline (which reads one row per rung).
 */
const H = 3600;
const D = 86400;

export interface Rung {
  /** Seconds after launch. */
  at: number;
  label: string;
  /** How far a snapshot may sit from the rung and still stand for it. */
  tolerance: number;
}

export const RUNGS: Rung[] = [
  ...[1, 2, 3, 4, 5, 6].map((h) => ({ at: h * H, label: `${h}h`, tolerance: 0.5 * H })),
  ...[12, 18, 24].map((h) => ({ at: h * H, label: h === 24 ? "1d" : `${h}h`, tolerance: 3 * H })),
  ...[2, 3, 4, 5, 6, 7].map((d) => ({ at: d * D, label: `${d}d`, tolerance: 12 * H })),
  ...[14, 21, 30].map((d) => ({ at: d * D, label: d === 30 ? "30d" : `${d / 7}w`, tolerance: 3.5 * D })),
];

/** The item nearest each rung (within its tolerance), by rung index. `t` in unix seconds. */
export function nearestPerRung<T extends { t: number }>(items: T[], launchT: number): Array<T | null> {
  return RUNGS.map((r) => {
    let best: T | null = null;
    for (const x of items) {
      const off = Math.abs(x.t - (launchT + r.at));
      if (off <= r.tolerance && (!best || off < Math.abs(best.t - (launchT + r.at)))) best = x;
    }
    return best;
  });
}
