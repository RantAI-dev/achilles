// Colours, fills, line styles, links and level styles. A value with a part that is wrong, or with a
// key this reader does not know, is absent as a whole, as it is for the server.
import { font, hrefAllowed, id, list, oneOf, only, own, printable, record, whole } from './values';

export const SCHEME_NAMES = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'] as const;
export type SchemeName = (typeof SCHEME_NAMES)[number];
/** What a colour can call a theme colour: the scheme and the four that a colour map moves. */
export const THEME_NAMES = [...SCHEME_NAMES, 'bg1', 'tx1', 'bg2', 'tx2'] as const;
export type ThemeName = (typeof THEME_NAMES)[number];

export const ALL = 100_000;
export const MAX_LENGTH = 51_206_400;
export const MAX_ANGLE = 21_599_999;

export interface ColorValue { c: string; tint?: number; shade?: number; alpha?: number; mod?: number; off?: number }
export type FillValue =
  | { type: 'none' }
  | { type: 'solid'; color: ColorValue }
  | { type: 'gradient'; angle: number; stops: readonly (readonly [number, ColorValue])[] }
  | { type: 'image'; image: string; mode?: 'stretch' | 'cover' | 'tile'; alpha?: number };
export type Dash = 'dash' | 'dot' | 'dashDot' | 'longDash';
export type LineValue = { type: 'none' } | { type: 'solid'; color: ColorValue; width: number; dash?: Dash };
export type LinkValue = { href: string } | { page: string };

export function hex(value: unknown): string | null {
  return typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value) ? value : null;
}

const COLOR_PARTS = [['tint', 0, ALL], ['shade', 0, ALL], ['alpha', 0, ALL], ['mod', 0, 1_000_000], ['off', -100_000, 100_000]] as const;

const COLOR_KEYS = ['c', ...COLOR_PARTS.map(([key]) => key)];

export function color(value: unknown): ColorValue | null {
  const map = only(value, COLOR_KEYS);
  if (!map) return null;
  const base = own(map, 'c');
  const c = hex(base) ?? oneOf(base, THEME_NAMES);
  if (c === null) return null;
  const out: ColorValue = { c };
  for (const [key, min, max] of COLOR_PARTS) {
    const part = own(map, key);
    if (part === undefined) continue;
    const number = whole(part, min, max);
    if (number === null) return null;
    out[key] = number;
  }
  return out;
}

const FILL_KEYS = {
  none: ['type'],
  solid: ['type', 'color'],
  gradient: ['type', 'angle', 'stops'],
  image: ['type', 'image', 'mode', 'alpha'],
} as const;

export function fill(value: unknown): FillValue | null {
  const type = oneOf(record(value)?.type, ['none', 'solid', 'gradient', 'image']);
  const map = type && only(value, FILL_KEYS[type]);
  if (!map) return null;
  switch (type) {
    case 'none':
      return { type: 'none' };
    case 'solid': {
      const paint = color(own(map, 'color'));
      return paint && { type: 'solid', color: paint };
    }
    case 'gradient': {
      const angle = whole(own(map, 'angle'), 0, MAX_ANGLE);
      const stops = gradientStops(own(map, 'stops'));
      return angle === null || !stops ? null : { type: 'gradient', angle, stops };
    }
    case 'image': {
      const image = id(own(map, 'image'));
      if (image === null) return null;
      const out: FillValue = { type: 'image', image };
      if (Object.hasOwn(map, 'mode')) {
        const mode = oneOf(map.mode, ['stretch', 'cover', 'tile']);
        if (!mode) return null;
        out.mode = mode;
      }
      if (Object.hasOwn(map, 'alpha')) {
        const alpha = whole(map.alpha, 0, ALL);
        if (alpha === null) return null;
        out.alpha = alpha;
      }
      return out;
    }
  }
}

function gradientStops(value: unknown): (readonly [number, ColorValue])[] | null {
  const items = list(value, 2, 10);
  if (!items) return null;
  const stops: (readonly [number, ColorValue])[] = [];
  for (const item of items) {
    const pair = list(item, 2, 2);
    const place = pair && whole(pair[0], 0, ALL);
    const paint = pair && color(pair[1]);
    if (place === null || !paint || (stops.length > 0 && stops[stops.length - 1][0] > place)) return null;
    stops.push([place, paint]);
  }
  return stops;
}

export function line(value: unknown): LineValue | null {
  const map = only(value, ['type', 'color', 'width', 'dash']);
  if (!map) return null;
  if (own(map, 'type') === 'none') return Object.keys(map).length === 1 ? { type: 'none' } : null;
  if (own(map, 'type') !== 'solid') return null;
  const paint = color(own(map, 'color'));
  const width = whole(own(map, 'width'), 0, 20_116_800);
  if (!paint || width === null) return null;
  const out: LineValue = { type: 'solid', color: paint, width };
  if (Object.hasOwn(map, 'dash')) {
    const dash = oneOf(map.dash, ['dash', 'dot', 'dashDot', 'longDash']);
    if (!dash) return null;
    out.dash = dash;
  }
  return out;
}

export function link(value: unknown): LinkValue | null {
  const map = only(value, ['href', 'page']);
  if (!map) return null;
  const hasHref = Object.hasOwn(map, 'href');
  if (hasHref === Object.hasOwn(map, 'page')) return null;
  if (hasHref) return typeof map.href === 'string' && hrefAllowed(map.href) ? { href: map.href } : null;
  const page = id(map.page);
  return page === null ? null : { page };
}

export type Align = 'left' | 'center' | 'right' | 'justify';
export type ListKind = 'none' | 'bullet' | 'number';
export type Numbering = '1.' | '1)' | 'a.' | 'a)' | 'A.' | 'A)' | 'i.' | 'I.';

/** The properties a level style and a paragraph share. */
export interface ParagraphProps {
  align?: Align; list?: ListKind; bullet?: string; numbering?: Numbering; indent?: number; hanging?: number;
  lineSpacing?: number; spaceBefore?: number; spaceAfter?: number;
}
export interface LevelStyle extends ParagraphProps {
  size?: number; font?: string; color?: ColorValue; bold?: boolean; italic?: boolean; underline?: boolean; strike?: boolean;
}

export const fontSize = (value: unknown): number | null => whole(value, 100, 400_000);
const length = (value: unknown): number | null => whole(value, 0, MAX_LENGTH);
const space = (value: unknown): number | null => whole(value, 0, 158_400);
const toggle = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);

export const PARAGRAPH_RULES: { [K in keyof Required<ParagraphProps>]: (value: unknown) => NonNullable<ParagraphProps[K]> | null } = {
  align: (value) => oneOf(value, ['left', 'center', 'right', 'justify']),
  list: (value) => oneOf(value, ['none', 'bullet', 'number']),
  bullet: (value) => printable(value, 4),
  numbering: (value) => oneOf(value, ['1.', '1)', 'a.', 'a)', 'A.', 'A)', 'i.', 'I.']),
  indent: length,
  hanging: length,
  lineSpacing: (value) => whole(value, 10_000, 1_000_000),
  spaceBefore: space,
  spaceAfter: space,
};

const LEVEL_RULES: { [K in keyof Required<LevelStyle>]: (value: unknown) => NonNullable<LevelStyle[K]> | null } = {
  ...PARAGRAPH_RULES,
  size: fontSize,
  font,
  color,
  bold: toggle,
  italic: toggle,
  underline: toggle,
  strike: toggle,
};

function levelStyle(value: unknown): LevelStyle | null {
  const map = record(value);
  if (!map) return null;
  const style: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(map)) {
    const found = Object.hasOwn(LEVEL_RULES, key) ? LEVEL_RULES[key as keyof LevelStyle](item) : null;
    if (found === null) return null;
    style[key] = found;
  }
  return style;
}

/** 1 to 9 maps, for levels 0 to 8. */
export function levels(value: unknown): LevelStyle[] | null {
  const styles = list(value, 1, 9)?.map(levelStyle);
  return styles && styles.every((style) => style !== null) ? (styles as LevelStyle[]) : null;
}
