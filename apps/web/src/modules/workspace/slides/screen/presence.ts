// What a person shows the others of where they are and what they do, and the check of what
// another client sent.
import * as Y from 'yjs';
import { toneForSeed } from '../../../../lib/calendarTone';
import { readCursor } from '../../docs/carets/cursorState';
import { PEER_TONES } from '../../sheets/grid/theme';
import type { Page, SlideElement } from '../deck';
import type { Peer } from '../edit/Peers';
import type { Placement, Placements } from '../edit/transform';
import type { BodyPlace } from '../model/deckModel';
import type { TextPeer } from '../text/peers';
import type { Mark } from './FilmStrip';

type Turned = [x: number, y: number, w: number, h: number, rot: number];
export type Drag = { by: [number, number] } | { to: Record<string, Turned> };
export interface Cursor {
  body: string;
  anchor: unknown;
  head: unknown;
}
export interface Presence {
  page: string;
  sel?: string[];
  drag?: Drag;
  cursor?: Cursor;
}

/** The server closes the connection of whoever sends more. */
const LIMIT_BYTES = 4096;
const MAX_SELECTED = 50;
const MAX_TURNED = 20;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** An element, a cell of it, or the notes. A cell's key is `row:column:nonce`. */
const BODY = /^[A-Za-z0-9_-]{1,64}(\/[A-Za-z0-9_:-]{1,200})?$/;

export const bodyName = (place: BodyPlace): string =>
  'notes' in place ? 'notes' : place.cell === undefined ? place.element : `${place.element}/${place.cell}`;

/** How far a box was moved, or `null` when more than its place changed. */
function moveOf(element: SlideElement | undefined, to: Placement): [number, number] | null {
  if (!element) return null;
  const [x, y, w, h] = element.frame;
  const flip = `${element.flipH ? 'h' : ''}${element.flipV ? 'v' : ''}`;
  if (to.frame[2] !== w || to.frame[3] !== h || to.rot !== element.rot || (to.flip ?? '') !== flip) return null;
  return [to.frame[0] - x, to.frame[1] - y];
}

export function dragOf(own: readonly SlideElement[], places: Placements): Drag | undefined {
  const moved = Object.entries(places).map(([id, to]) => ({ id, to, by: moveOf(own.find((element) => element.id === id), to) }));
  const [first] = moved;
  if (!first) return undefined;
  const { by } = first;
  if (by && moved.every((box) => box.by?.[0] === by[0] && box.by[1] === by[1])) return { by };
  if (moved.length > MAX_TURNED) return undefined;
  return { to: Object.fromEntries(moved.map(({ id, to }) => [id, [...to.frame, to.rot] as Turned])) };
}

const bytes = (state: Presence) => new TextEncoder().encode(JSON.stringify(state)).length;

/** The state as it may be sent: without the drag, then without the selection, or not at all. */
export function fitted({ page, sel, drag, cursor }: Presence): Presence | null {
  const state: Presence = { page };
  if (sel?.length) state.sel = sel.slice(0, MAX_SELECTED);
  if (drag) state.drag = drag;
  if (cursor) state.cursor = cursor;
  if (bytes(state) > LIMIT_BYTES) delete state.drag;
  if (bytes(state) > LIMIT_BYTES) delete state.sel;
  return bytes(state) > LIMIT_BYTES ? null : state;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
const numbers = <T extends number[]>(value: unknown, length: T['length']): value is T =>
  Array.isArray(value) && value.length === length && value.every((each) => Number.isFinite(each));

function readDrag(value: unknown): Drag | undefined {
  if (!isObject(value)) return undefined;
  if (numbers<[number, number]>(value.by, 2)) return { by: value.by };
  if (!isObject(value.to)) return undefined;
  const to = Object.entries(value.to).filter((entry): entry is [string, Turned] => isId(entry[0]) && numbers<Turned>(entry[1], 5));
  return to.length ? { to: Object.fromEntries(to.slice(0, MAX_TURNED)) } : undefined;
}

function readTextCursor(value: unknown): Cursor | undefined {
  if (!isObject(value)) return undefined;
  const { body, anchor, head } = value;
  if (typeof body !== 'string' || !BODY.test(body)) return undefined;
  const caret = readCursor({ cursor: { anchor, head } });
  // Through text and back: Yjs puts its own objects into the JSON, which a reader of plain data refuses.
  const plain = (position: Y.RelativePosition): unknown => JSON.parse(JSON.stringify(Y.relativePositionToJSON(position)));
  return caret ? { body, anchor: plain(caret.anchor), head: plain(caret.head) } : undefined;
}

/** `null` without a page: every other part is left out on its own when it is wrong. */
export function readPresence(state: unknown): Presence | null {
  if (!isObject(state) || !isId(state.page)) return null;
  const read: Presence = { page: state.page };
  const sel = Array.isArray(state.sel) ? state.sel.filter(isId).slice(0, MAX_SELECTED) : [];
  const drag = readDrag(state.drag);
  const cursor = readTextCursor(state.cursor);
  if (sel.length) read.sel = sel;
  if (drag) read.drag = drag;
  if (cursor) read.cursor = cursor;
  return read;
}

/** Someone else with the deck open. */
export interface Person {
  connId: string;
  userId: string;
  name: string;
  at: Presence;
}

const toneOf = (userId: string) => toneForSeed(userId);

/** Who is on which slide. */
export function marksOf(people: Iterable<Person>): ReadonlyMap<string, readonly Mark[]> {
  const marks = new Map<string, Mark[]>();
  for (const { connId, userId, name, at } of people) {
    marks.set(at.page, [...(marks.get(at.page) ?? []), { id: connId, name, tone: toneOf(userId) }]);
  }
  return marks;
}

/** Where the dragged boxes of another person are now. */
function framesOf(page: Page, { sel = [], drag }: Presence): Placements | undefined {
  if (!drag) return undefined;
  const places: [string, Placement][] = [];
  for (const element of page.elements) {
    if (element.from !== page.type) continue;
    const flip = element.flipH ? (element.flipV ? 'hv' : 'h') : element.flipV ? 'v' : null;
    if ('to' in drag) {
      const to = Object.hasOwn(drag.to, element.id) ? drag.to[element.id] : undefined;
      if (to) places.push([element.id, { frame: [to[0], to[1], to[2], to[3]], rot: to[4], flip }]);
    } else if (sel.includes(element.id)) {
      const [x, y, w, h] = element.frame;
      places.push([element.id, { frame: [x + drag.by[0], y + drag.by[1], w, h], rot: element.rot, flip }]);
    }
  }
  return Object.fromEntries(places);
}

/** The others on this slide, as the boxes show them. */
export function peersOn(people: Iterable<Person>, page: Page): Peer[] {
  return [...people]
    .filter((person) => person.at.page === page.id)
    .map(({ connId, userId, name, at }) => {
      const frames = framesOf(page, at);
      const ids = [...new Set([...(at.sel ?? []), ...Object.keys(frames ?? {})])];
      return { id: connId, name, tone: PEER_TONES.indexOf(toneOf(userId)), ids, frames };
    });
}

/** The carets of the others in one text. */
export function caretsIn(people: Iterable<Person>, place: BodyPlace): TextPeer[] {
  const body = bodyName(place);
  return [...people].flatMap(({ connId, userId, name, at: { page, cursor } }) =>
    page === place.page && cursor?.body === body ? [{ connId, userId, name, caret: { anchor: cursor.anchor, head: cursor.head } }] : [],
  );
}
