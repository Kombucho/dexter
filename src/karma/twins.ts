import { readCorpus } from "./corpus";

/**
 * Twin wallets (scripts/twins.ts → seed/twins.json): pairs that buy in the same second at a steady size ratio and sell
 * in the same second, across many callers' calls. Used only to count a pair as one buyer; they say nothing about how a
 * coin will do, so they never touch a grade or a verdict.
 */
export interface TwinPair { a: string; b: string; together: number; callers: number; ratio: number; same_sell: number; both_sold: number }

let _p: TwinPair[] | null | undefined;
function twinPairs(): TwinPair[] {
  if (_p === undefined) {
    try {
      _p = (JSON.parse(readCorpus("seed", "twins.json")) as { pairs: TwinPair[] }).pairs;
    } catch {
      _p = null;
    }
  }
  return _p ?? [];
}

/** How many separate buyers these wallets are once twins count as one, and the twin pairs found among them. */
export function twinVoices(wallets: Iterable<string>): { voices: number; pairs: TwinPair[] } {
  const set = new Set(wallets);
  const pairs = twinPairs().filter((p) => set.has(p.a) && set.has(p.b));
  // Pairs can chain (A-B, B-C is one operator): union-find over the wallets they join.
  const root = new Map<string, string>();
  const find = (w: string): string => {
    const r = root.get(w) ?? w;
    if (r === w) return w;
    const top = find(r);
    root.set(w, top);
    return top;
  };
  let merged = 0;
  for (const p of pairs) {
    const ra = find(p.a), rb = find(p.b);
    if (ra !== rb) { root.set(ra, rb); merged++; }
  }
  return { voices: set.size - merged, pairs };
}
