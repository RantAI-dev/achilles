/** Fonts, measured widths and line breaking. */
import type { PaintContext, SheetStyle } from './types';

export type Measure = (font: string, text: string) => number;

const CACHE_LIMIT = 20_000;
/** A cell without a size is this many points. */
const DEFAULT_POINTS = 10;

export function createMeasure(ctx: PaintContext): Measure {
  const widths = new Map<string, number>();
  return (font, text) => {
    const key = `${font}\n${text}`;
    let width = widths.get(key);
    if (width === undefined) {
      ctx.font = font;
      width = ctx.measureText(text).width;
      if (widths.size >= CACHE_LIMIT) widths.clear();
      widths.set(key, width);
    }
    return width;
  };
}

/** The canvas font of a style, and its height in CSS pixels. */
export function fontOf(style: SheetStyle | null, family: string): { font: string; px: number } {
  const px = Math.round((((style?.size ?? DEFAULT_POINTS) * 4) / 3) * 100) / 100;
  const own = style?.font ? `"${style.font.replace(/["\\]/g, '')}", ` : '';
  const flags = `${style?.italic ? 'italic ' : ''}${style?.bold ? 'bold ' : ''}`;
  return { font: `${flags}${px}px ${own}${family}`, px };
}

/**
 * Lines no wider than `width`, broken at spaces, inside a word only when it alone is too wide.
 * No more than `limit` of them are laid out.
 */
export function wrapLines(text: string, width: number, measure: (part: string) => number, limit = Infinity): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r?\n/)) {
    let line = '';
    for (const word of paragraph.split(' ')) {
      const joined = line ? `${line} ${word}` : word;
      if (measure(joined) <= width) {
        line = joined;
        continue;
      }
      if (line) lines.push(line);
      line = '';
      for (const char of word) {
        if (line && measure(line + char) > width) {
          lines.push(line);
          line = '';
          if (lines.length >= limit) return lines.slice(0, limit);
        }
        line += char;
      }
      if (lines.length >= limit) return lines.slice(0, limit);
    }
    lines.push(line);
    if (lines.length >= limit) return lines.slice(0, limit);
  }
  return lines;
}

/** How many characters of text the kept lines may stand for. */
const LAYOUT_BUDGET = 2_000_000;

/** Kept by measure, so that they go with it when fonts arrive and it is made anew. */
const layouts = new WeakMap<Measure, { lines: Map<string, string[]>; size: number }>();

/** `wrapLines`, kept from frame to frame while text, width and font stay. */
export function linesOf(measure: Measure, font: string, text: string, width: number, limit = Infinity): string[] {
  let kept = layouts.get(measure);
  if (!kept) layouts.set(measure, (kept = { lines: new Map(), size: 0 }));
  const key = `${font}\n${width}\n${limit}\n${text}`;
  let lines = kept.lines.get(key);
  if (!lines) {
    lines = wrapLines(text, width, (part) => measure(font, part), limit);
    if (kept.size + key.length > LAYOUT_BUDGET) {
      kept.lines.clear();
      kept.size = 0;
    }
    kept.lines.set(key, lines);
    kept.size += key.length;
  }
  return lines;
}
