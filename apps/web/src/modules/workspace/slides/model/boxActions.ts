// The actions on the boxes of one slide, layout or master.
import type * as Y from 'yjs';
import type { Frame, SlideElement } from '../deck';
import type { BoxFormat, Flip, NewPicture, Placed, Planned, View } from './actions';
import { Build, EMPTY, newId, type BoxSpec } from './build';
import { copyBox, kindOf, ordered, type Ordered } from './copy';
import { frame as frameRule, imageEntry } from './keyValues';
import { BOX_RULES, type Values } from './keys';
import { roomAt } from './order';
import { sharedMap } from './raw';
import { LINE_NAMES, SHAPE_NAMES } from './shapes';
import { cleanName } from './slideActions';
import { scaleTracks } from './tableScale';
import { MAX_LENGTH } from './styleValues';
import { same } from './values';
import { change, setting, sizeOf, type Write } from './writer';

/** The elements of a page that is shown, the deleted ones too. */
export function elementsOf(view: View, page: string): { map: Y.Map<unknown>; all: Ordered[]; live: Ordered[] } | null {
  if (!view.read.page(page)) return null;
  const map = sharedMap(view.doc.getMap<Y.Map<unknown>>('pages').get(page)!.get('elements'));
  if (!map) return null;
  const all = ordered(map);
  return { map, all, live: all.filter((element) => element.map.get('deleted') !== true && kindOf(element.map)) };
}

/** What a page shows of its own elements, by id. */
export const shownOn = (view: View, page: string): Map<string, SlideElement> => {
  const shown = view.read.page(page);
  return new Map((shown?.elements ?? []).filter((element) => element.from === shown!.type).map((element) => [element.id, element]));
};

const MAX_TURN = 21_600_000;
const held = (value: number, min: number) => Math.min(MAX_LENGTH, Math.max(min, Math.round(value))) + 0;

/** A frame of the document; `null` when a part is no number. */
export function frameOf(value: Frame): Frame | null {
  const [x, y, w, h] = value;
  if (![x, y, w, h].every(Number.isFinite)) return null;
  return [held(x, -MAX_LENGTH), held(y, -MAX_LENGTH), held(w, 0), held(h, 0)];
}

const turnOf = (value: number): number => (Number.isFinite(value) ? ((Math.round(value) % MAX_TURN) + MAX_TURN) % MAX_TURN : 0);

/** New elements on top of a page: made hidden, then shown. */
export function onTop<T>(view: View, page: string, result: T, ids: string[], specs: BoxSpec[], first: Write[] = [], images = 0): Planned<T> {
  const elements = elementsOf(view, page);
  const room = elements && roomAt(elements.all, elements.all.length, specs.length, view.random);
  if (!elements || !room) return null;
  const build = new Build();
  const made = specs.map((spec, at) => build.box(elements.map, ids[at], { ...spec, values: { ...spec.values, pos: room.made[at], deleted: true } }));
  return {
    result,
    writes: [...first, ...build.writes, ...room.shifts, ...made.map((element) => change(() => element.delete('deleted')))],
    adds: {
      elements: specs.length,
      cells: specs.reduce((sum, spec) => sum + (spec.table?.cells.length ?? 0), 0),
      images,
      blocks: build.blocks,
      bytes: build.bytes,
      onPage: new Map([[page, specs.length]]),
    },
  };
}

function addBox(view: View, page: string, at: Frame, values: Values, body?: BoxSpec['body'], first: Write[] = [], images = 0): Planned<string | null> {
  const frame = frameOf(at);
  if (!frame) return null;
  const id = newId();
  return onTop<string | null>(view, page, id, [id], [{ values: { ...values, frame }, body }], first, images);
}

export const planAddText = (view: View, page: string, frame: Frame): Planned<string | null> =>
  addBox(view, page, frame, { kind: 'text' }, [EMPTY]);

/** Filled with the first accent, its text light and in the middle. */
const SHAPE_STYLE = {
  fill: { type: 'solid', color: { c: 'accent1' } },
  stroke: { type: 'solid', color: { c: 'accent1', shade: 50_000 }, width: 12_700 },
  vAlign: 'middle',
  levels: [{ color: { c: 'lt1' }, align: 'center' }],
};

export const planAddShape = (view: View, page: string, geom: string, frame: Frame): Planned<string | null> =>
  SHAPE_NAMES.has(geom) ? addBox(view, page, frame, { kind: 'shape', geom, ...structuredClone(SHAPE_STYLE) }, [EMPTY]) : null;

export function planAddLine(view: View, page: string, geom: string, frame: Frame, flip: Flip): Planned<string | null> {
  if (!LINE_NAMES.has(geom)) return null;
  const stroke = { type: 'solid', color: { c: 'tx1' }, width: 12_700 };
  return addBox(view, page, frame, { kind: 'line', geom, stroke, ...(flip ? { flip } : {}) });
}

/** The id of a picture among `images`, and the write that makes its entry where none is. */
export function imageOf(view: View, { src, width, height }: NewPicture): { image: string; first: Write[] } | null {
  const entry = [src, width, height];
  if (!imageEntry(entry)) return null;
  // One picture used twice has one entry.
  const images = view.doc.getMap('images');
  const stored = [...images].find(([, value]) => same(value, entry))?.[0];
  const image = stored ?? newId();
  const first: Write[] = stored ? [] : [{ tracked: false, bytes: sizeOf(entry), sets: 1, run: () => void images.set(image, entry) }];
  return { image, first };
}

export function planAddImage(view: View, page: string, picture: NewPicture, frame: Frame): Planned<string | null> {
  const found = imageOf(view, picture);
  return found && addBox(view, page, frame, { kind: 'image', image: found.image }, undefined, found.first, found.first.length);
}

export function planDuplicate(view: View, page: string, ids: readonly string[], by: readonly [number, number]): Planned<string[]> {
  const elements = elementsOf(view, page);
  if (!elements) return null;
  const shown = shownOn(view, page);
  const groups = new Map<string, string>();
  const specs = elements.live.filter((element) => ids.includes(element.id)).flatMap((element): BoxSpec[] => {
    const own = frameRule(element.map.get('frame'));
    const seen = shown.get(element.id);
    // A placeholder without a frame of its own is copied to where it is seen.
    const from = own ?? seen?.frame;
    const frame = from && frameOf([from[0] + by[0], from[1] + by[1], from[2], from[3]]);
    const turned = !own && seen && kindOf(element.map) !== 'table'
      ? { ...(seen.rot ? { rot: seen.rot } : {}), ...(flipOf(seen) ? { flip: flipOf(seen) } : {}) }
      : {};
    const spec = frame ? copyBox(element.map, groups, { frame, ...turned }) : null;
    return spec ? [spec] : [];
  });
  if (specs.length === 0) return null;
  const copies = specs.map(newId);
  return onTop(view, page, copies, copies, specs);
}

export function planRemove(view: View, page: string, ids: readonly string[]): Planned<undefined> {
  const found = elementsOf(view, page)?.live.filter((element) => ids.includes(element.id)) ?? [];
  return {
    result: undefined,
    writes: found.map(({ map }) => change(() => map.set('deleted', true))),
    adds: { onPage: new Map([[page, -found.length]]) },
  };
}

export const flipOf = ({ flipH, flipV }: SlideElement): Flip => (flipH ? (flipV ? 'hv' : 'h') : flipV ? 'v' : null);

/** One write that sets each key to its value, or deletes it for `undefined`. */
export function patch(map: Y.Map<unknown>, keys: [string, unknown][]): Write[] {
  if (keys.length === 0) return [];
  const run = () => keys.forEach(([key, value]) => (value === undefined ? map.delete(key) : map.set(key, value)));
  const set = keys.filter(([, value]) => value !== undefined);
  const write = set.length > 0 ? setting(run, set, set.length) : change(run);
  // Each key is a place of its own, also one that is deleted (W11).
  return [{ ...write, places: keys.length }];
}

export function planPlace(view: View, page: string, changes: ReadonlyMap<string, Placed>): Planned<undefined> {
  const elements = elementsOf(view, page);
  if (!elements) return null;
  const shown = shownOn(view, page);
  const writes = elements.live.flatMap(({ id, map }) => {
    const to = changes.get(id);
    const frame = to && frameOf(to.frame);
    if (!to || !frame) return [];
    const turns = kindOf(map) !== 'table';
    const rot = turns ? turnOf(to.rot) : 0;
    const flip = turns ? to.flip : null;
    const seen = shown.get(id);
    // A placeholder that was not moved keeps taking its place from its layout (W7).
    if (!frameRule(map.get('frame')) && seen && same(seen.frame, frame) && seen.rot === rot && flipOf(seen) === flip) return [];
    // A table that only moves writes its frame alone.
    const now = frameRule(map.get('frame')) ?? seen?.frame;
    const next: [number, number, number, number] = [...frame];
    const sized: Write[] = [];
    if (!turns && now) {
      for (const [at, lines] of [[2, 'cols'], [3, 'rows']] as const) {
        if (next[at] === now[at]) continue;
        const scaled = scaleTracks(map.get(lines), next[at]);
        sized.push(...scaled.writes);
        next[at] = scaled.total;
      }
    }
    const keys: [string, unknown][] = same(map.get('frame'), next) ? [] : [['frame', next]];
    for (const [key, value] of [['rot', rot || undefined], ['flip', flip ?? undefined]] as const) {
      if (turns && map.get(key) !== value) keys.push([key, value]);
    }
    return [...sized, ...patch(map, keys)];
  });
  return { result: undefined, writes };
}

const FORMAT_KEYS = ['fill', 'stroke', 'vAlign', 'inset', 'fit', 'ends', 'geom', 'adjust', 'crop', 'alpha', 'link', 'alt', 'name'] as const;

/** Alternative text keeps its line feeds. */
const cleanAlt = (value: string): string => value.replace(/(?!\n)\p{Cc}/gu, '').slice(0, 1024).replace(/[\uD800-\uDBFF]$/, '');

export function planFormat(view: View, page: string, ids: readonly string[], format: BoxFormat): Planned<undefined> {
  const found = elementsOf(view, page)?.live.filter((element) => ids.includes(element.id)) ?? [];
  const writes = found.flatMap(({ map }) => {
    const kind = kindOf(map)!;
    const rules = BOX_RULES[kind];
    const keys: [string, unknown][] = [];
    for (const key of FORMAT_KEYS) {
      let value: unknown = format[key];
      if (value === undefined || !Object.hasOwn(rules, key)) continue;
      if (typeof value === 'string' && (key === 'name' || key === 'alt')) value = (key === 'name' ? cleanName : cleanAlt)(value) || null;
      if (value === null) {
        if (map.has(key) && !(key === 'geom' && kind === 'shape')) keys.push([key, undefined]);
      } else if (rules[key](value) !== null && !same(map.get(key), value)) keys.push([key, structuredClone(value)]);
    }
    // The handles of one shape mean nothing on another.
    if (keys.some(([key]) => key === 'geom') && format.adjust === undefined && map.has('adjust')) keys.push(['adjust', undefined]);
    return patch(map, keys);
  });
  return { result: undefined, writes };
}
