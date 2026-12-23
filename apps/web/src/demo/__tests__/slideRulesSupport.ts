// Decks and updates for the tests of the slide rules, built with Yjs as a client builds them. The deck
// is that of crates/achilles-slides/tests/support.rs. Raw updates come from sheetRulesSupport.
import * as Y from 'yjs';
import type { DocumentRules } from '../documentRules';
import { slideRules } from '../slideRules';

export const BLOB = (n: number) => `0191a0a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
/** A blob no deck may name. */
export const FOREIGN = BLOB(99);
export const CONTEXT = { blobAllowed: (id: string) => id !== FOREIGN };
export const picture = (blob: string): unknown[] => [`/v1/blobs/${blob}`, 640, 480];

/** The client the stored deck is written by. */
export const SERVER = 2;

export type Edit = (doc: Y.Doc) => void;

/** In `Entries`, a new Map or a new text body with one empty paragraph. */
export const MAP = Symbol('map');
export const BODY = Symbol('body');
/** A value per key; `undefined` leaves the key out. */
export type Entries = Record<string, unknown>;

export const paragraph = (): Y.XmlElement => new Y.XmlElement('paragraph');

export function body(): Y.XmlFragment {
  const fragment = new Y.XmlFragment();
  fragment.insert(0, [paragraph()]);
  return fragment;
}

export function set(map: Y.Map<unknown>, key: string, value: unknown): void {
  map.set(key, value === MAP ? new Y.Map() : value === BODY ? body() : value);
}

export function make<T>(into: Y.Map<T>, id: string, entries: Entries): Y.Map<unknown> {
  const map = new Y.Map<unknown>();
  // A map of things holds Maps; a test may also put one where none belongs.
  into.set(id, map as T);
  for (const [key, value] of Object.entries(entries)) if (value !== undefined) set(map, key, value);
  return map;
}

export const colors = (): Record<string, string> =>
  Object.fromEntries(
    ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'].map((name) => [name, '#102030']),
  );

export function pageEntries(type: string): Entries {
  const own: Entries =
    type === 'slide'
      ? { parent: 'l1', notes: BODY }
      : type === 'layout'
        ? { parent: 'm1' }
        : { colors: colors(), fonts: { major: 'Inter', minor: 'Inter' } };
  return { type, pos: 'a', elements: MAP, ...own };
}

export function elementEntries(kind: string, placeholder = false): Entries {
  const own: Entries =
    kind === 'text'
      ? { body: BODY }
      : kind === 'shape'
        ? { geom: 'rect', body: BODY }
        : kind === 'image'
          ? { image: placeholder ? undefined : 'img1' }
          : kind === 'table'
            ? { rows: MAP, cols: MAP, cells: MAP }
            : {};
  return { kind, pos: 'a', ...(placeholder ? { ph: ['body', 1] } : { frame: [0, 0, 100, 100] }), ...own };
}

export const TRACK: Entries = { pos: 'a', size: 100 };
export const CELL: Entries = { body: BODY };

// ---- Places of the stored deck

export const pagesOf = (doc: Y.Doc) => doc.getMap<Y.Map<unknown>>('pages');
export const pageOf = (doc: Y.Doc, id = 's1') => pagesOf(doc).get(id)!;
export const elementsOf = (doc: Y.Doc, page = 's1') => pageOf(doc, page).get('elements') as Y.Map<Y.Map<unknown>>;
export const elementOf = (doc: Y.Doc, id: string, page = 's1') => elementsOf(doc, page).get(id)!;
export const tableOf = (doc: Y.Doc, key: 'rows' | 'cols' | 'cells') => elementOf(doc, 't1').get(key) as Y.Map<Y.Map<unknown>>;

/** A page of the deck, the row `r1`, the cell `r1:c1:n1`, or an element of `s1`. */
export function thingOf(doc: Y.Doc, name: string): Y.Map<unknown> {
  if (name === 'm1' || name === 'l1' || name === 's1') return pageOf(doc, name);
  if (name === 'row') return tableOf(doc, 'rows').get('r1')!;
  if (name === 'cell') return tableOf(doc, 'cells').get('r1:c1:n1')!;
  return elementOf(doc, name);
}

export const bodyOf = (doc: Y.Doc, element = 'e1') => elementOf(doc, element).get('body') as Y.XmlFragment;
export const lineOf = (doc: Y.Doc) => bodyOf(doc).get(0) as Y.XmlElement;
/** The run of text of the first paragraph of `e1`. */
export const runOf = (doc: Y.Doc) => lineOf(doc).get(0) as Y.XmlText;

/**
 * A master `m1`, a layout `l1` and a slide `s1` with a text `e1` that says "Hello", a placeholder
 * `h1` with a frame, a picture `p1`, a shape `sh1`, a line `ln1` and a table `t1` of rows `r1` and
 * `r2`, column `c1` and one cell each. `img1` is the one entry of `images`.
 */
export function deck(): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = SERVER;
  doc.transact(() => {
    doc.getMap('settings').set('size', [12_192_000, 6_858_000]);
    doc.getMap('images').set('img1', picture(BLOB(1)));
    make(pagesOf(doc), 'm1', pageEntries('master'));
    make(pagesOf(doc), 'l1', pageEntries('layout'));
    make(pagesOf(doc), 's1', pageEntries('slide'));
    const elements = elementsOf(doc);
    make(elements, 'e1', elementEntries('text'));
    const text = new Y.XmlText();
    lineOf(doc).insert(0, [text]);
    text.insert(0, 'Hello');
    make(elements, 'h1', { ...elementEntries('text', true), frame: [0, 0, 10, 10] });
    make(elements, 'p1', elementEntries('image'));
    make(elements, 'sh1', elementEntries('shape'));
    make(elements, 'ln1', elementEntries('line'));
    make(elements, 't1', elementEntries('table'));
    make(tableOf(doc, 'rows'), 'r1', TRACK);
    make(tableOf(doc, 'rows'), 'r2', TRACK);
    make(tableOf(doc, 'cols'), 'c1', TRACK);
    make(tableOf(doc, 'cells'), 'r1:c1:n1', CELL);
    make(tableOf(doc, 'cells'), 'r2:c1:n2', CELL);
  });
  return doc;
}

// ---- Clients and updates

export function copyOf(doc: Y.Doc, client?: number): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  // After the state: Yjs replaces an id that an applied update already uses.
  if (client !== undefined) copy.clientID = client;
  return copy;
}

/** The update `edit` makes on `doc`, as a client would send it. */
export function change(doc: Y.Doc, edit: Edit): Uint8Array {
  const before = Y.encodeStateVector(doc);
  doc.transact(() => edit(doc));
  return Y.encodeStateAsUpdate(doc, before);
}

export function takes(base: Y.Doc, update: Uint8Array, rules: DocumentRules = slideRules): boolean {
  const check = rules.open(base, CONTEXT);
  try {
    return check.takes(update);
  } finally {
    check.destroy();
  }
}

export const judged = (base: Y.Doc, edit: Edit): boolean => takes(base, change(copyOf(base, 43), edit));

/** One writer's edits in turn through one check, which ends at its first refusal. */
export function takenInTurn(base: Y.Doc, edits: Edit[], rules: DocumentRules = slideRules): boolean[] {
  const check = rules.open(base, CONTEXT);
  const writer = copyOf(base, 43);
  const taken: boolean[] = [];
  try {
    for (const edit of edits) {
      taken.push(check.takes(change(writer, edit)));
      if (!taken.at(-1)) break;
    }
  } finally {
    check.destroy();
  }
  return taken;
}

/** What the server has after it takes `edit` of another person. */
export function after(base: Y.Doc, edit: Edit, client = 44): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(base));
  Y.applyUpdate(doc, change(copyOf(base, client), edit));
  return doc;
}

/** The client and clock of the item that holds a shared type, for a raw update. */
export function idOf(type: unknown): [number, number] {
  const { id } = (type as { _item: Y.Item })._item;
  return [id.client, id.clock];
}
