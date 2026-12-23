import { storedColor } from './color';
import { splitOutside, unquote, type Declarations } from './css';
import type { SheetStyle } from './types';

type Border = NonNullable<SheetStyle['border']>;
type Edge = NonNullable<Border['top']>;

export interface StyleOptions {
  /** `white-space: normal` is what every web page has, but from Excel it means the cell wraps. */
  normalWraps?: boolean;
}

const LENGTH = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(pt|px|in|cm|mm|pc|em|rem)?$/;
/** Points per unit; `em` is taken at the browser's default font of 16px. */
const POINTS: Record<string, number> = { pt: 1, px: 0.75, in: 72, cm: 72 / 2.54, mm: 72 / 25.4, pc: 12, em: 12, rem: 12 };
const SIZE_KEYWORDS: Record<string, number> = {
  'xx-small': 7, 'x-small': 7.5, small: 10, medium: 12, large: 13.5, 'x-large': 18, 'xx-large': 24, 'xxx-large': 36,
};
const GENERIC_FONTS = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace',
  'ui-rounded', 'math', 'emoji', 'fangsong', 'inherit', 'initial', 'unset', 'revert', '-apple-system', 'blinkmacsystemfont',
]);
const MAX_FONT = 64;
const MAX_NUM_FMT = 255;
/** Excel's names for formats, as `mso-number-format` holds them. */
const NAMED_FORMATS: Record<string, string> = {
  general: '', 'general number': '', fixed: '0.00', standard: '#,##0.00', percent: '0.00%', scientific: '0.00E+00',
  currency: '$#,##0.00', 'general date': 'm/d/yyyy h:mm', 'short date': 'm/d/yyyy', 'medium date': 'd-mmm-yy',
  'long date': 'dddd, mmmm d, yyyy', 'short time': 'h:mm', 'medium time': 'h:mm AM/PM', 'long time': 'h:mm:ss AM/PM',
};

function points(value: string): number | undefined {
  const keyword = Object.hasOwn(SIZE_KEYWORDS, value) ? SIZE_KEYWORDS[value] : undefined;
  if (keyword !== undefined) return keyword;
  const match = LENGTH.exec(value);
  if (!match) return undefined;
  const size = Number(match[1]) * POINTS[match[2] ?? 'px'];
  return size > 0 ? Math.round(Math.min(409, Math.max(1, size)) * 100) / 100 : undefined;
}

function fontName(families: string): string | undefined {
  for (const family of splitOutside(families, (c) => c === ',')) {
    const name = unquote(family.trim()).replace(/\p{Cc}/gu, '').trim();
    if (name && name.length <= MAX_FONT && !GENERIC_FONTS.has(name.toLowerCase())) return name;
  }
  return undefined;
}

export function numberFormat(written: string): string | undefined {
  const format = unquote(written.trim());
  const name = format.toLowerCase();
  const known = Object.hasOwn(NAMED_FORMATS, name) ? NAMED_FORMATS[name] : format;
  return known && known.length <= MAX_NUM_FMT ? known : undefined;
}

/** The width of a line in the sheet's three steps. Excel writes points, Google Sheets pixels. */
function lineWidth(width: string): 'thin' | 'medium' | 'thick' | null {
  if (width === 'thin' || width === 'medium' || width === 'thick') return width;
  const match = LENGTH.exec(width);
  if (!match) return 'thin';
  const value = Number(match[1]);
  if (value <= 0) return null;
  const unit = match[2] ?? 'px';
  if (unit === 'pt') return value < 1 ? 'thin' : value < 1.5 ? 'medium' : 'thick';
  const pixels = (value * POINTS[unit]) / POINTS.px;
  return pixels < 2 ? 'thin' : pixels < 3 ? 'medium' : 'thick';
}

function edge(declarations: Declarations, side: keyof Border): Edge | undefined {
  const line = declarations.get(`border-${side}-style`)?.toLowerCase() ?? 'none';
  if (line === 'none' || line === 'hidden') return undefined;
  const width = lineWidth(declarations.get(`border-${side}-width`)?.toLowerCase() ?? '');
  if (!width) return undefined;
  const style: Edge['style'] = line === 'double' || line === 'dotted' || line === 'dashed'
    ? line
    : line === 'hairline' ? 'dotted' : line.startsWith('dot-') ? 'dashed' : width;
  const color = storedColor(declarations.get(`border-${side}-color`) ?? '');
  return color ? { style, color } : { style };
}

/** What of CSS declarations a sheet style holds, or `undefined` when that is nothing. */
export function styleFromCss(declarations: Declarations, { normalWraps }: StyleOptions = {}): SheetStyle | undefined {
  const get = (name: string) => declarations.get(name)?.toLowerCase() ?? '';
  const style: SheetStyle = {};

  const numFmt = numberFormat(declarations.get('mso-number-format') ?? '');
  if (numFmt) style.numFmt = numFmt;
  const font = fontName(declarations.get('font-family') ?? '');
  if (font) style.font = font;
  const size = points(get('font-size'));
  if (size !== undefined) style.size = size;

  const weight = get('font-weight');
  if (weight === 'bold' || weight === 'bolder' || Number(weight) >= 600) style.bold = true;
  if (get('font-style') === 'italic' || get('font-style') === 'oblique') style.italic = true;
  const decoration = get('text-decoration-line').split(/\s+/);
  const excelUnderline = get('text-underline-style');
  if (decoration.includes('underline') || (excelUnderline && excelUnderline !== 'none')) style.underline = true;
  if (decoration.includes('line-through')) style.strike = true;

  const space = get('white-space');
  const breaks = get('overflow-wrap') === 'break-word' || get('word-wrap') === 'break-word';
  if (space === 'pre-wrap' || (space === 'normal' && normalWraps) || (breaks && space !== 'nowrap')) style.wrap = true;

  // Applications write black text on white on every cell, so neither is a style.
  const color = storedColor(get('color'));
  if (color && color !== '#000000') style.color = color;
  const fill = storedColor(get('background-color'));
  if (fill && fill !== '#FFFFFF') style.fill = fill;

  const align = get('text-align').replace('-webkit-', '');
  if (align === 'left' || align === 'center' || align === 'right' || align === 'justify') style.align = align;
  else if (align === 'start') style.align = 'left';
  else if (align === 'end') style.align = 'right';
  const vertical = get('vertical-align');
  // `bottom` is where a sheet puts text anyway, and applications write it on every cell.
  if (vertical === 'top') style.vAlign = 'top';
  else if (vertical === 'middle' || vertical === 'center') style.vAlign = 'middle';

  const border: Border = {};
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const found = edge(declarations, side);
    if (found) border[side] = found;
  }
  if (Object.keys(border).length) style.border = border;

  return Object.keys(style).length ? style : undefined;
}
