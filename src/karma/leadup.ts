import type { CoinTrade } from "./side-wallets";

/**
 * The lead-up to a call, reasoned in rounds. Each round reads only the conclusions of the round below and every
 * conclusion names its premises, so any claim walks back to the calls (and their trades) that produced it.
 *
 *   round 0  observe   one call → 15 moments of 2 minutes before the caller's own buy: who traded, how much,
 *                      the price. Plus the conditions (price move, volume ramp, buy share) and who came WITH the
 *                      caller (bought within seconds of their buy: copy-trade bots).
 *   round 1  deduce    per caller, from observations: "wallet W precedes caller C" and "W follows C", kept only
 *                      when chance can't explain them (Poisson tail against W's rate before OTHER callers' calls,
 *                      Bonferroni over every wallet tested for that caller).
 *   round 2  induce    from deductions: peer groups (wallets that precede the same caller on the same calls),
 *                      scouts (one wallet that precedes several callers), and conditions (what the lead-up looked
 *                      like before winning calls against losing ones, before good callers against bad).
 *
 * Pure: no fetching here. scripts/lead-up.ts feeds it trades and candles and writes what it concludes.
 */

export const MOMENTS = 15;
export const LEAD_S = 30 * 60;
export const MOMENT_S = LEAD_S / MOMENTS;
/** Bought within this many seconds after the caller's own buy: came with the caller, not before. */
export const FOLLOW_S = 10;
/** The hunt fetched windows newest-first, capped at 10 pages of 100: a full window lost its oldest moments. */
export const WINDOW_CAP = 1000;
export const MIN_CALLS = 3;
export const ALPHA = 0.05;

export type Outcome = "WIN" | "LOSS" | "RUG" | "DUMP" | "NEUTRAL" | string;
export const isBad = (o: Outcome) => o === "LOSS" || o === "RUG" || o === "DUMP";

export interface Conclusion {
  id: string;
  round: 0 | 1 | 2;
  kind: "call" | "precedes" | "follows" | "peer_group" | "scout" | "condition";
  /** Plain sentence, the claim as a reader would check it. */
  claim: string;
  stats: Record<string, number | string | boolean | null>;
  /** Ids of the conclusions (or for round 0, the trades) this one rests on. */
  premises: string[];
}

export interface Moment { buys: number; sells: number; sol_in: number; sol_out: number; wallets: string[] }
export interface Conditions {
  /** USD price change over the 30 minutes, and over the last 6, to the ape. Null without candles. */
  move_30m: number | null;
  move_6m: number | null;
  /** Volume in the last 5 moments against the 10 before (per moment). Null unless all 15 are covered. */
  ramp: number | null;
  /** SOL bought over SOL traded in the lead-up. */
  buy_share: number | null;
  /** Distinct wallets that traded in the lead-up. */
  wallets: number;
}
export interface CallObs {
  id: string;
  caller: string;
  grade: string | null;
  mint: string;
  symbol: string | null;
  ape: number;
  own_buy: boolean;
  outcome: Outcome;
  /** Null where the window doesn't reach (capped). */
  moments: Array<Moment | null>;
  who: Record<string, { m: number[]; side: "buy" | "sell" | "both"; sol: number; sig: string }>;
  followers: Record<string, string>;
  /** Lead-up wallets' trades in the 15 minutes after the call (null: that window wasn't read). */
  exits: Record<string, { sold: number; bought: number; sig: string | null }> | null;
  cond: Conditions;
}

/** Round 0: one call's lead-up from its trades, and optionally 1-minute USD closes ([t, close], oldest first). */
export function observe(
  call: { caller: string; grade: string | null; mint: string; symbol: string | null; at: number; outcome: Outcome },
  trades: CoinTrade[],
  closes: Array<[number, number]> | null,
  after: CoinTrade[] | null = null,
): CallObs {
  const asc = [...trades].sort((a, b) => a.at - b.at);
  // The ape is the caller's own first buy when the window shows it (median 46s before the posted call), else the call.
  const ownBuy = asc.find((x) => x.wallet === call.caller && x.buy)?.at ?? null;
  const ape = ownBuy ?? call.at;
  const start = ape - LEAD_S;
  const covered = trades.length >= WINDOW_CAP ? asc[0].at : call.at - LEAD_S;
  const moments: Array<Moment | null> = Array.from({ length: MOMENTS }, (_, i) =>
    start + (i + 1) * MOMENT_S <= covered ? null : { buys: 0, sells: 0, sol_in: 0, sol_out: 0, wallets: [] },
  );
  const who: CallObs["who"] = {};
  const followers: CallObs["followers"] = {};
  for (const x of asc) {
    if (x.wallet === call.caller) continue;
    if (x.at >= ape) {
      if (ownBuy !== null && x.buy && x.at - ape <= FOLLOW_S && !followers[x.wallet]) followers[x.wallet] = x.sig;
      continue;
    }
    const i = Math.min(MOMENTS - 1, Math.max(0, Math.floor((x.at - start) / MOMENT_S)));
    const m = moments[i];
    if (!m) continue;
    if (x.buy) { m.buys++; m.sol_in += x.sol; } else { m.sells++; m.sol_out += x.sol; }
    if (!m.wallets.includes(x.wallet)) m.wallets.push(x.wallet);
    const w = (who[x.wallet] ??= { m: [], side: x.buy ? "buy" : "sell", sol: 0, sig: x.sig });
    if (!w.m.includes(i + 1)) w.m.push(i + 1);
    if ((w.side === "buy") !== x.buy) w.side = "both";
    w.sol += x.sol;
  }
  // After the ape (to 15 minutes past the call): did the lead-up wallets sell into it, or hold?
  const exits: CallObs["exits"] = after ? {} : null;
  if (exits) for (const x of after!) {
    if (!who[x.wallet] || x.wallet === call.caller) continue;
    const e = (exits[x.wallet] ??= { sold: 0, bought: 0, sig: null });
    if (x.buy) e.bought += x.sol;
    else { e.sold += x.sol; e.sig ??= x.sig; }
  }
  const vol = moments.map((m) => (m ? m.sol_in + m.sol_out : null));
  const sum = (xs: Array<number | null>) => xs.reduce<number>((a, b) => a + (b ?? 0), 0);
  const early = sum(vol.slice(0, 10)) / 10;
  const solIn = moments.reduce((a, m) => a + (m?.sol_in ?? 0), 0);
  const solOut = moments.reduce((a, m) => a + (m?.sol_out ?? 0), 0);
  const closeAt = (t: number) => {
    let c: number | null = null;
    for (const [ct, v] of closes ?? []) if (ct + 60 <= t) c = v;
    return c;
  };
  const move = (from: number) => {
    const a = closeAt(from), b = closeAt(ape);
    return a && b ? b / a - 1 : null;
  };
  return {
    id: `call:${call.caller}:${call.mint}`,
    caller: call.caller,
    grade: call.grade,
    mint: call.mint,
    symbol: call.symbol,
    ape,
    own_buy: ownBuy !== null,
    outcome: call.outcome,
    moments,
    who,
    followers,
    exits,
    cond: {
      move_30m: closes ? move(start) : null,
      move_6m: closes ? move(ape - 3 * MOMENT_S) : null,
      ramp: vol.every((v) => v !== null) && early ? sum(vol.slice(10)) / 5 / early : null,
      buy_share: solIn + solOut ? solIn / (solIn + solOut) : null,
      wallets: Object.keys(who).length,
    },
  };
}

/** P(X ≥ k) for X ~ Poisson(λ). */
export function poissonTail(k: number, lambda: number): number {
  if (k <= 0) return 1;
  let term = Math.exp(-lambda), cdf = term;
  for (let i = 1; i < k; i++) { term *= lambda / i; cdf += term; }
  return Math.max(0, 1 - cdf);
}

/**
 * Round 1: per caller, the wallets chance can't explain. For each wallet W in caller C's lead-ups: k = C's calls
 * W was in, n = C's calls, base rate = (W's lead-ups at other callers + 1) / (other callers' calls + 1). Kept when
 * P(≥k by chance) < ALPHA / (wallets tested for C). Same test for followers, against W's follower rate elsewhere.
 */
export function deduce(obs: CallObs[]): Conclusion[] {
  const total = obs.length;
  const byCaller = new Map<string, CallObs[]>();
  for (const o of obs) byCaller.set(o.caller, [...(byCaller.get(o.caller) ?? []), o]);
  const out: Conclusion[] = [];
  for (const [kind, pick] of [["precedes", (o: CallObs) => Object.keys(o.who)], ["follows", (o: CallObs) => Object.keys(o.followers)]] as const) {
    const count = new Map<string, Map<string, string[]>>(); // wallet → caller → call ids
    for (const o of obs) for (const w of pick(o)) {
      const m = count.get(w) ?? new Map<string, string[]>();
      m.set(o.caller, [...(m.get(o.caller) ?? []), o.id]);
      count.set(w, m);
    }
    // Crowd size: a caller who apes busier coins meets more of every wallet. Chance scales with how many wallets
    // were in the lead-up, so the base rate is per wallet present, not per call.
    const crowd = (o: CallObs) => Math.max(pick(o).length, 1);
    const crowdAll = obs.reduce((a, o) => a + crowd(o), 0);
    for (const [caller, cs] of byCaller) {
      const n = cs.length;
      const others = total - n;
      const crowdMine = cs.reduce((a, o) => a + crowd(o), 0);
      const crowdOthers = crowdAll - crowdMine;
      const wallets = new Set(cs.flatMap(pick));
      const bar = ALPHA / Math.max(wallets.size, 1);
      for (const w of wallets) {
        const per = count.get(w)!;
        const ids = per.get(caller) ?? [];
        const k = ids.length;
        if (k < MIN_CALLS) continue;
        const elsewhere = [...per].reduce((a, [c, v]) => a + (c === caller ? 0 : v.length), 0);
        const lambda = Math.min(n, ((elsewhere + 1) / (crowdOthers + 1)) * crowdMine);
        const rate = lambda / n;
        const p = poissonTail(k, lambda);
        if (p >= bar) continue;
        const mine = cs.filter((o) => ids.includes(o.id));
        const moments = kind === "precedes" ? mine.flatMap((o) => o.who[w].m).sort((a, b) => a - b) : [];
        out.push({
          id: `${kind}:${w}:${caller}`,
          round: 1,
          kind,
          claim: `${short(w)} ${kind === "precedes" ? "trades in the 30 minutes before" : "buys within seconds of"} ${short(caller)} on ${k} of ${n} calls (${elsewhere} times before ${others} other callers' calls)`,
          stats: {
            wallet: w,
            caller,
            k,
            n,
            elsewhere,
            ratio: Math.round((k / n / rate) * 10) / 10,
            p,
            moment: moments.length ? moments[moments.length >> 1] : null,
            side: kind === "precedes" ? [...new Set(mine.map((o) => o.who[w].side))].join("/") : "buy",
            sol: kind === "precedes" ? Math.round(mine.reduce((a, o) => a + o.who[w].sol, 0) * 10) / 10 : null,
            ...(kind === "precedes" ? roleStats(w, mine) : {}),
            wins: mine.filter((o) => o.outcome === "WIN").length,
            bad: mine.filter((o) => isBad(o.outcome)).length,
          },
          premises: ids,
        });
      }
    }
  }
  return out;
}

/**
 * What a wallet does around the ape, over the calls where we can see both sides: bought before and sold after
 * (front-ran it), bought before and held (the caller followed it in, or it's simply early), or sold before.
 */
function roleStats(w: string, calls: CallObs[]) {
  const seen = calls.filter((o) => o.exits);
  const boughtBefore = seen.filter((o) => o.who[w].side !== "sell");
  const soldAfter = boughtBefore.filter((o) => (o.exits![w]?.sold ?? 0) > 0);
  const soldBefore = seen.filter((o) => o.who[w].side === "sell");
  const n = seen.length;
  const role = n < MIN_CALLS ? "unread" : soldAfter.length / n >= 0.5 ? "front_runner" : (boughtBefore.length - soldAfter.length) / n >= 0.5 ? "early_holder" : soldBefore.length / n >= 0.5 ? "seller" : "two_way";
  return { role, both_sides: n, bought_then_sold: soldAfter.length, bought_then_held: boughtBefore.length - soldAfter.length, sold_before: soldBefore.length };
}

const FEATURES: Array<keyof Conditions> = ["move_30m", "move_6m", "ramp", "buy_share", "wallets"];

/** Mann-Whitney: AUC = P(a random A > a random B), and a two-sided p by the normal approximation. */
export function mannWhitney(a: number[], b: number[]): { auc: number; p: number } | null {
  if (a.length < 10 || b.length < 10) return null;
  const all = [...a.map((v) => ({ v, g: 0 })), ...b.map((v) => ({ v, g: 1 }))].sort((x, y) => x.v - y.v);
  const ranks = new Array(all.length);
  for (let i = 0; i < all.length; ) {
    let j = i;
    while (j + 1 < all.length && all[j + 1].v === all[i].v) j++;
    for (let r = i; r <= j; r++) ranks[r] = (i + j) / 2 + 1;
    i = j + 1;
  }
  const ra = all.reduce((s, x, i) => s + (x.g === 0 ? ranks[i] : 0), 0);
  const n1 = a.length, n2 = b.length;
  const u = ra - (n1 * (n1 + 1)) / 2;
  const z = (u - (n1 * n2) / 2) / Math.sqrt((n1 * n2 * (n1 + n2 + 1)) / 12);
  const p = 2 * (1 - normCdf(Math.abs(z)));
  return { auc: u / (n1 * n2), p };
}
function normCdf(z: number) {
  const t = 1 / (1 + 0.2316419 * z);
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  return 1 - d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
}

/**
 * Round 2: patterns across round-1 claims (and, for conditions, across observations).
 *   peer group  precedes-claims on one caller whose call sets overlap (Jaccard ≥ 0.5): they arrive together.
 *   scout       one wallet with precedes-claims on 2+ callers: it sits upstream of several of them.
 *   condition   a lead-up feature that separates WIN from LOSS/RUG/DUMP calls, or A/B callers from D/F, past
 *               ALPHA / (features × contrasts).
 */
export function induce(obs: CallObs[], deductions: Conclusion[]): Conclusion[] {
  const out: Conclusion[] = [];
  const precedes = deductions.filter((d) => d.kind === "precedes");

  const byCaller = new Map<string, Conclusion[]>();
  for (const d of precedes) byCaller.set(String(d.stats.caller), [...(byCaller.get(String(d.stats.caller)) ?? []), d]);
  for (const [caller, ds] of byCaller) {
    const sets = ds.map((d) => new Set(d.premises));
    const parent = ds.map((_, i) => i);
    const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < ds.length; i++) for (let j = i + 1; j < ds.length; j++) {
      const inter = [...sets[i]].filter((x) => sets[j].has(x)).length;
      if (inter / (sets[i].size + sets[j].size - inter) >= 0.5) parent[find(i)] = find(j);
    }
    const groups = new Map<number, Conclusion[]>();
    ds.forEach((d, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), d]));
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      const calls = new Set(g.flatMap((d) => d.premises));
      const together = [...calls].filter((c) => g.filter((d) => d.premises.includes(c)).length >= 2).length;
      out.push({
        id: `peer_group:${caller}:${String(g[0].stats.wallet).slice(0, 8)}`,
        round: 2,
        kind: "peer_group",
        claim: `${g.length} wallets arrive together before ${short(caller)}: 2+ of them on ${together} of the same calls`,
        stats: { caller, size: g.length, calls: calls.size, together, role: majority(g.map((d) => String(d.stats.role))), wallets: g.map((d) => String(d.stats.wallet)).join(",") },
        premises: g.map((d) => d.id),
      });
    }
  }

  const byWallet = new Map<string, Conclusion[]>();
  for (const d of precedes) byWallet.set(String(d.stats.wallet), [...(byWallet.get(String(d.stats.wallet)) ?? []), d]);
  for (const [w, ds] of byWallet) {
    if (ds.length < 2) continue;
    out.push({
      id: `scout:${w}`,
      round: 2,
      kind: "scout",
      claim: `${short(w)} trades before ${ds.length} different callers' calls, more than chance for each`,
      stats: { wallet: w, callers: ds.length, calls: ds.reduce((a, d) => a + Number(d.stats.k), 0) },
      premises: ds.map((d) => d.id),
    });
  }

  // Peer conditions: with one of the caller's own round-1 wallets of a role in the lead-up, does the call end worse
  // than the same callers' calls without one? Presence comes from round 1, the outcome never fed it.
  const roles = [...new Set(precedes.map((d) => String(d.stats.role)))].filter((r) => r !== "unread");
  for (const role of roles) {
    const withRole = new Set(precedes.filter((d) => d.stats.role === role).flatMap((d) => d.premises));
    const callers = new Set(precedes.filter((d) => d.stats.role === role).map((d) => String(d.stats.caller)));
    const pool = obs.filter((o) => callers.has(o.caller) && (o.outcome === "WIN" || isBad(o.outcome)));
    const A = pool.filter((o) => withRole.has(o.id)), B = pool.filter((o) => !withRole.has(o.id));
    if (A.length < 5 || B.length < 5) continue;
    const pa = A.filter((o) => isBad(o.outcome)).length / A.length, pb = B.filter((o) => isBad(o.outcome)).length / B.length;
    const pp = (pa * A.length + pb * B.length) / (A.length + B.length);
    const z = (pa - pb) / Math.sqrt(pp * (1 - pp) * (1 / A.length + 1 / B.length) || 1);
    const p = 2 * (1 - normCdf(Math.abs(z)));
    out.push({
      id: `condition:peer:${role}`,
      round: 2,
      kind: "condition",
      claim: `with a ${role.replace("_", "-")} in the lead-up, ${Math.round(pa * 100)}% of calls ended LOSS/RUG/DUMP against ${Math.round(pb * 100)}% for the same callers without one`,
      stats: { contrast: `${role} present vs absent`, feature: "bad_share", a: pa, b: pb, n_a: A.length, n_b: B.length, auc: null, p, holds: p < ALPHA / roles.length },
      premises: [...precedes.filter((d) => d.stats.role === role).map((d) => d.id)],
    });
  }

  const contrasts: Array<[string, (o: CallObs) => boolean, (o: CallObs) => boolean]> = [
    ["WIN vs LOSS/RUG/DUMP", (o) => o.outcome === "WIN", (o) => isBad(o.outcome)],
    ["A/B callers vs D/F callers", (o) => o.grade === "A" || o.grade === "B", (o) => o.grade === "D" || o.grade === "F"],
  ];
  const bar = ALPHA / (FEATURES.length * contrasts.length);
  for (const [name, isA, isB] of contrasts) {
    for (const f of FEATURES) {
      const val = (o: CallObs) => o.cond[f];
      const A = obs.filter(isA).map(val).filter((v): v is number => v !== null && Number.isFinite(v));
      const B = obs.filter(isB).map(val).filter((v): v is number => v !== null && Number.isFinite(v));
      const t = mannWhitney(A, B);
      if (!t) continue;
      out.push({
        id: `condition:${name}:${f}`,
        round: 2,
        kind: "condition",
        claim: `${f}: ${name.split(" vs ")[0]} median ${fmt(median(A))} against ${fmt(median(B))} (AUC ${t.auc.toFixed(2)})`,
        stats: { contrast: name, feature: f, a: median(A), b: median(B), n_a: A.length, n_b: B.length, auc: t.auc, p: t.p, holds: t.p < bar },
        premises: obs.filter((o) => (isA(o) || isB(o)) && val(o) !== null).map((o) => o.id),
      });
    }
  }
  return out;
}

const majority = (xs: string[]) => {
  const c = new Map<string, number>();
  for (const x of xs) c.set(x, (c.get(x) ?? 0) + 1);
  return [...c].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : null;
};
const fmt = (x: number | null) => (x === null ? "–" : Math.abs(x) < 10 ? x.toFixed(2) : String(Math.round(x)));
const short = (w: string) => `${w.slice(0, 4)}…${w.slice(-4)}`;
