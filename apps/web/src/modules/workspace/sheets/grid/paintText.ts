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

/** Lines no wider than `width`, broken at spaces, inside a word only when it alone is too wide. */
export function wrapLines(text: string, width: number, measure: (part: string) => number): string[] {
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
        }
        line += char;
      }
    }
    lines.push(line);
  }
  return lines;
}
