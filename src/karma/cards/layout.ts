/**
 * Shared card layout math. The page (Press Start 2P, a square pixel face), the SVG and the
 * OG image (monospace) all fit the same words into the same panel, so a long verdict cannot
 * be clipped on one surface and fine on another.
 */

export function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/**
 * Break a hero on spaces when that makes the longest line shorter by at least 3 characters.
 * Callers that already fit at a comfortable size should use displayLines or monoLines instead:
 * this will split "23 of 23" into "23" / "of 23".
 */
export function heroLines(hero: string): string[] {
  const text = hero.trim() || "—";
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 2) return [text];
  let bestAt = 1;
  let bestScore = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(" ");
    const b = words.slice(i).join(" ");
    const longest = Math.max(a.length, b.length);
    const score = longest * 10 + Math.abs(a.length - b.length);
    if (score < bestScore) {
      bestScore = score;
      bestAt = i;
    }
  }
  const lines = [words.slice(0, bestAt).join(" "), words.slice(bestAt).join(" ")];
  const longest = Math.max(lines[0].length, lines[1].length);
  if (text.length - longest < 3) return [text];
  return lines;
}

/**
 * Pixel size for Press Start 2P. The face advances about one em per glyph.
 * `containerPx` is the content box the text sits in. 96% of it is used, with a 1.05
 * em factor so the glyphs stay inside the panel instead of painting over the next column.
 */
export function squareGlyphPx(chars: number, containerPx: number, maxPx: number, minPx: number): number {
  const cqw = 96 / (Math.max(1, chars) * 1.05);
  const px = (cqw / 100) * containerPx;
  return Math.max(minPx, Math.min(maxPx, px));
}

/** CSS font-size matching squareGlyphPx, so the page tracks the container as it changes width. */
export function squareFontCqw(chars: number, maxPx: number, minPx: number): string {
  const cqw = (96 / (Math.max(1, chars) * 1.05)).toFixed(3);
  return `clamp(${minPx}px, ${cqw}cqw, ${maxPx}px)`;
}

/**
 * Page hero. A count that already fits at 18px stays one line ("23 of 23", "0 of 350+").
 * Longer verdicts still wrap ("NO RED FLAGS").
 */
export function displayLines(text: string, containerPx = 210, maxPx = 56, comfortPx = 18): string[] {
  const raw = text.trim() || "—";
  if (squareGlyphPx(raw.length, containerPx, maxPx, 8) >= comfortPx) return [raw];
  return heroLines(raw);
}

/**
 * SVG and OG hero. Courier fits much more per line than Press Start, so wrap only when the
 * single line would paint past the panel.
 */
export function monoLines(text: string, innerPx: number, min: number, max: number): string[] {
  const raw = text.trim() || "—";
  const size = monoFontSize(raw.length, innerPx, min, max);
  if (raw.length * size * 0.62 <= innerPx + 0.5) return [raw];
  return heroLines(raw);
}

/**
 * Phrase under the hero. Press Start at one em per glyph drops "CLEANER THAN TRENCH"
 * under 13px in the 210px desktop panel, so those phrases wrap. Short phrases stay one line
 * so they don't outgrow the verdict.
 */
export function phraseLines(phrase: string): string[] {
  const text = phrase.trim() || "—";
  const one = squareGlyphPx(text.length, 210, 16, 8);
  if (one >= 13) return [text];
  return heroLines(text);
}

/** One wording for the marker on every card: "white tick = 60% caution". */
export function tickCaption(percent: string, what: string): string {
  return `white tick = ${percent} ${what}`;
}

/** Courier / the OG monospace face. About 0.62em per glyph. */
export function monoFontSize(chars: number, innerPx: number, min: number, max: number): number {
  const size = Math.floor(innerPx / (Math.max(1, chars) * 0.62));
  return Math.max(min, Math.min(max, size));
}

export function ellipsize(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  if (max <= 1) return "…";
  return `${t.slice(0, max - 1).trimEnd()}…`;
}

/** Wrap on spaces, and hard-break a single token that is itself longer than `width`. */
export function wrapText(text: string, width: number): string[] {
  const limit = Math.max(1, width);
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  const push = (word: string) => {
    if (word.length > limit) {
      if (cur) {
        lines.push(cur);
        cur = "";
      }
      for (let i = 0; i < word.length; i += limit) lines.push(word.slice(i, i + limit));
      return;
    }
    const next = cur ? `${cur} ${word}` : word;
    if (next.length > limit && cur) {
      lines.push(cur);
      cur = word;
    } else cur = next;
  };
  for (const word of words) push(word);
  if (cur) lines.push(cur);
  return lines.length ? lines : [""];
}

export function barGeometry(fill: number, tick: number | null, trackW: number) {
  const f = clamp01(fill);
  const t = tick == null || !Number.isFinite(tick) ? null : clamp01(tick);
  return {
    fill: f,
    tick: t,
    fillWidth: Number((f * trackW).toFixed(2)),
    tickX: t == null ? null : Number((t * trackW).toFixed(2)),
  };
}
