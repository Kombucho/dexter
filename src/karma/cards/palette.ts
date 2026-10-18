/**
 * Colours for the v2 card. The page, the SVG share image and the OG image all read this
 * so a tone or a tick cannot drift. Tailwind's `white` and `black` are inverted by the
 * page theme (white becomes ink), so the tick marker uses CARD.tick directly.
 *
 * Ground, well and accents are the dark-receipt colours from the Karma card
 * (`.kcard` / `.text-win` / `.text-rug-soft`). The paper-page stamps (#c02a17, #1f7a4d)
 * fail contrast on this ground, so they stay on the page.
 *
 * Dim text is #a39e90 or lighter: #6b675d and #5c574c fail contrast on the card ground.
 */

export const CARD = {
  ground: "#100f0c",
  well: "#16150f",
  rule: "#2a2823",
  track: "#2a2823",
  ink: "#efece1",
  body: "#c8c2b2",
  muted: "#b9b4a4",
  dim: "#a39e90",
  /** Light marker. Not Tailwind white. */
  tick: "#efece1",
} as const;

export const ACCENT = {
  good: "#8ef0b4",
  warn: "#e07a70",
} as const;

function channel(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** Paper on a dark swatch, ink on a light one. Percent labels sit on the tape fills. */
export function labelInk(fill: string): string {
  if (!fill || fill === "none" || !fill.startsWith("#") || fill.length < 7) return CARD.ink;
  const n = Number.parseInt(fill.slice(1, 7), 16);
  if (!Number.isFinite(n)) return CARD.ink;
  const L = 0.2126 * channel(n >> 16) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
  return L > 0.15 ? CARD.ground : CARD.ink;
}

export const TONE_FILL: Record<string, string> = {
  dump: "#d94a32",
  rug: "#e07a20",
  win: "#7dae2f",
  /** A settled call that lost money. Not the held grey, and not a dump. */
  loss: "#5b7c99",
  /** Nobody traded after the call: a miss. A dim grey, darker than held so the two never read as one. */
  quiet: "#57524a",
  /** Settled, and nothing much happened. A solid grey, darker than a loss and lighter than the ground. */
  flat: "#8a8478",
  /** Not settled, or no outcome stored. A blue, never the held grey and never the win green. */
  pending: "#3d5f86",
  connected: "#d94a32",
  insider: "#e0b03a",
  caller: "#7dae2f",
  bundle: "#e07a20",
  none: "#3a3832",
  unknown: "none",
};
