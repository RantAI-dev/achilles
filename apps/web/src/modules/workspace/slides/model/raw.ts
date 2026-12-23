// The things of a document as a reader takes them: each key read by its rule (R1), shared types kept
// as they are. Nothing here looks at another thing.
import * as Y from 'yjs';
import type { LineEnd, PlaceholderRole } from '../deck';
import { COL_SIZE, ROW_SIZE } from './defaults';
import * as rule from './keyValues';
import type { ColorMap, ColorScheme, Fit, Fonts, Quad, Transition } from './keyValues';
import { LINE_NAMES, SHAPE_NAMES } from './shapes';
import { fill, levels, line, link, MAX_ANGLE, MAX_LENGTH, type FillValue, type LevelStyle, type LineValue, type LinkValue } from './styleValues';
import { alt, id, isId, name, oneOf, position, whole } from './values';

export type PageType = 'slide' | 'layout' | 'master';
export type Kind = 'text' | 'shape' | 'line' | 'image' | 'table';

export interface Track { id: string; pos: string; size: number; deleted: boolean }
export type Side = 'top' | 'right' | 'bottom' | 'left';
export interface CellEntry {
  key: string; row: string; col: string;
  body: Y.XmlFragment | null;
  fill: FillValue | null;
  vAlign: 'top' | 'middle' | 'bottom' | null;
  inset: Quad | null;
  spanTo: readonly [string, string] | null;
  borders: Record<Side, LineValue | null>;
}

export interface RawElement {
  id: string; kind: Kind; pos: string; deleted: boolean;
  ph: readonly [PlaceholderRole, number] | null;
  frame: Quad | null; rot: number | null; flip: 'h' | 'v' | 'hv' | null;
  group: string | null; name: string | null; alt: string | null;
  link: LinkValue | null; fill: FillValue | null; stroke: LineValue | null;
  geom: string | null; adjust: readonly number[] | null; ends: readonly [LineEnd, LineEnd] | null;
  image: string | null; crop: Quad | null; alpha: number | null;
  inset: Quad | null; vAlign: 'top' | 'middle' | 'bottom' | null; fit: Fit | null; levels: LevelStyle[] | null;
  body: Y.XmlFragment | null;
  headerRow: boolean; rows: Track[]; cols: Track[]; cells: CellEntry[];
}

export interface RawPage {
  id: string; type: PageType; pos: string; parent: string | null; deleted: boolean; hidden: boolean; hideParent: boolean;
  name: string | null; bg: FillValue | null; transition: Transition | null;
  colors: ColorScheme | null; colorMap: ColorMap | null; fonts: Fonts | null;
  titleStyle: LevelStyle[] | null; bodyStyle: LevelStyle[] | null; otherStyle: LevelStyle[] | null;
  notes: Y.XmlFragment | null;
  elements: Map<string, RawElement>;
}

export const fragment = (value: unknown): Y.XmlFragment | null =>
  value instanceof Y.XmlFragment && !(value instanceof Y.XmlElement) ? value : null;
export const sharedMap = (value: unknown): Y.Map<unknown> | null => (value instanceof Y.Map ? value : null);

const entries = (value: unknown): [string, Y.Map<unknown>][] =>
  [...(sharedMap(value)?.entries() ?? [])].filter((entry): entry is [string, Y.Map<unknown>] => entry[1] instanceof Y.Map);

const V_ALIGNS = ['top', 'middle', 'bottom'] as const;

/** A page without its elements, `null` when its type is none this reader knows. */
export function readPage(pageId: string, map: Y.Map<unknown>): Omit<RawPage, 'elements'> | null {
  const type = oneOf(map.get('type'), ['slide', 'layout', 'master']);
  if (!type || !isId(pageId)) return null;
  const slide = type === 'slide';
  const master = type === 'master';
  return {
    id: pageId,
    type,
    pos: position(map.get('pos')) ?? '',
    parent: master ? null : id(map.get('parent')),
    deleted: map.get('deleted') === true,
    hidden: slide && map.get('hidden') === true,
    hideParent: !master && map.get('hideParent') === true,
    name: name(map.get('name')),
    bg: fill(map.get('bg')),
    transition: slide ? rule.transition(map.get('transition')) : null,
    colors: master ? rule.colorScheme(map.get('colors')) : null,
    colorMap: rule.colorMap(map.get('colorMap')),
    fonts: master ? rule.fonts(map.get('fonts')) : null,
    titleStyle: master ? levels(map.get('titleStyle')) : null,
    bodyStyle: master ? levels(map.get('bodyStyle')) : null,
    otherStyle: master ? levels(map.get('otherStyle')) : null,
    notes: slide ? fragment(map.get('notes')) : null,
  };
}

/** A shape name that is not known is read as `rect`, which has no numbers of its own. */
function geometry(kind: Kind, value: unknown, adjust: unknown): Pick<RawElement, 'geom' | 'adjust'> {
  if (kind !== 'shape' && kind !== 'line' && kind !== 'image') return { geom: null, adjust: null };
  const names = kind === 'line' ? LINE_NAMES : SHAPE_NAMES;
  if (typeof value === 'string' && !names.has(value)) return { geom: kind === 'line' ? 'straight' : 'rect', adjust: null };
  return { geom: typeof value === 'string' ? value : null, adjust: rule.adjust(adjust) };
}

export function readElement(elementId: string, map: Y.Map<unknown>, cell: (key: string, map: Y.Map<unknown>) => CellEntry | null): RawElement | null {
  const kind = oneOf(map.get('kind'), ['text', 'shape', 'line', 'image', 'table']);
  if (!kind || !isId(elementId)) return null;
  const words = kind === 'text' || kind === 'shape';
  const boxed = kind !== 'line';
  const turns = kind !== 'table';
  const image = kind === 'image';
  const table = kind === 'table';
  const read = <T>(applies: boolean, key: string, by: (value: unknown) => T): T | null => (applies ? by(map.get(key)) : null);
  return {
    id: elementId,
    kind,
    pos: position(map.get('pos')) ?? '',
    deleted: map.get('deleted') === true,
    ph: read(boxed, 'ph', rule.placeholder),
    frame: rule.frame(map.get('frame')),
    rot: read(turns, 'rot', (v) => whole(v, 0, MAX_ANGLE)),
    flip: read(turns, 'flip', (v) => oneOf(v, ['h', 'v', 'hv'])),
    group: id(map.get('group')),
    name: name(map.get('name')),
    alt: alt(map.get('alt')),
    link: read(words || image, 'link', link),
    fill: read(words || table, 'fill', fill),
    stroke: read(turns, 'stroke', line),
    ...geometry(kind, map.get('geom'), map.get('adjust')),
    ends: read(kind === 'line', 'ends', rule.ends),
    image: read(image, 'image', id),
    crop: read(image, 'crop', rule.crop),
    alpha: read(image, 'alpha', (v) => whole(v, 0, 100_000)),
    inset: read(words, 'inset', rule.inset),
    vAlign: read(words, 'vAlign', (v) => oneOf(v, V_ALIGNS)),
    fit: read(words, 'fit', rule.fit),
    levels: read(words, 'levels', levels),
    body: read(words, 'body', fragment),
    headerRow: table && map.get('headerRow') === true,
    rows: table ? readTracks(map.get('rows'), ROW_SIZE) : [],
    cols: table ? readTracks(map.get('cols'), COL_SIZE) : [],
    cells: table
      ? entries(map.get('cells')).flatMap(([key, value]) => cell(key, value) ?? [])
      : [],
  };
}

/** Rows or columns in order, the deleted ones too: a merge may end on one. */
function readTracks(value: unknown, fallback: number): Track[] {
  return entries(value)
    .filter(([trackId]) => isId(trackId))
    .map(([trackId, map]) => ({
      id: trackId,
      pos: position(map.get('pos')) ?? '',
      size: whole(map.get('size'), 1, MAX_LENGTH) ?? fallback,
      deleted: map.get('deleted') === true,
    }))
    .sort(inOrder);
}

export function readCell(key: string, map: Y.Map<unknown>): CellEntry | null {
  const parts = key.split(':');
  if (parts.length !== 3 || !parts.every(isId)) return null;
  const border = (side: string) => line(map.get(`border${side}`));
  return {
    key,
    row: parts[0],
    col: parts[1],
    body: fragment(map.get('body')),
    fill: fill(map.get('fill')),
    vAlign: oneOf(map.get('vAlign'), V_ALIGNS),
    inset: rule.inset(map.get('inset')),
    spanTo: rule.spanTo(map.get('spanTo')),
    borders: { top: border('Top'), right: border('Right'), bottom: border('Bottom'), left: border('Left') },
  };
}

/** By position, then id, byte by byte. */
export function inOrder(a: { pos: string; id: string }, b: { pos: string; id: string }): number {
  if (a.pos !== b.pos) return a.pos < b.pos ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
