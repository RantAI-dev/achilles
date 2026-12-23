// The values of the other keys of the settings, the images, the pages, the elements and the cells.
import type { LineEnd, PlaceholderRole } from '../deck';
import { ALL, hex, MAX_LENGTH, SCHEME_NAMES, type SchemeName } from './styleValues';
import { font, id, list, oneOf, only, own, whole } from './values';

export const ROLES: readonly PlaceholderRole[] = ['title', 'centerTitle', 'subtitle', 'body', 'object', 'picture', 'date', 'footer', 'number'];
const LINE_ENDS: readonly LineEnd[] = ['none', 'triangle', 'stealth', 'diamond', 'oval', 'arrow'];

/** A list of `count` whole numbers from `min` to `max`. */
function numbers(value: unknown, count: number, min: number, max: number): number[] | null {
  const items = list(value, count, count);
  const out = items?.map((item) => whole(item, min, max));
  return out && out.every((n) => n !== null) ? (out as number[]) : null;
}

export type Quad = readonly [number, number, number, number];

export function frame(value: unknown): Quad | null {
  const found = numbers(value, 4, -MAX_LENGTH, MAX_LENGTH);
  return found && found[2] >= 0 && found[3] >= 0 ? (found as unknown as Quad) : null;
}

export const inset = (value: unknown): Quad | null => numbers(value, 4, 0, MAX_LENGTH) as Quad | null;

export function crop(value: unknown): Quad | null {
  const found = numbers(value, 4, -1_000_000, ALL);
  return found && found[0] + found[2] < ALL && found[1] + found[3] < ALL ? (found as unknown as Quad) : null;
}

export function placeholder(value: unknown): readonly [PlaceholderRole, number] | null {
  const pair = list(value, 2, 2);
  const role = pair && oneOf(pair[0], ROLES);
  const index = pair && whole(pair[1], 0, 4_294_967_295);
  return role && index !== null ? [role, index] : null;
}

export function adjust(value: unknown): readonly number[] | null {
  const items = list(value, 1, 8);
  return items && numbers(items, items.length, -2_147_483_648, 2_147_483_647);
}

export function ends(value: unknown): readonly [LineEnd, LineEnd] | null {
  const pair = list(value, 2, 2);
  const start = pair && oneOf(pair[0], LINE_ENDS);
  const end = pair && oneOf(pair[1], LINE_ENDS);
  return start && end ? [start, end] : null;
}

export type Fit = 'none' | 'grow' | readonly [number, number];

export function fit(value: unknown): Fit | null {
  if (typeof value === 'string') return oneOf(value, ['none', 'grow'] as const);
  const pair = list(value, 2, 2);
  const scale = pair && whole(pair[0], 1_000, ALL);
  const cut = pair && whole(pair[1], 0, ALL);
  return scale !== null && cut !== null ? [scale, cut] : null;
}

export interface Transition { type: 'none' | 'fade' | 'push' | 'wipe'; ms?: number }

export function transition(value: unknown): Transition | null {
  const map = only(value, ['type', 'ms']);
  const type = map && oneOf(own(map, 'type'), ['none', 'fade', 'push', 'wipe']);
  if (!map || !type) return null;
  if (!Object.hasOwn(map, 'ms')) return { type };
  const ms = whole(map.ms, 100, 10_000);
  return ms === null ? null : { type, ms };
}

export function spanTo(value: unknown): readonly [string, string] | null {
  const pair = list(value, 2, 2);
  const row = pair && id(pair[0]);
  const col = pair && id(pair[1]);
  return row !== null && col !== null ? [row, col] : null;
}

export const slideSize = (value: unknown): readonly [number, number] | null =>
  numbers(value, 2, 914_400, MAX_LENGTH) as [number, number] | null;

/** An entry of `images`: `[src, width, height]`. */
export function imageEntry(value: unknown): readonly [string, number, number] | null {
  const items = list(value, 3, 3);
  if (!items) return null;
  const [src, width, height] = items;
  if (typeof src !== 'string' || !/^\/v1\/blobs\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(src)) return null;
  const size = numbers([width, height], 2, 1, 16_384);
  return size && [src, size[0], size[1]];
}

export type ColorScheme = Readonly<Record<SchemeName, string>>;

export function colorScheme(value: unknown): ColorScheme | null {
  const map = only(value, SCHEME_NAMES);
  if (!map || !SCHEME_NAMES.every((key) => hex(own(map, key)) !== null)) return null;
  return Object.fromEntries(SCHEME_NAMES.map((key) => [key, map[key] as string])) as ColorScheme;
}

export const COLOR_MAP_KEYS = ['bg1', 'tx1', 'bg2', 'tx2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'] as const;
export type ColorMap = Readonly<Partial<Record<(typeof COLOR_MAP_KEYS)[number], SchemeName>>>;

export function colorMap(value: unknown): ColorMap | null {
  const map = only(value, COLOR_MAP_KEYS);
  if (!map) return null;
  const out: Record<string, SchemeName> = {};
  for (const key of COLOR_MAP_KEYS) {
    if (!Object.hasOwn(map, key)) continue;
    const to = oneOf(map[key], SCHEME_NAMES);
    if (!to) return null;
    out[key] = to;
  }
  return out;
}

export interface Fonts { major: string; minor: string }

export function fonts(value: unknown): Fonts | null {
  const map = only(value, ['major', 'minor']);
  if (!map) return null;
  const major = font(own(map, 'major'));
  const minor = font(own(map, 'minor'));
  const real = (name: string | null) => name !== null && name !== '+major' && name !== '+minor';
  return real(major) && real(minor) ? { major: major as string, minor: minor as string } : null;
}
