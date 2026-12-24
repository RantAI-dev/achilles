// The actions on slides.
import type * as Y from 'yjs';
import type { Planned, View } from './actions';
import { Build, EMPTY, newId, type BoxSpec } from './build';
import { copySlide, kindOf, ordered, type Ordered } from './copy';
import { placeholder, transition as transitionRule, type Transition } from './keyValues';
import { SHAPE_NAMES } from './shapes';
import { roomAt } from './order';
import { same } from './values';
import { change, setting, type Write } from './writer';

const pagesOf = (view: View) => view.doc.getMap('pages');
const pageOf = (view: View, id: string) => pagesOf(view).get(id) as Y.Map<unknown>;

/** The live slides in order. */
const slidesOf = (view: View): Ordered[] =>
  view.read.slides().map(({ id }) => {
    const map = pageOf(view, id);
    return { id, pos: map.get('pos') as string, map };
  });

const chosen = (view: View, ids: readonly string[]) => slidesOf(view).filter((slide) => ids.includes(slide.id));

/** What a layout offers a slide: its placeholders, but date, footer, number and those in `but`. */
export function placeholders(layout: Y.Map<unknown>, but: ReadonlySet<string> = new Set()): [string, BoxSpec][] {
  return ordered(layout.get('elements')).flatMap(({ id, pos, map }): [string, BoxSpec][] => {
    const ph = placeholder(map.get('ph'));
    if (but.has(id) || map.get('deleted') === true || !ph || ph[0] === 'date' || ph[0] === 'footer' || ph[0] === 'number') return [];
    const source = kindOf(map);
    const kind = source === 'shape' || source === 'image' ? source : 'text';
    const geom = map.get('geom');
    const values = {
      kind, ph: [ph[0], ph[1]], pos,
      ...(kind === 'shape' ? { geom: typeof geom === 'string' && SHAPE_NAMES.has(geom) ? geom : 'rect' } : {}),
    };
    return [[newId(), kind === 'image' ? { values } : { values, body: [EMPTY] }]];
  });
}

/** The writes of new slides: all made, then those that move to make room, then all shown. */
function newSlides<T>(result: T, build: Build, made: readonly Y.Map<unknown>[], shifts: Write[], elements: number, cells = 0): Planned<T> {
  const shown = made.map((page) => change(() => page.delete('deleted')));
  return {
    result,
    writes: [...build.writes, ...shifts, ...shown],
    adds: { slides: made.length, pages: made.length, elements, cells, blocks: build.blocks, bytes: build.bytes },
  };
}

export function planAddSlide(view: View, after: string | null, layout?: string): Planned<string | null> {
  const slides = slidesOf(view);
  const at = after === null ? 0 : slides.findIndex((slide) => slide.id === after) + 1;
  if (after !== null && at === 0) return null;
  const layouts = view.read.layouts();
  const beside = view.read.slides().find((slide) => slide.id === after)?.layout;
  const parent = layouts.find((found) => found.id === (layout ?? beside ?? layouts[0]?.id))?.id;
  const room = parent === undefined ? null : roomAt(slides, at, 1, view.random);
  if (parent === undefined || !room) return null;
  const id = newId();
  const build = new Build();
  const elements = placeholders(pageOf(view, parent));
  const made = build.page(pagesOf(view), id, { values: { type: 'slide', parent, pos: room.made[0] }, notes: [EMPTY], elements });
  return newSlides(id, build, [made], room.shifts, elements.length);
}

export function planDuplicateSlides(view: View, ids: readonly string[]): Planned<string[]> {
  const slides = slidesOf(view);
  const sources = slides.filter((slide) => ids.includes(slide.id));
  if (sources.length === 0) return null;
  const room = roomAt(slides, slides.indexOf(sources[sources.length - 1]) + 1, sources.length, view.random);
  const first = view.read.layouts()[0]?.id;
  if (!room || first === undefined) return null;
  const build = new Build();
  let elements = 0;
  let cells = 0;
  const copies = sources.map((source, at) => {
    const layout = view.read.slides().find((slide) => slide.id === source.id)?.layout ?? first;
    const spec = copySlide(source.map, room.made[at], layout);
    elements += spec.elements.length;
    for (const [, box] of spec.elements) cells += box.table?.cells.length ?? 0;
    const id = newId();
    return { id, made: build.page(pagesOf(view), id, spec) };
  });
  return newSlides(copies.map((copy) => copy.id), build, copies.map((copy) => copy.made), room.shifts, elements, cells);
}

export function planDeleteSlides(view: View, ids: readonly string[]): Planned<undefined> {
  const slides = chosen(view, ids);
  return {
    result: undefined,
    writes: slides.map(({ map }) => change(() => map.set('deleted', true))),
    adds: { slides: -slides.length },
  };
}

export function planMoveSlides(view: View, ids: readonly string[], before: string | null): Planned<undefined> {
  const slides = slidesOf(view);
  const moving = slides.filter((slide) => ids.includes(slide.id));
  const rest = slides.filter((slide) => !ids.includes(slide.id));
  // A slide that is moving itself stands for the first one after it that stays.
  const from = before === null ? -1 : slides.findIndex((slide) => slide.id === before);
  const target = from < 0 ? undefined : slides.slice(from).find((slide) => !ids.includes(slide.id));
  const at = target ? rest.indexOf(target) : rest.length;
  const next = [...rest.slice(0, at), ...moving, ...rest.slice(at)];
  if (next.every((slide, place) => slide === slides[place])) return null;
  const room = roomAt(rest, at, moving.length, view.random);
  return room && {
    result: undefined,
    writes: [...moving.map(({ map }, place) => setting(() => map.set('pos', room.made[place]), room.made[place])), ...room.shifts],
  };
}

export function planSetHidden(view: View, ids: readonly string[], on: boolean): Planned<undefined> {
  return {
    result: undefined,
    writes: chosen(view, ids)
      .filter(({ map }) => (map.get('hidden') === true) !== on)
      .map(({ map }) => (on ? setting(() => map.set('hidden', true), on) : change(() => map.delete('hidden')))),
  };
}

/** A name without control characters, cut to its length without cutting a pair apart. */
export const cleanName = (value: string): string => value.replace(/\p{Cc}/gu, '').slice(0, 255).replace(/[\uD800-\uDBFF]$/, '');

export function planSetName(view: View, id: string, value: string): Planned<undefined> {
  const clean = cleanName(value);
  return {
    result: undefined,
    writes: chosen(view, [id])
      .filter(({ map }) => (map.get('name') ?? '') !== clean)
      .map(({ map }) => (clean === '' ? change(() => map.delete('name')) : setting(() => map.set('name', clean), clean))),
  };
}

export function planSetTransition(view: View, ids: readonly string[], value: Transition | null): Planned<undefined> {
  if (value !== null && !transitionRule(value)) return null;
  return {
    result: undefined,
    writes: chosen(view, ids)
      .filter(({ map }) => (value === null ? map.has('transition') : !same(map.get('transition'), value)))
      .map(({ map }) => (value === null ? change(() => map.delete('transition')) : setting(() => map.set('transition', { ...value }), value))),
  };
}
