import type { SheetStyle } from './types';

const HEX = /^#[0-9a-fA-F]{6}$/;
const LINES = {
  thin: '1px solid', medium: '2px solid', thick: '3px solid',
  double: '3px double', dotted: '1px dotted', dashed: '1px dashed',
} as const;

/** A CSS string: a name or format cannot end it and start a declaration. */
const cssString = (value: string, quote: string) =>
  `${quote}${value.replace(/\p{Cc}/gu, '').replace(/\\/g, '\\\\').replaceAll(quote, `\\${quote}`)}${quote}`;

const color = (value: string | undefined) => (value && HEX.test(value) ? value : undefined);

/** The declarations of a sheet style, in the forms that `styleFromCss` reads back. */
export function styleToCss(style: SheetStyle): string[] {
  const css: string[] = [];
  if (style.numFmt) css.push(`mso-number-format:${cssString(style.numFmt, '"')}`);
  if (style.font) css.push(`font-family:${cssString(style.font, "'")}`);
  if (Number.isFinite(style.size)) css.push(`font-size:${style.size}pt`);
  if (style.bold) css.push('font-weight:bold');
  if (style.italic) css.push('font-style:italic');
  const lines = [style.underline && 'underline', style.strike && 'line-through'].filter(Boolean);
  if (lines.length) css.push(`text-decoration:${lines.join(' ')}`);
  if (color(style.color)) css.push(`color:${style.color}`);
  if (color(style.fill)) css.push(`background-color:${style.fill}`);
  if (style.align && ['left', 'center', 'right', 'justify'].includes(style.align)) css.push(`text-align:${style.align}`);
  if (style.vAlign && ['top', 'middle', 'bottom'].includes(style.vAlign)) css.push(`vertical-align:${style.vAlign}`);
  if (style.wrap) css.push('white-space:pre-wrap');
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const edge = style.border?.[side];
    if (!edge || !Object.hasOwn(LINES, edge.style)) continue;
    const own = color(edge.color);
    css.push(`border-${side}:${LINES[edge.style]}${own ? ` ${own}` : ''}`);
  }
  return css;
}
