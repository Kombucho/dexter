import { shortWallet } from "../grade-ui";
import { hadTwoXShot, isBadForFollower, launchBase, launchPattern, isCallerLoss, isDumped, isQuiet, isRugged, isTraderRecord, scoredTrust } from "../engine/rules";
import { DEV_PRIORS, TRUST_PRIORS, TRUST_TRADER, TRUST_V5 } from "../scoring.config";
import type { Grade } from "../types";
import type { TokenReceipt, Trust } from "../data";

/**
 * The v2 card, as data. The page, the SVG share route and the OG image all render this same object,
 * so a grade, a count and a label cannot drift between them. Nothing in here is example data:
 * every number is taken from a trust block, a dev report, or a stored coin scan.
 *
 * Tier tags are neutral on purpose. "CURSED" is not a grade we ship.
 */

export type CardAccent = "good" | "warn";

export interface CardCell {
  /** Colour key. See V2Card / cardSvg. */
  tone: string;
  /** Short text drawn on a wide cell, e.g. a bundle percent. */
  label?: string;
  /** Second line under a wide cell, e.g. the ticker. */
  caption?: string;
  title?: string;
}

export interface CardBar {
  label: string;
  /** Already formatted, e.g. "0 of 23". */
  countLabel: string;
  /** Fill, 0–1. */
  fill: number;
  /** White tick position, 0–1. Null when this bar has no norm line. */
  tick: number | null;
  tickLabel: string;
  note?: string;
}

export interface CardView {
  kind: "caller" | "dev" | "coin";
  accent: CardAccent;
  tier: string;
  kicker: string;
  hero: string;
  phrase: string;
  score: string;
  name: string;
  sub: string;
  cardLabel: string;
  frame: string;
  tapeTitle: string;
  tapeNote: string;
  cells: CardCell[];
  /** Shown instead of a grid when there is nothing real to draw. */
  emptyTape?: string;
  legend: { tone: string; label: string }[];
  bars: CardBar[];
  lines: string[];
  quote: string;
  /** Caller cards only: the settled counts behind the bars, for share text in plain words. */
  counts?: CallerCounts;
}

/** Settled record behind a caller card. Tones are exclusive (one per call, as the squares); returns are medians. */
export interface CallerCounts {
  n: number;
  dumps: number;
  rugs: number;
  losses: number;
  wins: number;
  tones: { dump: number; rug: number; win: number; loss: number; quiet: number; flat: number };
  /** v5 money axis: calls that cost the follower or went nowhere; and how many of them went quiet. */
  bads: number;
  quiet: number;
  /** Median 24h return for a follower who bought on the call. */
  typicalReturn: number | null;
  /** Median return had they sold at the very top after buying. */
  topReturn: number | null;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const v = [...xs].sort((a, b) => a - b);
  const h = v.length >> 1;
  return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2;
};

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/**
 * Neutral tier for a caller grade. Never "CURSED".
 * These words belong to caller cards only. Coin verdicts and dev states have their own labels.
 */
export const CALLER_TIER: Record<Grade, string> = {
  S: "TOP TIER",
  A: "STRONG",
  B: "FAIR",
  C: "MIXED",
  D: "HEAVY",
  F: "HEAVY",
};

/** Dev-card corner labels. None of these are caller grades or coin verdicts. */
export const DEV_TIERS = {
  platform: "PLATFORM",
  repeat: "REPEAT LAUNCHES",
  factory: "LAUNCH FACTORY",
  service: "LAUNCH SERVICE",
  first: "FIRST LAUNCH",
  ships: "SHIPS",
  mixed: "MIXED SHIPPER",
  /** Pump returned no launch list. Not a shipping grade. */
  noList: "NO LAUNCH LIST",
} as const;

export type CallerTone = "dump" | "rug" | "win" | "loss" | "quiet" | "flat" | "pending";

const TONE_ORDER: CallerTone[] = ["dump", "rug", "win", "loss", "quiet", "flat", "pending"];

/** Trader squares: the same tones, read as what copying them in and out did. */
const TRADER_TONE_WORD: Record<CallerTone, string> = {
  dump: "flipped into copiers",
  rug: "rugged",
  win: "copy made 1.5×+",
  loss: "copy lost",
  quiet: "went quiet",
  flat: "copy made a little",
  pending: "pending",
};

const TONE_WORD: Record<CallerTone, string> = {
  dump: "sold into you",
  rug: "rugged",
  win: "hit 2×",
  loss: "lost",
  quiet: "went quiet",
  flat: "held",
  pending: "pending",
};

/**
 * One square per call. Dump and rug use the same predicates as the receipts and as
 * applyTrust (`isDumped`, `isRugged`). A 2× is a settled WIN only — a peak on a call that
 * has not closed is not a win. A scored loss is not "held". Anything without a settled
 * label is pending, never held.
 */
export function callerTone(t: Pick<TokenReceipt, "status" | "label" | "dumped" | "rugged" | "max_drop_from_peak_24h" | "copy_peak_multiple" | "price_1h" | "price_24h" | "trade_copy" | "caller_exit">): CallerTone {
  if (t.status !== "scored") return "pending";
  // A trader's coin: what copying them in and out did. Flipped into copiers first, then the copy result.
  if (t.trade_copy != null) {
    if (t.caller_exit?.act === "sold_into") return "dump";
    return t.trade_copy >= TRUST_TRADER.winMultiple ? "win" : t.trade_copy < 1 ? "loss" : "flat";
  }
  if (isDumped(t)) return "dump";
  if (isRugged(t)) return "rug";
  // A settled WIN is the scorer's 2×. A loss stays a loss even if the price spiked.
  // No label at all is missing data, not a hold.
  if (t.label === "WIN") return "win";
  if (t.label === "LOSS") return "loss";
  // Nobody traded after the call: a miss, not a hold (engine/rules isQuiet).
  if (t.label === "NEUTRAL") return isQuiet(t) ? "quiet" : "flat";
  return "pending";
}

/** One row per mint, settled copy winning, else the earliest. Same rule as applyTrust. */
function onePerMint(tokens: TokenReceipt[]): TokenReceipt[] {
  const m = new Map<string, TokenReceipt>();
  for (const t of tokens) {
    const prev = m.get(t.mint);
    if (!prev) {
      m.set(t.mint, t);
      continue;
    }
    const prevScored = prev.status === "scored";
    const nextScored = t.status === "scored";
    if (nextScored && !prevScored) m.set(t.mint, t);
    else if (nextScored === prevScored && (t.entry_time ?? 0) < (prev.entry_time ?? 0)) m.set(t.mint, t);
  }
  return [...m.values()];
}

/** Every call, including ones that have not settled. Grouped so the legend can count them. */
export function callerOutcomes(tokens: TokenReceipt[]): CallerTone[] {
  const rows = onePerMint(tokens);
  const counts: Record<CallerTone, number> = { dump: 0, rug: 0, win: 0, loss: 0, quiet: 0, flat: 0, pending: 0 };
  for (const t of rows) counts[callerTone(t)]++;
  const cells: CallerTone[] = [];
  for (const tone of TONE_ORDER) for (let i = 0; i < counts[tone]; i++) cells.push(tone);
  return cells;
}

export function callerTape(tokens: TokenReceipt[]): CallerTone[] {
  return callerOutcomes(tokens);
}

/** "about 1 in 5" from a measured base rate. Never a stand-in for this caller's own count. */
/** "about 3 in 4" for common rates, where "1 in N" stops reading well. */
export function aboutShare(p: number): string {
  if (p < 0.5) return aboutOneIn(p);
  return `about ${Math.round(p * 4)} in 4`;
}

export function aboutOneIn(p: number): string {
  if (!Number.isFinite(p) || p <= 0) return "uncommon";
  // Above half, "1 in N" stops reading: 82% is "about 4 in 5", not "about 1 in 2".
  if (p > 0.55) return `about ${Math.round(p * 5)} in 5`;
  return `about 1 in ${Math.max(2, Math.round(1 / p))}`;
}

function signedPct(x: number): string {
  const n = Math.round(x * 100);
  if (n === 0) return "0%";
  return `${n > 0 ? "+" : "−"}${Math.abs(n)}%`;
}

function sampleWord(confidence: string): string {
  if (confidence === "high") return "a solid sample";
  if (confidence === "low") return "a thin sample";
  return "a decent sample";
}

function unitWord(n: number, unit: string): string {
  if (unit === "apes") return n === 1 ? "ape" : "apes";
  if (unit === "Fomo calls") return n === 1 ? "Fomo call" : "Fomo calls";
  return n === 1 ? "call" : "calls";
}

/** What the graded rows actually are. Apes and Fomo calls are still a caller card; the words change. */
export type CallerBasis = "calls" | "apes" | "fomo";

export function callerBasis(report: { kind?: string | null; venue?: string | null } | null | undefined): CallerBasis {
  if (report?.kind === "apes" && report.venue === "fomo") return "fomo";
  if (report?.kind === "apes") return "apes";
  return "calls";
}

const BASIS_UNIT: Record<CallerBasis, string> = {
  calls: "calls",
  apes: "apes",
  fomo: "Fomo calls",
};

function countedLegend(tones: string[], names: Record<string, string>, order: string[]) {
  const counts: Record<string, number> = {};
  for (const tone of tones) counts[tone] = (counts[tone] ?? 0) + 1;
  return order.filter((tone) => counts[tone]).map((tone) => ({ tone, label: `${names[tone]} ${counts[tone]}` }));
}

/**
 * Caller card.
 *
 * Sources, end to end:
 * - tokens and trust: getLatestWalletReport → Supabase wallet_facts `callrep:<wallet>` or
 *   validation/<wallet>.json, whichever computed_at is later. Both are scoring-engine output.
 * - each square: callerTone → isDumped / isRugged / the settled label. Not dump_rate_observed,
 *   and not a prior substituted for a missing count.
 * - "most callers: about 1 in N": TRUST_PRIORS, the measured base rate. Comparison only.
 * - the letter and the follow line: scoredTrust on these tokens (dumps, rugs, settled
 *   losses, settled 2×). A stored letter from an older model is not reused.
 * - confidence word: evidence weight on the dump axis. The karma band is not reprinted.
 */
export function callerCard(input: { handle: string | null; wallet: string; trust: Trust; tokens: TokenReceipt[]; basis?: CallerBasis }): CardView {
  const stored = input.trust;
  const read = scoredTrust(input.tokens);
  const rows = onePerMint(input.tokens);
  const tape = callerOutcomes(input.tokens);
  const settled = rows.filter((row) => row.status === "scored");
  const n = settled.length;
  const dumps = settled.filter((row) => isDumped(row)).length;
  const rugs = settled.filter((row) => isRugged(row)).length;
  const wins = settled.filter((row) => hadTwoXShot(row)).length;
  const losses = settled.filter((row) => isCallerLoss(row)).length;
  const peakElsewhere = settled.filter((row) => hadTwoXShot(row) && callerTone(row) !== "win");
  const peakOnBad = peakElsewhere.filter((row) => callerTone(row) === "dump" || callerTone(row) === "rug").length;
  const pending = tape.filter((tone) => tone === "pending").length;
  const openDoubles = rows.filter((row) => row.status !== "scored" && hadTwoXShot(row)).length;
  const grade = read?.grade ?? stored.grade;
  const confidence = read?.confidence ?? stored.confidence;
  const basis = input.basis ?? "calls";
  const unit = BASIS_UNIT[basis];
  const who = unitWord(n, unit);
  const openWho = unitWord(pending, unit);
  const follow = read?.verdict
    ?? (n
      ? `Not enough settled calls for a grade: ${dumps} dumps, ${rugs} rugs, ${losses} of ${n} ${who} lost.`
      : "Nothing has settled yet, so there is no follow read.");
  const stillOpen = pending ? `${pending} ${openWho} ${pending === 1 ? "is" : "are"} still open.` : "";
  const sample = n
    ? `Based on ${n} settled ${who}, ${sampleWord(confidence)}.${stillOpen ? ` ${stillOpen}` : ""}`
    : stillOpen;
  const lines: string[] = [];
  const floor = read?.floor ?? stored.floor ?? null;
  if (floor === "integrity") lines.push("The letter is capped: they sold into followers far more often than most callers.");
  else if (floor === "wipeout") lines.push(`The letter is capped at C: none of ${n} settled calls could have doubled.`);
  else if (floor === "record") lines.push(`Stars need a record: an S takes ${TRUST_V5.minCalls.S} settled calls, an A takes ${TRUST_V5.minCalls.A}.`);
  else if (floor === "outcome") lines.push("The letter is capped: too many settled calls lost for a higher grade.");
  if (read?.typical_return != null) {
    lines.push(`Typical settled return ${signedPct(read.typical_return)}. Across settled calls, the middle is ${signedPct(TRUST_PRIORS.typicalReturn.median)}.`);
  }
  const sellQ = basis === "apes" ? "Sold into the people who copied them?" : "Sold into their followers?";
  // The honesty bar is timed where the caller's trades were readable: half the bag out within 30 min of the call.
  const timed = settled.filter((row) => row.caller_exit).length;
  const bads = settled.filter((row) => isBadForFollower(row)).length;
  const quiet = settled.filter((row) => isQuiet(row)).length;
  const badRugs = settled.filter((row) => isBadForFollower(row) && isRugged(row)).length;
  // Traders (apes, Fomo): nobody posts these calls, and their sell goes out to copiers too. The card asks what
  // copying them in and out did, against other traders, not what a 24h hold did against callers.
  if (isTraderRecord(settled)) {
    const tr = settled.filter((row) => row.trade_copy != null);
    const tn = tr.length;
    const flips = tr.filter((row) => row.caller_exit?.act === "sold_into").length;
    const lost = tr.filter((row) => row.trade_copy! < 1).length;
    const made = tr.filter((row) => row.trade_copy! >= TRUST_TRADER.winMultiple).length;
    const typical = median(tr.map((row) => row.trade_copy! - 1));
    const tWho = unitWord(tn, unit);
    const tLines: string[] = [];
    if (floor === "integrity") tLines.push("The letter is capped: they flipped into their copiers far more often than most traders.");
    else if (floor === "wipeout") tLines.push(`The letter is capped at C: copying them never made 1.5× in ${tn} ${tWho}.`);
    else if (floor === "record") tLines.push(`Stars need a record: an S takes ${TRUST_TRADER.minCalls.S} settled ${unit}, an A takes ${TRUST_TRADER.minCalls.A}.`);
    if (typical != null) tLines.push(`Copying them in and out, the typical ${basis === "fomo" ? "Fomo call" : "ape"} returned ${signedPct(typical)}. Across traders, the middle is ${signedPct(TRUST_TRADER.typicalCopy)}.`);
    const traderTape = tr.map((row) => callerTone(row));
    return {
      kind: "caller",
      accent: grade === "S" || grade === "A" ? "good" : "warn",
      tier: "TRADER",
      kicker: "KARMA",
      hero: grade,
      phrase: "",
      score: [follow, tn ? `Based on ${tn} settled ${tWho}, ${sampleWord(confidence)}.${stillOpen ? ` ${stillOpen}` : ""}` : stillOpen].filter(Boolean).join(" "),
      name: input.handle ? `@${input.handle}` : basis === "fomo" ? "Fomo wallet" : shortWallet(input.wallet),
      sub: `${basis === "fomo" ? "Fomo trader" : "trader"} · ${shortWallet(input.wallet)} · ${tn} settled`,
      cardLabel: "TRADER CARD",
      frame: "A READ, NOT A PROMISE",
      tapeTitle: pending ? `${tn} settled · ${pending} still open` : `${tn} ${tWho}`,
      tapeNote: "one square per coin they traded",
      cells: traderTape.map((tone) => ({ tone })),
      legend: countedLegend(traderTape, TRADER_TONE_WORD, TONE_ORDER),
      bars: [
        {
          label: "Flipped into the people copying them?",
          countLabel: `${flips} of ${tn}`,
          fill: tn ? flips / tn : 0,
          tick: TRUST_TRADER.sold.p,
          tickLabel: `most traders: ${aboutOneIn(TRUST_TRADER.sold.p)}`,
          note: "Half their bag sold within 30 minutes of their buy, at a profit: the copiers' buying was their exit.",
        },
        {
          label: "Did copying them in and out lose money?",
          countLabel: `${lost} of ${tn}`,
          fill: tn ? lost / tn : 0,
          tick: TRUST_TRADER.bad.p,
          tickLabel: `most traders: ${aboutShare(TRUST_TRADER.bad.p)}`,
          note: "Bought when they bought, sold when they sold. Whatever they still hold is marked a day after the buy.",
        },
        {
          label: "Did copying them make 1.5× or more?",
          countLabel: `${made} of ${tn}`,
          fill: tn ? made / tn : 0,
          tick: TRUST_TRADER.win.p,
          tickLabel: `most traders: ${aboutOneIn(TRUST_TRADER.win.p)}`,
        },
      ],
      lines: tLines,
      quote: "",
      counts: {
        n: tn,
        dumps: flips,
        rugs: 0,
        losses: lost,
        wins: made,
        tones: {
          dump: traderTape.filter((x) => x === "dump").length,
          rug: 0,
          win: traderTape.filter((x) => x === "win").length,
          loss: traderTape.filter((x) => x === "loss").length,
          quiet: 0,
          flat: traderTape.filter((x) => x === "flat").length,
        },
        bads: lost,
        quiet: 0,
        typicalReturn: typical,
        topReturn: median(tr.map((row) => row.trade_copy! - 1)),
      },
    };
  }
  return {
    kind: "caller",
    accent: grade === "S" || grade === "A" ? "good" : "warn",
    tier: "CALLER",
    kicker: "KARMA",
    hero: grade,
    phrase: "",
    score: [follow, sample].filter(Boolean).join(" "),
    name: input.handle ? `@${input.handle}` : basis === "fomo" ? "Fomo wallet" : shortWallet(input.wallet),
    sub: `${basis === "fomo" ? "Fomo" : basis === "apes" ? "apes" : "caller"} · ${shortWallet(input.wallet)} · ${n} settled`,
    cardLabel: "CALLER CARD",
    frame: "A READ, NOT A PROMISE",
    tapeTitle: pending ? `${n} settled · ${pending} still open` : `${n} ${who}`,
    tapeNote: "one square per call",
    cells: tape.map((tone) => ({ tone })),
    legend: countedLegend(tape, TONE_WORD, TONE_ORDER),
    bars: [
      {
        label: sellQ,
        countLabel: `${dumps} of ${n}`,
        fill: n ? dumps / n : 0,
        tick: TRUST_V5.sold.p,
        tickLabel: `most callers: ${aboutOneIn(TRUST_V5.sold.p)}`,
        note:
          timed === n
            ? "Timed from their own trades: half their bag sold within 30 minutes of the call, at a profit."
            : timed
              ? `${timed} of ${n} timed from their own trades (half the bag sold within 30 minutes of the call, at a profit); the rest read from their position.`
              : "Read from their position: their trades on these coins weren't readable to time.",
      },
      {
        label: "Did following them cost you money?",
        countLabel: `${bads} of ${n}`,
        fill: n ? bads / n : 0,
        tick: TRUST_V5.bad.p,
        tickLabel: `most callers: ${aboutShare(TRUST_V5.bad.p)}`,
        note: [
          `Lost money a day later, died with no chance to get out${quiet ? ", or went quiet" : ""}.`,
          badRugs ? `${badRugs} died.` : "",
          quiet ? `${quiet} went quiet: nobody traded after the call.` : "",
        ]
          .filter(Boolean)
          .join(" "),
      },
      {
        label: "Could followers have doubled?",
        countLabel: `${wins} of ${n}`,
        fill: n ? wins / n : 0,
        tick: TRUST_V5.win.p,
        tickLabel: `most callers: ${aboutOneIn(TRUST_V5.win.p)}`,
        note: [
          peakElsewhere.length
            ? peakOnBad === peakElsewhere.length
              ? `${peakElsewhere.length} of these were sold into or rugged later, so those squares stay red or orange.`
              : `${peakElsewhere.length} of these already have another outcome, so the square is not green.`
            : "",
          openDoubles
            ? `${openDoubles} open ${openDoubles === 1 ? "call has" : "calls have"} already touched 2×. Not counted until they settle.`
            : "",
        ]
          .filter(Boolean)
          .join(" ") || undefined,
      },
    ],
    lines,
    quote: "",
    counts: {
      n,
      dumps,
      rugs,
      losses,
      wins,
      tones: {
        dump: settled.filter((row) => callerTone(row) === "dump").length,
        rug: settled.filter((row) => callerTone(row) === "rug").length,
        win: settled.filter((row) => callerTone(row) === "win").length,
        loss: settled.filter((row) => callerTone(row) === "loss").length,
        quiet: settled.filter((row) => callerTone(row) === "quiet").length,
        flat: settled.filter((row) => callerTone(row) === "flat").length,
      },
      bads,
      quiet,
      typicalReturn: median(settled.flatMap((row) => (row.copy_return_24h == null ? [] : [row.copy_return_24h]))),
      topReturn: median(settled.flatMap((row) => (row.copy_peak_multiple == null ? [] : [row.copy_peak_multiple - 1]))),
    },
  };
}

/**
 * Fails closed: unsettled or unlabelled calls must show as pending, and a loss must not
 * be painted as held. Returns the problem, or null when the card matches the tokens.
 */
export function missingWithoutPending(card: CardView, tokens: TokenReceipt[]): string | null {
  const outcomes = callerOutcomes(tokens);
  const pending = outcomes.filter((item) => item === "pending").length;
  const pendingCells = card.cells.filter((cell) => cell.tone === "pending").length;
  if (pending > 0 && pendingCells === 0) return "unsettled calls rendered with no pending state";
  if (pending !== pendingCells) return `pending: tokens ${pending}, card ${pendingCells}`;
  for (const tone of TONE_ORDER) {
    if (tone === "pending") continue;
    const want = outcomes.filter((item) => item === tone).length;
    const got = card.cells.filter((cell) => cell.tone === tone).length;
    if (want !== got) return `${tone}: tokens ${want}, card ${got}`;
  }
  return null;
}

/**
 * A wallet that migrates nearly everything, at volume, reads as a launchpad or platform deployer.
 * 70 launches / 69 migrated is the shape. A short perfect record is not: twenty launches is the floor.
 * The rate is not a personal shipping grade.
 */
export function isPlatformDeployer(launches: number, migrated: number, base: number | null = launches): boolean {
  if (launches < 20) return false;
  return migrated / (base ?? launches) >= 0.85;
}

/** "5 of 8", "23 of 100 checked" (a sample of a big dev's launches, rules.launchBase), or "at least 23 of 624". */
export function migratedCount(migrated: number, launches: number, capped = false, read?: number | null): string {
  const base = launchBase(launches, capped, read);
  if (base === launches) return `${migrated} of ${launches}`;
  return base ? `${migrated} of ${base} checked` : `at least ${migrated} of ${launches}`;
}

export function migratedLead(migrated: number, launches: number, capped = false, read?: number | null): string {
  return `${migratedCount(migrated, launches, capped, read)} migrated`;
}

export interface DevBundleCell {
  mint: string;
  symbol: string | null;
  /** Null when this mint has no stored coin scan. Never a guessed zero. */
  pct_bundled: number | null;
}

export interface DevCardInput {
  wallet: string;
  launches: number | null;
  capped: boolean;
  /** Launches actually read: the base of graduated and alive (rules.launchBase). Absent on older records. */
  read?: number | null;
  graduated: number | null;
  alive: number | null;
  /** This coin only. Null on a wallet page. */
  holdsPct: number | null;
  ageLabel: string | null;
  trust?: {
    grade: Grade;
    title: string;
    karma: number;
    verdict: string;
    confidence: string;
    floored?: boolean;
    dump_vs_market: number;
  } | null;
  /** Why the dev has no letter (launchpad, factory, service, too few), from devStanding. */
  standing?: { kind: string; label: string; text: string } | null;
  dumps?: number | null;
  /** Held launches that drew buyers (the "sold into" base). On v1 reports, every held launch. */
  bought?: number | null;
  /** Settled launches, and those whose ATH reached DEV_PRIORS.drewBuyersAth. */
  settled?: number | null;
  drew?: number | null;
  history: DevBundleCell[];
  historyNote: string;
}

function bundleTone(pct: number | null): string {
  if (pct == null) return "unknown";
  if (pct <= 0) return "flat";
  if (pct < 5) return "insider";
  return "bundle";
}

const DEV_TONE_WORD: Record<string, string> = {
  bundle: "bundled",
  insider: "light bundle",
  flat: "none",
  unknown: "not scanned",
};

function launchSentence(migrated: number, launches: number, capped: boolean, read?: number | null): string {
  if (launches === 1 && !capped) {
    return migrated === 1
      ? "Launched 1 coin, and it reached a public market."
      : "Launched 1 coin. It has not reached a public market.";
  }
  const base = launchBase(launches, capped, read);
  if (base === launches) return `${migrated} of ${launches} launches reached a public market.`;
  return base
    ? `${launches} launches. Of the ${base} Karma could check, ${migrated} reached a public market.`
    : `${launches} launches. At least ${migrated} reached a public market.`;
}

/**
 * Dev card.
 *
 * Sources:
 * - launches, graduated, dumps, bought, trust letter: devReport → Supabase wallet_facts `devrep:<wallet>`
 *   when that row is fresh, otherwise the dev scoring engine, which then stores the row.
 * - bundle percents: getStoredScan → coin_scans. A missing percent stays blank. It is never filled with 0.
 * - "most devs: about 1 in N": DEV_PRIORS, comparison only.
 * The page, /api/card/dev, and the wallet OG (caller card) do not read a process cache for these counts.
 */
export function devCard(input: DevCardInput): CardView {
  const launches = input.launches;
  const migrated = input.graduated ?? 0;
  const base = launches != null && launches > 0 ? launchBase(launches, input.capped, input.read) : null;
  const platform = launches != null && launches > 0 && isPlatformDeployer(launches, migrated, base);
  // The grade's standing (dev-karma devStanding) names a factory or a service when the report has one; the launch-count
  // pattern is the fallback for older reports. It called any 50+ launch dev a factory, an F dev who sold into 36 of 44 included.
  const graded = input.standing !== undefined || !!input.trust;
  const counted = launchPattern({ launches, graduated: migrated, launches_capped: input.capped, launches_read: input.read });
  const pattern = !graded ? counted : input.standing?.kind === "factory" ? "factory" : counted ? "serial" : null;
  const serial = pattern !== null && !platform;
  const rate = launches ? migrated / (base ?? launches) : 0;

  const cells: CardCell[] = input.history.map((row) => ({
    tone: bundleTone(row.pct_bundled),
    label: row.pct_bundled == null ? "—" : `${row.pct_bundled >= 10 ? Math.round(row.pct_bundled) : row.pct_bundled.toFixed(1)}%`,
    caption: row.symbol ? `$${row.symbol}` : shortWallet(row.mint),
    title: row.pct_bundled == null ? `${row.mint}: no stored bundle scan` : `${row.mint}: ${row.pct_bundled.toFixed(1)}% of supply moved together`,
  }));

  const bars: CardBar[] = [];
  if (launches != null && launches > 0) {
    bars.push({
      label: "Reached a public market?",
      countLabel: migratedLead(migrated, launches, input.capped, input.read),
      fill: clamp01(rate),
      tick: DEV_PRIORS.graduation.p,
      tickLabel: `most devs: ${aboutOneIn(DEV_PRIORS.graduation.p)}`,
    });
  }
  if (input.alive != null && launches) {
    bars.push({
      label: "Still trading?",
      countLabel: migratedCount(input.alive, launches, input.capped, input.read),
      fill: clamp01(input.alive / (base ?? launches)),
      tick: null,
      tickLabel: "",
    });
  }
  if (input.drew != null && input.settled) {
    bars.push({
      label: "Did anyone buy?",
      countLabel: `${input.drew} of ${input.settled} drew buyers`,
      fill: clamp01(input.drew / input.settled),
      tick: DEV_PRIORS.ship.p,
      tickLabel: `most devs: ${aboutOneIn(DEV_PRIORS.ship.p)}`,
    });
  }
  if (input.dumps != null && input.bought != null && input.bought > 0 && input.trust) {
    bars.push({
      label: "Sold into their buyers?",
      countLabel: `${input.dumps} of ${input.bought}`,
      fill: clamp01(input.dumps / input.bought),
      tick: DEV_PRIORS.dump.p,
      tickLabel: `most devs: ${aboutOneIn(DEV_PRIORS.dump.p)}`,
    });
  }
  if (input.holdsPct != null) {
    bars.push({
      label: "How much of this coin do they still hold?",
      countLabel: `${input.holdsPct.toFixed(1)}%`,
      fill: clamp01(input.holdsPct / 100),
      tick: 0.05,
      tickLabel: "we flag a bag above 5%",
    });
  }

  const lines: string[] = [];
  if (platform) {
    lines.push("This wallet migrates almost everything it deploys. That fits a launchpad, so this is not one person's shipping record.");
  } else if (input.trust?.floored) {
    lines.push("The letter is capped: they sold into buyers more often than most devs.");
  } else if (input.standing && input.standing.kind !== "launchpad") {
    lines.push(input.standing.text);
  }
  if (cells.length && input.historyNote) lines.push(input.historyNote);

  const tier =
    launches == null
      ? DEV_TIERS.noList
      : platform
        ? DEV_TIERS.platform
        : serial
          ? pattern === "factory" ? DEV_TIERS.factory : input.standing?.kind === "service" ? DEV_TIERS.service : DEV_TIERS.repeat
          : launches <= 1
            ? DEV_TIERS.first
            : rate >= 0.5
              ? DEV_TIERS.ships
              : DEV_TIERS.mixed;
  // The hero is the count. A second "MIGRATED" line repeated it.
  const hero =
    launches == null
      ? input.holdsPct != null
        ? `${input.holdsPct.toFixed(1)}%`
        : "—"
      : migratedCount(migrated, launches, input.capped, input.read);
  const accent: CardAccent = !platform && !serial && rate >= 0.5 ? "good" : "warn";
  const score =
    launches != null && launches > 0
      ? launchSentence(migrated, launches, input.capped, input.read)
      : input.holdsPct != null
        ? `They hold ${input.holdsPct.toFixed(1)}% of this coin.`
        : "";

  return {
    kind: "dev",
    accent,
    tier,
    kicker: "DEV KARMA",
    hero,
    phrase: "",
    score,
    name: shortWallet(input.wallet),
    sub: [input.ageLabel, platform ? "launchpad-like deployer" : null].filter(Boolean).join(" · ") || "dev record",
    cardLabel: "DEV CARD",
    frame: "HISTORY = SIGNAL, NOT AN ACCUSATION",
    tapeTitle: cells.length ? `Last ${cells.length} launches` : "Bundle history",
    tapeNote: cells.length ? "newest first · share of supply that moved together" : "",
    cells,
    emptyTape: cells.length ? undefined : input.historyNote,
    legend: countedLegend(cells.map((cell) => cell.tone), DEV_TONE_WORD, ["bundle", "insider", "flat", "unknown"]),
    bars,
    lines,
    quote: "",
  };
}
