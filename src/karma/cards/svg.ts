import type { CardView } from "./model";
import { ACCENT, CARD, TONE_FILL, labelInk } from "./palette";
import { barGeometry, ellipsize, monoFontSize, monoLines, phraseLines, wrapText } from "./layout";

/**
 * Self-contained share image, same idea as /api/badge: no external fonts, so it renders in an <img>.
 * Layout follows the on-page card: trading-card panel, outcome tape, count bars, receipts footer.
 * Courier is ~0.62em wide, so hero sizes are computed for that face, not for Press Start 2P.
 */

const MONO = "Courier New, monospace";

const PANEL_X = 24;
const PANEL_Y = 20;
const PANEL_W = 272;
const PANEL_H = 640;
const PANEL_INNER = 224;
const BODY_X = 320;
const BODY_RIGHT = 1176;
const TRACK_W = BODY_RIGHT - BODY_X;

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function text(x: number, y: number, body: string, opts: { size: number; fill: string; anchor?: "start" | "middle" | "end"; weight?: number }) {
  const anchor = opts.anchor ? ` text-anchor="${opts.anchor}"` : "";
  const weight = opts.weight ? ` font-weight="${opts.weight}"` : "";
  return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" fill="${opts.fill}" font-family="${MONO}" font-size="${opts.size}"${weight}${anchor}>${esc(body)}</text>`;
}

export function cardSvg(card: CardView): string {
  const accent = ACCENT[card.accent];
  const W = 1200;
  const H = 680;
  const wide = card.cells.some((c) => c.label);
  const parts: string[] = [];
  const cx = PANEL_X + PANEL_W / 2;

  parts.push(`<rect width="${W}" height="${H}" fill="${CARD.ground}"/>`);
  parts.push(`<clipPath id="panel"><rect x="${PANEL_X}" y="${PANEL_Y}" width="${PANEL_W}" height="${PANEL_H}"/></clipPath>`);
  parts.push(`<rect x="${PANEL_X}" y="${PANEL_Y}" width="${PANEL_W}" height="${PANEL_H}" fill="${CARD.well}" stroke="${accent}" stroke-width="4"/>`);

  parts.push(`<g clip-path="url(#panel)">`);
  const tier = `◆ ${card.tier}`;
  const tierSize = monoFontSize(tier.length, PANEL_INNER, 11, 14);
  const kickerSize = 12;
  const tierW = tier.length * tierSize * 0.62;
  const kickerW = card.kicker.length * kickerSize * 0.62;
  if (tierW + kickerW + 16 <= PANEL_INNER) {
    parts.push(text(PANEL_X + 16, PANEL_Y + 32, tier, { size: tierSize, fill: accent }));
    parts.push(text(PANEL_X + PANEL_W - 16, PANEL_Y + 32, card.kicker, { size: kickerSize, fill: CARD.dim, anchor: "end" }));
  } else {
    parts.push(text(PANEL_X + 16, PANEL_Y + 28, tier, { size: tierSize, fill: accent }));
    parts.push(text(PANEL_X + PANEL_W - 16, PANEL_Y + 48, card.kicker, { size: kickerSize, fill: CARD.dim, anchor: "end" }));
  }

  const lines = monoLines(card.hero, PANEL_INNER, 16, 78);
  const heroSize = monoFontSize(Math.max(...lines.map((l) => l.length)), PANEL_INNER, 16, 78);
  const phraseRows = card.phrase.trim() ? phraseLines(card.phrase) : [];
  const phraseSize = monoFontSize(Math.max(...phraseRows.map((l) => l.length), 1), PANEL_INNER, 12, 18);
  const scoreLines = card.score ? wrapText(card.score, 32).slice(0, 6) : [];
  const heroBlock = lines.length * (heroSize + 8);
  const phraseBlock = phraseRows.length ? 12 + phraseRows.length * (phraseSize + 6) : 0;
  const scoreBlock = scoreLines.length * 16;
  const block = heroBlock + 16 + phraseBlock + (scoreLines.length ? 8 + scoreBlock : 0);
  let hy = PANEL_Y + 150 + Math.max(0, (340 - block) / 2);
  for (const line of lines) {
    hy += heroSize;
    parts.push(text(cx, hy, line, { size: heroSize, fill: accent, anchor: "middle", weight: 700 }));
    hy += 8;
  }
  if (phraseRows.length) {
    hy += 12;
    for (const line of phraseRows) {
      hy += phraseSize;
      parts.push(text(cx, hy, line, { size: phraseSize, fill: accent, anchor: "middle" }));
      hy += 6;
    }
  }
  if (scoreLines.length) hy += 8;
  for (const line of scoreLines) {
    hy += 16;
    parts.push(text(cx, hy, line, { size: 13, fill: CARD.ink, anchor: "middle" }));
  }
  parts.push(text(cx, PANEL_Y + PANEL_H - 22, "RECEIPTS, NOT VIBES", { size: 11, fill: CARD.dim, anchor: "middle" }));
  parts.push(`</g>`);

  const name = ellipsize(card.name, 28);
  parts.push(text(BODY_X, 58, name, { size: 26, fill: CARD.ink, weight: 700 }));
  parts.push(text(BODY_RIGHT, 36, card.cardLabel, { size: 12, fill: CARD.dim, anchor: "end" }));
  const frameLines = wrapText(card.frame, 32).slice(0, 2);
  frameLines.forEach((line, i) => {
    parts.push(text(BODY_RIGHT, 54 + i * 14, line, { size: 11, fill: CARD.dim, anchor: "end" }));
  });

  let y = 84;
  for (const line of wrapText(card.sub, 78).slice(0, 3)) {
    parts.push(text(BODY_X, y, line, { size: 13, fill: CARD.muted }));
    y += 18;
  }

  y = Math.max(y + 10, 132);
  parts.push(text(BODY_X, y, card.tapeTitle, { size: 12, fill: CARD.muted }));
  if (card.tapeNote) parts.push(text(BODY_RIGHT, y, ellipsize(card.tapeNote, 42), { size: 11, fill: CARD.dim, anchor: "end" }));

  if (card.emptyTape) {
    wrapText(card.emptyTape, 86).slice(0, 4).forEach((line, i) => {
      parts.push(text(BODY_X, y + 28 + i * 18, line, { size: 13, fill: CARD.muted }));
    });
    y += 28 + Math.min(4, wrapText(card.emptyTape, 86).length) * 18;
  } else if (wide) {
    card.cells.slice(0, 10).forEach((c, i) => {
      const x = BODY_X + i * 84;
      const top = y + 14;
      const fill = TONE_FILL[c.tone] ?? TONE_FILL.flat;
      if (fill === "none") parts.push(`<rect x="${x}" y="${top}" width="72" height="36" fill="${CARD.ground}" stroke="${CARD.dim}" stroke-width="1"/>`);
      else parts.push(`<rect x="${x}" y="${top}" width="72" height="36" fill="${fill}"/>`);
      parts.push(text(x + 36, top + 23, ellipsize(c.label ?? "", 6), { size: 13, fill: labelInk(fill), anchor: "middle" }));
      if (c.caption) parts.push(text(x + 36, top + 52, ellipsize(c.caption, 9), { size: 10, fill: CARD.dim, anchor: "middle" }));
    });
    y += 78;
  } else {
    const size = 14;
    const gap = 4;
    const cols = 36;
    const shown = card.cells.slice(0, cols * 2);
    shown.forEach((c, i) => {
      const x = BODY_X + (i % cols) * (size + gap);
      const top = y + 12 + Math.floor(i / cols) * (size + gap);
      const fill = TONE_FILL[c.tone] ?? TONE_FILL.flat;
      parts.push(`<rect x="${x}" y="${top}" width="${size}" height="${size}" fill="${fill === "none" ? CARD.ground : fill}"/>`);
    });
    const rows = Math.max(1, Math.ceil(shown.length / cols));
    y += 12 + rows * (size + gap) + 8;
  }

  if (card.legend.length && !card.emptyTape) {
    y += 8;
    let lx = BODY_X;
    card.legend.forEach((item) => {
      const fill = TONE_FILL[item.tone] ?? TONE_FILL.flat;
      const itemW = 18 + item.label.length * 7.2 + 16;
      if (lx + itemW > BODY_RIGHT) {
        lx = BODY_X;
        y += 20;
      }
      if (fill === "none") parts.push(`<rect x="${lx}" y="${y - 10}" width="12" height="12" fill="${CARD.ground}" stroke="${CARD.dim}"/>`);
      else parts.push(`<rect x="${lx}" y="${y - 10}" width="12" height="12" fill="${fill}"/>`);
      parts.push(text(lx + 18, y, item.label, { size: 12, fill: CARD.muted }));
      lx += itemW;
    });
    y += 16;
  }

  y += 18;
  for (const bar of card.bars.slice(0, 4)) {
    if (y > 600) break;
    parts.push(text(BODY_X, y, bar.label, { size: 13, fill: CARD.ink }));
    parts.push(text(BODY_RIGHT, y, bar.countLabel, { size: 13, fill: CARD.ink, anchor: "end" }));
    const trackY = y + 8;
    const geo = barGeometry(bar.fill, bar.tick, TRACK_W);
    parts.push(`<rect x="${BODY_X}" y="${trackY}" width="${TRACK_W}" height="10" fill="${CARD.track}"/>`);
    if (geo.fillWidth > 0) {
      parts.push(`<rect data-fill="1" x="${BODY_X}" y="${trackY}" width="${geo.fillWidth}" height="10" fill="${accent}"/>`);
    }
    if (geo.tick != null && geo.tickX != null) {
      const tx = BODY_X + geo.tickX;
      parts.push(`<rect data-tick="1" x="${tx.toFixed(2)}" y="${trackY - 3}" width="1" height="16" fill="${CARD.tick}"/>`);
    }
    let extra = 22;
    if (bar.tickLabel && geo.tick != null && geo.tickX != null) {
      const tx = BODY_X + geo.tickX;
      const labelY = trackY + 26;
      if (geo.tick < 0.5) parts.push(text(tx + 6, labelY, bar.tickLabel, { size: 11, fill: CARD.dim }));
      else parts.push(text(tx - 6, labelY, bar.tickLabel, { size: 11, fill: CARD.dim, anchor: "end" }));
      extra = 40;
    }
    if (bar.note) {
      for (const bit of wrapText(bar.note, 120).slice(0, 3)) {
        parts.push(text(BODY_X, trackY + extra, bit, { size: 11, fill: CARD.dim }));
        extra += 14;
      }
    }
    y = trackY + extra + 8;
  }

  if (card.lines.length && y < 600) {
    y += 6;
    for (const line of card.lines.slice(0, 3)) {
      if (y > 616) break;
      for (const bit of wrapText(line, 90).slice(0, 2)) {
        if (y > 616) break;
        parts.push(text(BODY_X, y, bit, { size: 12, fill: CARD.muted }));
        y += 16;
      }
    }
  }
  if (card.quote && card.quote !== card.emptyTape && y < 616) {
    y += 6;
    const bits = wrapText(card.quote, 90).slice(0, 2);
    bits.forEach((bit, i) => {
      if (y > 630) return;
      const shown = `${i === 0 ? "“" : ""}${bit}${i === bits.length - 1 ? "”" : ""}`;
      parts.push(text(BODY_X, y, shown, { size: 13, fill: CARD.body }));
      y += 18;
    });
  }

  parts.push(`<line x1="${BODY_X}" y1="644" x2="${BODY_RIGHT}" y2="644" stroke="${CARD.rule}" stroke-width="1"/>`);
  parts.push(text(BODY_X, 664, "KARMA · KARMAWTF.VERCEL.APP", { size: 11, fill: CARD.dim }));
  parts.push(text((BODY_X + BODY_RIGHT) / 2, 664, "SIGNALS FROM ON-CHAIN RECEIPTS · NOT FINANCIAL ADVICE", { size: 11, fill: CARD.dim, anchor: "middle" }));
  parts.push(text(BODY_RIGHT, 664, "RECEIPTS, NOT VIBES", { size: 11, fill: CARD.dim, anchor: "end" }));

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img">
  <title>${esc(card.name)} — ${esc(card.cardLabel)}</title>
  ${parts.join("\n  ")}
</svg>`;
}

export function emptyCardSvg(kind: CardView["kind"], title: string, note: string): string {
  const card: CardView = {
    kind,
    accent: "warn",
    tier: "NO RECORD",
    kicker: kind === "caller" ? "KARMA" : kind === "dev" ? "DEV KARMA" : "COIN CHECK",
    hero: "—",
    phrase: "NOTHING TO GRADE",
    score: "",
    name: title,
    sub: "",
    cardLabel: kind === "caller" ? "CALLER CARD" : kind === "dev" ? "DEV CARD" : "COIN CARD",
    frame: kind === "coin" ? "FLAGS = SIGNALS, NOT A RUG CALL" : kind === "dev" ? "HISTORY = SIGNAL, NOT AN ACCUSATION" : "GRADE = SIGNAL, NOT A VERDICT",
    tapeTitle: "",
    tapeNote: "",
    cells: [],
    emptyTape: note,
    legend: [],
    bars: [],
    lines: [],
    quote: note,
  };
  return cardSvg(card);
}

export const svgHeaders = {
  "content-type": "image/svg+xml; charset=utf-8",
  "cache-control": "public, max-age=300, s-maxage=300, stale-while-revalidate=600",
};

export const SVG_TRACK_W = TRACK_W;
export const SVG_BODY_X = BODY_X;
