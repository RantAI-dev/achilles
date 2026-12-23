// A reader that followed every change reads as one built anew, says which pages may look different,
// and keeps the objects of what did not change.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { DeckChange } from '../deckModel';
import { createDeckReader } from '../reader';
import { cellOf, docOf, elementOf, pageOf, paragraphOf } from './docOf';
import { GROUPS, PLACEHOLDERS, RICH } from './docs';
import { seeded } from './random';

type Shared = Y.Map<unknown>;
const reader = (doc: Y.Doc) => createDeckReader(doc, { textOrigin: 'text' });
const childMap = (map: Shared, key: string) => map.get(key) as Y.Map<Shared>;

/** One change of a kind that a client or a hostile writer may make. */
function edit(doc: Y.Doc, random: () => bigint): void {
  const below = (count: number) => Number(random() % BigInt(count));
  const pick = <T>(list: readonly T[]): T => list[below(list.length)];
  const pages = doc.getMap<Shared>('pages');
  const pageIds = [...pages.keys()];
  const page = pages.get(pick(pageIds))!;
  const elements = childMap(page, 'elements');
  const element = elements.size > 0 ? elements.get(pick([...elements.keys()]))! : null;
  const id = `n${below(1000)}`;
  const colour = { c: pick(['accent1', 'bg1', 'tx1', '#123456']) };
  const paint = { type: 'solid', color: colour };
  const body = () => {
    const found = element?.get('body') ?? page.get('notes');
    return found instanceof Y.XmlFragment ? found : null;
  };
  const write = (fragment: Y.XmlFragment) => {
    const paragraph = fragment.get(below(fragment.length)) as Y.XmlElement | undefined;
    const text = paragraph?.toArray().find((child) => child instanceof Y.XmlText) as Y.XmlText | undefined;
    const what = below(6);
    if (!paragraph || what === 0) fragment.insert(below(fragment.length + 1), [paragraphOf({ attrs: { level: below(3) }, content: ['new'] })]);
    else if (what === 1 && fragment.length > 1) fragment.delete(below(fragment.length), 1);
    else if (what === 2) paragraph.setAttribute(pick(['list', 'level', 'start', 'align']), pick<unknown>(['number', 'bullet', 1, 3, 'right', null]) as string);
    else if (!text) paragraph.insert(0, [new Y.XmlText('t')]);
    else if (what === 3) text.format(0, text.length, pick<Record<string, unknown>>([{ bold: {} }, { color: { value: colour } }, { link: { page: pick(pageIds) } }, { size: null }]));
    else if (what === 4 && text.length > 1) text.delete(0, 1);
    else text.insert(below(text.length + 1), pick(['a', 'b ']));
  };
  const kind = below(16);
  if (kind === 0) pages.set(id, pageOf({ type: pick(['slide', 'slide', 'layout', 'master']), pos: pick(['A', 'V', 'x']), parent: pick(pageIds) }));
  else if (kind === 1) page.set('deleted', pick([true, false]));
  else if (kind === 2) page.set(pick(['pos', 'parent', 'name']), pick([...pageIds, 'B', 'm', 'gone']));
  else if (kind === 3) page.set('colorMap', { [pick(['bg1', 'tx1', 'accent1'])]: pick(['accent2', 'dk2', 'lt1']) });
  else if (kind === 4) page.set(pick(['bg', 'hideParent', 'hidden', 'titleStyle', 'bodyStyle']), pick<unknown>([paint, true, [{ size: 900 + below(9) }], null]));
  else if (kind === 5) {
    elements.set(id, elementOf(pick<Record<string, unknown>>([
      { kind: 'text', pos: 'V', ph: [pick(['title', 'body']), below(2)] },
      { kind: 'shape', geom: 'rect', pos: 'B', frame: [below(9), 0, 1, 1], link: { page: pick(pageIds) } },
      { kind: 'image', pos: 'C', frame: [0, 0, 1, 1], image: pick(['i', 'j']) },
      { kind: 'table', pos: 'D', frame: [0, 0, 1, 1], rows: { r: { pos: 'V', size: 1 } }, cols: { c: { pos: 'V', size: 1 } }, cells: {} },
    ])));
  } else if (kind === 6) doc.getMap('images').set(pick(['i', 'j']), ['/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90', 1 + below(9), 1]);
  else if (kind === 7) doc.getMap('settings').set('size', [1_000_000 + below(3), 1_000_000]);
  else if (!element) {
    const notes = body();
    if (notes) write(notes);
  }
  else if (element.get('kind') === 'table') {
    const rows = childMap(element, 'rows');
    const cols = childMap(element, 'cols');
    const cells = childMap(element, 'cells');
    const row = pick([...rows.keys()]);
    const col = pick([...cols.keys()]);
    const cell = cells.size > 0 ? cells.get(pick([...cells.keys()]))! : null;
    if (kind === 8) rows.set(id, elementOf({ pos: pick(['A', 'x']), size: 2 }));
    else if (kind === 9) pick([rows, cols]).get(pick([row, col]))?.set('deleted', pick([true, false]));
    else if (kind === 10 || !cell) cells.set(`${row}:${col}:${id}`, cellOf({ body: [{ content: ['c'] }] }));
    else if (kind === 11) cell.set(pick(['fill', 'spanTo', 'borderTop']), pick<unknown>([paint, [pick([...rows.keys()]), pick([...cols.keys()])], { type: 'none' }]));
    else write(cell.get('body') as Y.XmlFragment);
  } else if (kind === 8) element.set('deleted', pick([true, false]));
  else if (kind === 9) element.set(pick(['frame', 'rot', 'group', 'pos']), pick<unknown>([[below(9), 1, 2, 3], below(5), 'g', 'B', null]));
  else if (kind === 10) element.set(pick(['fill', 'geom', 'levels', 'ph']), pick<unknown>([paint, 'ellipse', [{ italic: true }], ['body', 1], null]));
  else {
    const fragment = body();
    if (fragment) write(fragment);
  }
}

describe('two writers whose updates cross', () => {
  for (const seed of [1, 2, 3, 4]) {
    test(`seed ${seed}`, () => {
      const random = seeded(seed);
      const first = docOf(seed % 2 === 0 ? PLACEHOLDERS : RICH);
      const second = new Y.Doc();
      Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
      const followed = reader(first);
      let change: DeckChange[] = [];
      followed.subscribe((next) => change.push(next));
      const seenPages = () => new Map([...first.getMap('pages').keys()].map((id) => [id, followed.page(id)]));
      let before = seenPages();
      for (let step = 0; step < 60; step++) {
        change = [];
        // Both write without seeing the other, then each gets what it lacks.
        for (const doc of [first, second]) {
          for (let i = Number(random() % 3n); i >= 0; i--) doc.transact(() => edit(doc, random), 'text');
        }
        const [mine, theirs] = [first, second].map((doc, i) => Y.encodeStateAsUpdate(doc, Y.encodeStateVector(i === 0 ? second : first)));
        Y.applyUpdate(second, mine);
        Y.applyUpdate(first, theirs);
        const fresh = reader(first);
        const reported = new Set(change.flatMap((c) => [...c.pages]));
        expect(followed.slides()).toEqual(fresh.slides() as never);
        expect(followed.layouts()).toEqual(fresh.layouts() as never);
        const now = seenPages();
        for (const [id, page] of now) {
          expect(page).toEqual(fresh.page(id) as never);
          expect(followed.notes(id)).toEqual(fresh.notes(id) as never);
          if (before.has(id) && !reported.has(id)) expect(page).toBe(before.get(id)!);
        }
        before = now;
        fresh.destroy();
      }
    });
  }
});

test('a change at every depth the mirror tells apart reads as a new reader reads it', () => {
  const doc = docOf(RICH);
  const followed = reader(doc);
  const pages = doc.getMap<Shared>('pages');
  const elements = childMap(pages.get('s')!, 'elements');
  const cells = childMap(elements.get('x')!, 'cells');
  const type = (body: unknown) => (((body as Y.XmlFragment).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'z');
  const read = (model: typeof followed) => ({ slides: model.slides(), pages: model.slides().map(({ id }) => model.page(id)) });
  const places: [string, () => void][] = [
    ['a page key', () => pages.set('z', pageOf({ type: 'slide', pos: 'x', parent: 'l' }))],
    ['a key of a page', () => pages.get('s')!.set('bg', { type: 'solid', color: { c: 'accent2' } })],
    ['the element map', () => elements.set('new', elementOf({ kind: 'shape', geom: 'rect', pos: 'x', frame: [0, 0, 1, 1] }))],
    ['a key of an element', () => elements.get('b')!.set('frame', [1, 2, 3, 4])],
    ['a body', () => type(elements.get('b')!.get('body'))],
    ['the cell map', () => cells.set('r:d:a', cellOf({ body: [{ content: ['more'] }] }))],
    ['a key of a cell', () => cells.get('r:c:d')!.set('fill', { type: 'none' })],
    ['the body of a cell', () => type(cells.get('r:c:a')!.get('body'))],
  ];
  for (const [place, change] of places) {
    const before = read(followed);
    change();
    const after = read(followed);
    expect({ place, same: Bun.deepEquals(after, before) }).toEqual({ place, same: false });
    expect({ place, after }).toEqual({ place, after: read(reader(doc)) });
  }
});

test('a cell map set again under another key is read at its new crossing', () => {
  const doc = docOf(RICH);
  const followed = reader(doc);
  followed.page('s');
  const table = childMap(doc.getMap<Shared>('pages').get('s')!, 'elements').get('x')!;
  const cells = childMap(table, 'cells');
  const cell = cells.get('r:c:a')!;
  // Yjs throws, but by then the map stands at the new key.
  expect(() =>
    doc.transact(() => {
      cells.delete('r:c:a');
      cells.set('r:d:a', cell);
    }),
  ).toThrow();
  expect(followed.page('s')).toEqual(reader(doc).page('s')!);
});

describe('what a change costs', () => {
  const setUp = () => {
    const doc = docOf(GROUPS);
    const model = reader(doc);
    const changes: DeckChange[] = [];
    model.subscribe((change) => changes.push(change));
    const elements = childMap(doc.getMap<Shared>('pages').get('s')!, 'elements');
    return { doc, model, changes, elements };
  };

  test('changing one element leaves the others the same objects', () => {
    const { model, changes, elements } = setUp();
    const before = model.page('s')!;
    const layout = model.page('l');
    elements.get('a')!.set('rot', 5);
    const after = model.page('s')!;
    expect(after).not.toBe(before);
    expect(after.elements.map((element, at) => element === before.elements[at])).toEqual([false, true, true, true, true, true]);
    expect(model.page('l')).toBe(layout);
    expect(changes).toEqual([{ list: false, pages: new Set(['s']), mine: true }]);
  });

  test('a change nothing shows leaves the page the same object', () => {
    const { doc, model, changes, elements } = setUp();
    const before = model.page('s')!;
    elements.get('d')!.set('name', 'still deleted');
    doc.getMap('images').set('unused', ['/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90', 1, 1]);
    expect(model.page('s')).toBe(before);
    expect(changes.map((change) => [...change.pages])).toEqual([['s']]);
  });

  test('a write that changes nothing that is read keeps the same objects and tells nothing', () => {
    const { doc, model, changes, elements } = setUp();
    elements.get('a')!.set('name', 'Named');
    const before = model.page('s')!;
    changes.length = 0;
    elements.get('a')!.set('name', 'Named');
    elements.get('a')!.set('rot', 0);
    elements.get('a')!.set('deleted', false);
    doc.getMap<Shared>('pages').get('s')!.set('hidden', false);
    expect(model.page('s')).toBe(before);
    expect(changes).toEqual([]);
    const words = ((elements.get('c')!.get('body') as Y.XmlFragment).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    words.insert(1, 'y');
    expect(model.page('s')!.elements.map((element, at) => element === before.elements[at])).toEqual([true, true, false, true, true, true]);
    expect(changes).toEqual([{ list: false, pages: new Set(['s']), mine: true }]);
  });

  test('deleting one of a group of two, and bringing it back, changes the other', () => {
    const { model, elements } = setUp();
    const first = () => model.page('s')!.elements[0].group;
    expect(first()).toBe('g');
    elements.get('b')!.set('deleted', true);
    expect(first()).toBe(null);
    elements.get('b')!.delete('deleted');
    expect(first()).toBe('g');
  });

  test('a format on one cell of a table is read', () => {
    const doc = docOf(RICH);
    const model = reader(doc);
    const fillOfFirst = () => {
      const table = model.page('s')!.elements[2];
      if (table.kind !== 'table') throw new Error('not a table');
      return table.cells[0].fill;
    };
    expect(fillOfFirst()).toMatchObject({ color: { hex: '#0000ff' } });
    const table = childMap(doc.getMap<Shared>('pages').get('s')!, 'elements').get('x')!;
    const cell = childMap(table, 'cells').get('r:c:a')!;
    cell.set('fill', { type: 'none' });
    expect(fillOfFirst()).toEqual({ type: 'none' });
    const page = model.page('s');
    cell.set('fill', { type: 'none' });
    expect(model.page('s')).toBe(page);
    const words = ((cell.get('body') as unknown as Y.XmlFragment).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    words.insert(0, 'y');
    expect(model.page('s')).not.toBe(page);
  });

  test('a picture, a layout and a change from elsewhere', () => {
    const { doc, model, changes } = setUp();
    model.page('s');
    model.page('m');
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    other.getMap('images').set('bad', ['/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90', 2, 2]);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
    expect(changes).toEqual([{ list: false, pages: new Set(['s']), mine: false }]);
    expect(model.page('s')!.elements[5]).toMatchObject({ image: { id: 'bad', width: 2 } });
    changes.length = 0;
    (doc.getMap<Shared>('pages').get('l')!).set('name', 'Renamed');
    expect(changes).toEqual([{ list: true, pages: new Set(['s']), mine: true }]);
  });

  test('the notes of a slide are told as a change of that slide, not of its page', () => {
    const { doc, model, changes } = setUp();
    const before = model.page('s');
    const notes = model.notes('s');
    ((doc.getMap<Shared>('pages').get('s')!.get('notes') as Y.XmlFragment).get(0) as Y.XmlElement).insert(0, [new Y.XmlText('hello')]);
    expect(changes).toEqual([{ list: false, pages: new Set(['s']), mine: true }]);
    expect(model.page('s')).toBe(before);
    expect(model.notes('s')).not.toBe(notes);
    model.destroy();
    doc.getMap('settings').set('size', [1_000_000, 1_000_000]);
    expect(changes.length).toBe(1);
  });
});
