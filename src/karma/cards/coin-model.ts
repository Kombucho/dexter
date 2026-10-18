import { shortWallet } from "../grade-ui";
import { SCORING } from "../scoring.config";
import type { CoinHolder, CoinScan } from "../engine/coin";
import { evmVerdict, solanaChips, solanaVerdict, type Verdict } from "../engine/verdict";
import type { CardAccent, CardCell, CardView } from "./model";
import { LIFE_GOOD, LIFE_WORD, type CoinLife } from "../coin-life";

/**
 * Coin card. The hero is the existing verdict word (clean / caution / coordinated / danger).
 * There is no "signals flagged" count. The lines under the tape are the same chips the page stamps,
 * with the jargon swapped for plain words. The numbers are the scan's.
 *
 * Sources: coin_scans via getStoredScan, or the coin engine's CoinScan when that row is older than
 * the scan this request just computed and stored. Holder squares, top-10, and the early-buyer
 * percent are fields on that scan. The process cache is not a source: share SVG and OG read the
 * stored row only, and the page card prefers the stored row when it is at least as new.
 */

const VERDICT_WORD: Record<Verdict, string> = {
  clean: "NO RED FLAGS",
  caution: "CAUTION",
  coordinated: "COORDINATED",
  danger: "DANGER",
};

/**
 * Corner badge for a coin. The verdict word, nothing else.
 * MIXED and HEAVY are caller grades — they must not appear on a coin card.
 */
export const COIN_TIER: Record<Verdict, string> = {
  clean: "CLEAN",
  caution: "CAUTION",
  coordinated: "COORDINATED",
  danger: "DANGER",
};

function ageLabel(seconds: number | null): string | null {
  if (seconds == null) return null;
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m old`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h old`;
  return `${Math.round(seconds / 86400)}d old`;
}

/** "9%" or "7.8%" of the supply. Keeps a tenth so the words match the fill. */
function pct(n: number): string {
  const shown = Math.round(n * 10) / 10;
  return `${Number.isInteger(shown) ? String(shown) : shown.toFixed(1)}%`;
}

function usd(n: number | null): string | null {
  if (n == null) return null;
  if (n >= 1e9) return `$${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return `$${Math.round(n)}`;
}

type HolderTone = "connected" | "insider" | "caller" | "none";

const HOLDER_WORD: Record<HolderTone, string> = {
  connected: "bought together",
  insider: "early buyer",
  caller: "known caller",
  none: "no record",
};

/** The chip list is the engine's. The card says the same fact without the internal names. */
function plainChip(text: string): string {
  return text
    .replace(/\bgraded larpers\b/gi, "callers we don't trust")
    .replace(/\bgraded larper\b/gi, "caller we don't trust")
    .replace(/\bsybil bundles\b/gi, "groups that bought together")
    .replace(/\bsybil bundle\b/gi, "group that bought together")
    .replace(/\blaunchpad insiders\b/gi, "wallets that only show up on new coins")
    .replace(/\binsider-shaped\b/gi, "early-buyer")
    .replace(/\bsnipers\b/gi, "instant buyers")
    .replace(/\bmanufactured\b/gi, "staged");
}

function countedLegend(tones: string[], names: Record<string, string>, order: string[]) {
  const counts: Record<string, number> = {};
  for (const tone of tones) counts[tone] = (counts[tone] ?? 0) + 1;
  return order.filter((tone) => counts[tone]).map((tone) => ({ tone, label: `${names[tone]} ${counts[tone]}` }));
}

/** Biggest-first holder squares. One tone each, connected before insider before known caller. */
export function holderTone(h: CoinHolder, scan: CoinScan): HolderTone {
  const clustered = (scan.holder_clusters ?? []).some((c) => c.members.includes(h.wallet) || c.funder === h.wallet);
  if (clustered || h.bundle_id !== null) return "connected";
  const en = scan.holder_entry;
  if (en) {
    const e = en.entries.find((x) => x.wallet === h.wallet);
    const routed = en.routers.some((r) => r.members.includes(h.wallet));
    const sniper = !!e && e.after_launch_s !== null && e.after_launch_s <= SCORING.coin.entrySniperSeconds;
    if ((e && (sniper || e.fresh_at_entry)) || routed) return "insider";
  }
  if (h.kind === "kol") return "caller";
  return "none";
}

/** Past its first day the launch is history: the card leads with where the coin is in its life, risk second. */
export function coinCard(scan: CoinScan, life?: CoinLife | null): CardView | null {
  if (!scan.eligible || !scan.summary) return null;
  const s = scan.summary;
  const evm = scan.chain === "evm" && scan.market;
  const verdict: Verdict = evm ? evmVerdict(scan, s, scan.market!).verdict : solanaVerdict(scan, s).verdict;
  const old = life != null && scan.age_seconds != null && scan.age_seconds > 86400;
  const accent: CardAccent = old ? (LIFE_GOOD[life.stage] ? "good" : "warn") : verdict === "clean" ? "good" : "warn";

  const chips = (evm ? evmFlagLines(scan) : solanaChips(scan, s, solanaVerdict(scan, s)).map((c) => c.text)).map(plainChip);

  const holders = [...scan.holders].sort((a, b) => b.pct_supply - a.pct_supply);
  const shown = holders.slice(0, 40);
  const cells: CardCell[] = shown.map((h) => ({
    tone: holderTone(h, scan),
    title: `${h.handle ? `@${h.handle}` : shortWallet(h.wallet)} · ${h.pct_supply.toFixed(1)}%`,
  }));

  const en = scan.holder_entry;
  const insiderPct = en ? en.cohort_pct : null;
  const flagLine = SCORING.coin.entryCohortPct;
  const mcap = usd(scan.market?.mcap_usd ?? null);
  const age = ageLabel(scan.age_seconds);
  const safety = scan.token_safety?.severity ?? null;
  const topSentence = `The biggest 10 wallets hold ${pct(s.top10_pct)} of the supply.`;
  const earlySentence =
    insiderPct == null
      ? "The early-buyer check did not run."
      : `Early buyers that look like insiders hold ${pct(insiderPct)}.`;

  return {
    kind: "coin",
    accent,
    tier: "COIN",
    kicker: old ? `RISK · ${VERDICT_WORD[verdict]}` : "COIN CHECK",
    hero: old ? LIFE_WORD[life.stage] : VERDICT_WORD[verdict],
    phrase: "",
    // Not clean: say why first. The two numbers alone can read fine while another flag set the verdict.
    score: old
      ? [`${life.line[0].toUpperCase()}${life.line.slice(1)}.`, verdict !== "clean" && chips.length ? `Risk: ${chips[0]}.` : topSentence].join(" ")
      : [verdict !== "clean" && chips.length ? `${chips[0][0].toUpperCase()}${chips[0].slice(1)}.` : "", topSentence, earlySentence].filter(Boolean).join(" "),
    name: scan.symbol ? `$${scan.symbol}` : shortWallet(scan.mint),
    sub: [
      scan.name,
      shortWallet(scan.mint),
      age,
      mcap,
      `${s.holder_count.toLocaleString()} holders`,
      safety ? `token safety: ${safety}` : null,
    ]
      .filter(Boolean)
      .join(" · "),
    cardLabel: "COIN CARD",
    frame: "FLAGS = SIGNALS, NOT A RUG CALL",
    tapeTitle: shown.length ? `Biggest ${shown.length} holders` : "Holders",
    tapeNote: holders.length > shown.length ? `showing the biggest ${shown.length} of ${holders.length}` : "one square per holder",
    cells,
    emptyTape: cells.length ? undefined : "No holder book on this scan.",
    legend: countedLegend(
      cells.map((cell) => cell.tone),
      HOLDER_WORD,
      ["connected", "insider", "caller", "none"],
    ),
    bars: [
      {
        label: "Do the biggest 10 wallets hold most of it?",
        countLabel: pct(s.top10_pct),
        fill: Math.max(0, Math.min(1, s.top10_pct / 100)),
        tick: 0.6,
        tickLabel: "we look twice above 60%",
      },
      insiderPct == null
        ? {
            label: "Do the early buyers look like insiders?",
            countLabel: "not read",
            fill: 0,
            tick: flagLine / 100,
            tickLabel: `we flag this above ${flagLine}%`,
            note: "The early-buyer check did not run.",
          }
        : {
            label: "Do the early buyers look like insiders?",
            countLabel: pct(insiderPct),
            fill: Math.max(0, Math.min(1, insiderPct / 100)),
            tick: flagLine / 100,
            tickLabel: `we flag this above ${flagLine}%`,
          },
    ],
    lines: chips.slice(0, 6),
    quote: "",
  };
}

function evmFlagLines(scan: CoinScan): string[] {
  const market = scan.market!;
  const s = scan.summary!;
  const { dev, bag, flagged, dd, thin, roundTrip } = evmVerdict(scan, s, market);
  const lines: string[] = [];
  if (flagged) lines.push(`pump security: ${market.security_verdict}`);
  if (bag && dev) lines.push(`dev holds ${dev.holds_pct.toFixed(1)}%`);
  if (roundTrip && dd != null) lines.push(`down ${Math.round(dd * 100)}% from ATH`);
  if (thin) lines.push(`liquidity ${usd(market.liquidity_usd) ?? "thin"}`);
  if (s.holder_count > 0) lines.push(`top 10 hold ${s.top10_pct.toFixed(0)}%`);
  lines.push(`${market.chain_label} · ${(market.protocol ?? "AMM").replace(/_/g, " ")}`);
  return lines;
}
