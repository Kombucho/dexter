/**
 * THRESHOLD, THEN A KILL SWITCH.
 *
 * Coins are split 60/20/20 by launch time. The threshold is chosen only on the
 * validation slice: the bar that meets the target hit rate with at least `minPicks`
 * picks. It goes forward only if the untouched test slice confirms that hit rate.
 * Live (still shadow): once the last 20 resolved selections (minimum 10) fall
 * below the target, new picks pause. Scoring continues, and a paused coin is
 * still labeled from its own trades so a rug counts and the switch can reopen.
 *
 * Reimplemented from the kill-switch idea in darup67/coin-launch-agent.
 * No source from that project is copied. The bot-wallet cutoffs live in features.ts
 * and are constants, not fit on the test window.
 */

export interface SplitRow {
  mint: string;
  launchT: number;
}

export interface ScoredPick {
  score: number;
  y: 0 | 1;
  /** false = the fixed dump gate rejected it. null = gate unknown, still eligible. */
  gate?: boolean | null;
}

/**
 * Chronological split on signal time. Rows that share a t0 stay in one slice.
 * `gapS` drops anything whose t0 is still inside `gapS` of the previous slice,
 * so a 60-minute label and a 60-minute feature lookback do not cross the cut.
 */
export function splitChronological<T extends { t0: number; mint: string }>(rows: T[], gapS = 0): { train: T[]; val: T[]; test: T[]; dropped: number } {
  const times = [...new Set(rows.map((r) => r.t0))].sort((a, b) => a - b);
  const gap = Math.max(gapS, 1e-9);
  const nTrain = Math.floor(times.length * 0.6);
  const nVal = Math.floor(times.length * 0.2);
  const trainT = times.slice(0, nTrain);
  const trainMax = trainT.length ? trainT[trainT.length - 1] : -Infinity;
  const afterTrain = times.filter((t) => t >= trainMax + gap);
  const valT = afterTrain.slice(0, nVal);
  const valMax = valT.length ? valT[valT.length - 1] : trainMax;
  const testT = times.filter((t) => t >= valMax + gap && !trainT.includes(t) && !valT.includes(t));
  const trainSet = new Set(trainT);
  const valSet = new Set(valT);
  const testSet = new Set(testT);
  const train = rows.filter((r) => trainSet.has(r.t0));
  const val = rows.filter((r) => valSet.has(r.t0));
  const test = rows.filter((r) => testSet.has(r.t0));
  return { train, val, test, dropped: rows.length - train.length - val.length - test.length };
}

export function splitByLaunch<T extends SplitRow>(rows: T[]): { train: T[]; val: T[]; test: T[] } {
  const launch = new Map<string, number>();
  for (const r of rows) {
    const prev = launch.get(r.mint);
    if (prev === undefined || r.launchT < prev) launch.set(r.mint, r.launchT);
  }
  const coins = [...launch.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  const n = coins.length;
  const nTrain = Math.floor(n * 0.6);
  const nVal = Math.floor(n * 0.2);
  const train = new Set(coins.slice(0, nTrain).map(([m]) => m));
  const val = new Set(coins.slice(nTrain, nTrain + nVal).map(([m]) => m));
  return {
    train: rows.filter((r) => train.has(r.mint)),
    val: rows.filter((r) => val.has(r.mint)),
    test: rows.filter((r) => !train.has(r.mint) && !val.has(r.mint)),
  };
}

export interface ThresholdChoice {
  threshold: number;
  picks: number;
  hitRate: number;
}

/**
 * Highest hit rate among thresholds with enough picks that clear the target.
 * Ties go to the threshold with more picks. Validation rows only.
 */
export function selectThreshold(val: ScoredPick[], opts: { targetHit: number; minPicks: number }): ThresholdChoice | null {
  const xs = val.filter((r) => (r.y === 0 || r.y === 1) && r.gate !== false && Number.isFinite(r.score));
  const levels = [...new Set(xs.map((r) => r.score))].sort((a, b) => a - b);
  let best: ThresholdChoice | null = null;
  for (const threshold of levels) {
    const picks = xs.filter((r) => r.score >= threshold);
    if (picks.length < opts.minPicks) continue;
    const hitRate = picks.filter((r) => r.y === 1).length / picks.length;
    if (hitRate + 1e-12 < opts.targetHit) continue;
    if (!best || hitRate > best.hitRate + 1e-12 || (Math.abs(hitRate - best.hitRate) <= 1e-12 && picks.length > best.picks)) {
      best = { threshold, picks: picks.length, hitRate };
    }
  }
  return best;
}

export function confirmThreshold(test: ScoredPick[], threshold: number, opts: { targetHit: number; minPicks: number }): { confirmed: boolean; picks: number; hitRate: number | null } {
  const picks = test.filter((r) => (r.y === 0 || r.y === 1) && r.gate !== false && r.score >= threshold);
  if (picks.length < opts.minPicks) return { confirmed: false, picks: picks.length, hitRate: picks.length ? picks.filter((r) => r.y === 1).length / picks.length : null };
  const hitRate = picks.filter((r) => r.y === 1).length / picks.length;
  return { confirmed: hitRate + 1e-12 >= opts.targetHit, picks: picks.length, hitRate };
}

export interface KillDecision {
  paused: boolean;
  n: number;
  hitRate: number | null;
}

/** `resolvedNewestFirst` is the most recent resolved selections, newest at index 0. */
export function killSwitch(resolvedNewestFirst: { y: 0 | 1 }[], opts: { window?: number; min?: number; targetHit: number }): KillDecision {
  const window = opts.window ?? 20;
  const min = opts.min ?? 10;
  const w = resolvedNewestFirst.slice(0, window);
  if (w.length < min) {
    const hitRate = w.length ? w.filter((r) => r.y === 1).length / w.length : null;
    return { paused: false, n: w.length, hitRate };
  }
  const hitRate = w.filter((r) => r.y === 1).length / w.length;
  return { paused: hitRate + 1e-12 < opts.targetHit, n: w.length, hitRate };
}

export interface ForwardRow {
  t0: number;
  y: 0 | 1 | null;
  /** Cleared the threshold and the fixed gates, before the pause. */
  selected: boolean;
  score: number;
}

export interface ForwardDecision extends ForwardRow {
  paused: boolean;
  /** Selected and the switch was open. Unresolved rows can still be intents. */
  take: boolean;
}

/**
 * Walk in time. The switch reads only selections that already resolved.
 * A paused row keeps its score and, once resolved, still moves the window,
 * so rugs during a pause count and a recovered hit rate reopens picks.
 */
export function applyKillSwitch(rows: ForwardRow[], seedNewestFirst: { y: 0 | 1 }[], opts: { window?: number; min?: number; targetHit: number }): ForwardDecision[] {
  const window = opts.window ?? 20;
  const resolved: { y: 0 | 1; t0: number }[] = seedNewestFirst.map((r, i) => ({ y: r.y, t0: -1 - i }));
  const out: ForwardDecision[] = [];
  const ordered = [...rows].sort((a, b) => a.t0 - b.t0);
  for (const row of ordered) {
    const newest = [...resolved].sort((a, b) => b.t0 - a.t0).map((r) => ({ y: r.y }));
    const sw = killSwitch(newest, { ...opts, window });
    const take = row.selected && !sw.paused;
    out.push({ ...row, paused: sw.paused, take });
    if (row.selected && (row.y === 0 || row.y === 1)) resolved.push({ y: row.y, t0: row.t0 });
  }
  return out;
}
