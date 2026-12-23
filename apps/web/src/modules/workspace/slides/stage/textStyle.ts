import type { CSSProperties } from 'react';
import type { Paragraph, ParagraphStyle, Run, RunStyle, TextBox } from '../deck';
import { cssColor } from './css';
import { px, ratio, round } from './units';

/** Fonts that set a line at the same width, so a deck breaks alike where the named one is missing. */
const TWINS = [
  ['Arial', 'Liberation Sans'],
  ['Calibri', 'Carlito'],
  ['Cambria', 'Caladea'],
  ['Times New Roman', 'Liberation Serif'],
  ['Courier New', 'Liberation Mono'],
];

export const cssString = (value: string) => `"${value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/["\\]/g, '\\$&')}"`;

export function fontStack(name: string): string {
  const wanted = name.toLowerCase();
  const pair = TWINS.find((twins) => twins.some((font) => font.toLowerCase() === wanted));
  const twin = pair?.find((font) => font.toLowerCase() !== wanted);
  return [...[name, twin].filter((font): font is string => !!font).map(cssString), 'var(--font-sans)'].join(', ');
}

/** 1/100 of a point to CSS pixels: a point is 4/3 of a pixel. */
export const fontPx = (size: number) => round(size / 75);

export function paragraphCss(style: ParagraphStyle): CSSProperties {
  return {
    margin: 0,
    textAlign: style.align,
    paddingLeft: round(px(style.indent)),
    // Padding, not margin: the space after one paragraph and before the next add up.
    paddingTop: round(px(style.spaceBefore)),
    paddingBottom: round(px(style.spaceAfter)),
    lineHeight: round(ratio(style.lineSpacing) * 1.2),
    whiteSpace: 'pre-wrap',
    overflowWrap: 'break-word',
  };
}

/** The block of a whole paragraph: its own size is the smallest of its runs, so it holds no line further apart than they do. */
export function blockCss({ style, base, runs }: Paragraph): CSSProperties {
  const sizes = runs.flatMap((run) => (run.type === 'break' ? [] : [run.style.size]));
  return { ...paragraphCss(style), fontSize: fontPx(sizes.length ? Math.min(...sizes) : base.size) };
}

/** The bullet or number, which stands `hanging` left of the text. */
export function signCss({ style, base }: Paragraph): CSSProperties {
  const hanging = round(px(style.hanging));
  return {
    ...runCss(base),
    display: 'inline-block',
    textDecorationLine: 'none',
    marginLeft: -hanging,
    minWidth: hanging,
    paddingRight: hanging ? 0 : '0.25em',
  };
}

export function runCss(style: RunStyle): CSSProperties {
  const lines = [style.underline && 'underline', style.strike && 'line-through'].filter(Boolean);
  return {
    fontFamily: fontStack(style.font),
    fontSize: fontPx(style.size),
    fontWeight: style.bold ? 700 : 400,
    fontStyle: style.italic ? 'italic' : 'normal',
    textDecorationLine: lines.join(' ') || 'none',
    color: cssColor(style.color),
  };
}

/** The paragraph as a box that shrinks its text to fit shows it. */
export function fitted(paragraph: Paragraph, fit: TextBox['fit']): Paragraph {
  if (typeof fit === 'string') return paragraph;
  const [fontScale, spaceCut] = fit;
  const scaled = (style: RunStyle): RunStyle => ({ ...style, size: style.size * ratio(fontScale) });
  return {
    ...paragraph,
    style: { ...paragraph.style, lineSpacing: Math.max(0, paragraph.style.lineSpacing - spaceCut) },
    base: scaled(paragraph.base),
    runs: paragraph.runs.map((run): Run => (run.type === 'break' ? run : { ...run, style: scaled(run.style) })),
  };
}
