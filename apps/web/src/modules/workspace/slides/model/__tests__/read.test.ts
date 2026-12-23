// The reader against the cases, and what it gives beside pages.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { createDeckReader } from '../reader';
import { CASES } from './cases';
import { docOf } from './docOf';

const reader = (doc: Y.Doc) => createDeckReader(doc, { textOrigin: 'text' });

describe('the cases', () => {
  for (const { name, doc, pages, notes } of CASES) {
    test(name, () => {
      const model = reader(docOf(doc));
      for (const [id, expected] of Object.entries(pages)) {
        if (expected === null) expect(model.page(id)).toBe(null);
        else expect(model.page(id)).toMatchObject(expected as object);
      }
      for (const [id, expected] of Object.entries(notes ?? {})) expect(model.notes(id)).toMatchObject(expected as object);
    });
  }
});

const named = (start: string) => CASES.find((found) => found.name.startsWith(start))!.doc;
const DECK = named('text properties');

describe('lists and bodies', () => {
  test('slides and layouts in order, with the parents the rules give them', () => {
    const model = reader(docOf(named('drawing order')));
    expect(model.size).toEqual([12_192_000, 6_858_000]);
    expect(model.slides()).toEqual([
      { id: 's1', name: null, hidden: false, layout: 'l' },
      { id: 's2', name: null, hidden: true, layout: 'l' },
      { id: 's3', name: null, hidden: false, layout: 'k' },
    ]);
    expect(model.layouts()).toEqual([{ id: 'l', name: null, master: 'm' }, { id: 'k', name: null, master: 'm' }]);
    expect(model.page('nothing')).toBe(null);
  });

  test('a body is found while its page, element and crossing are there', () => {
    const doc = docOf(DECK);
    const model = reader(doc);
    expect(model.body({ page: 's', element: 'b' })).toBeInstanceOf(Y.XmlFragment);
    expect(model.body({ page: 's', notes: true })).toBeInstanceOf(Y.XmlFragment);
    expect(model.body({ page: 's', element: 'x', cell: 'r:c:a' })).toBeInstanceOf(Y.XmlFragment);
    for (const place of [
      { page: 's', element: 'x' }, { page: 's', element: 'b', cell: 'r:c:a' }, { page: 's', element: 'mb' },
      { page: 's', element: 'x', cell: 'r:c:zz' }, { page: 'l', notes: true as const },
    ]) {
      expect(model.body(place)).toBe(null);
      expect(model.textRules(place)).toBe(null);
    }
    const column = (doc.getMap('pages').get('s') as Y.Map<Y.Map<Y.Map<Y.Map<unknown>>>>).get('elements')!.get('x')!.get('cols')!.get('c')!;
    column.set('deleted', true);
    expect(model.body({ page: 's', element: 'x', cell: 'r:c:a' })).toBe(null);
  });

  test('the rules of an open body are those the reader used', () => {
    const model = reader(docOf(DECK));
    const rules = model.textRules({ page: 's', element: 'b' })!;
    const page = model.page('s')!;
    const element = page.elements[1];
    if (element.kind !== 'text') throw new Error('not text');
    const [first, third] = [element.text.paragraphs[0], element.text.paragraphs[1]];
    expect(rules.paragraph({}).base).toEqual(first.base);
    expect(rules.paragraph({ level: 1, list: 'number', start: 3 })).toMatchObject({ style: third.style, list: 'number', start: 3, numbering: '1.', bullet: '•' });
    expect(rules.run({}, { italic: { off: true }, size: { value: 100 } })).toMatchObject({ italic: false, size: 100 });
    expect(model.textRules({ page: 's', notes: true })!.paragraph({}).base.size).toBe(1200);
    expect(model.textRules({ page: 's', element: 'x', cell: 'r:c:a' })!.paragraph({}).base.size).toBe(1400);
  });

  test('a row or column without a position or a size is left out (R1)', () => {
    const line = { pos: 'V', size: 5 };
    const table = {
      kind: 'table', pos: 'V', frame: [0, 0, 1, 1],
      rows: { r: line, noPos: { size: 5 }, noSize: { pos: 'W' } }, cols: { c: line, noSize: { pos: 'W', size: 0 } }, cells: {},
    };
    const model = reader(docOf({ pages: { s: { type: 'slide', pos: 'V', elements: { t: table } } } }));
    expect(model.page('s')!.elements[0]).toMatchObject({ rows: [{ id: 'r', size: 5 }], cols: [{ id: 'c', size: 5 }] });
  });

  test('nothing throws, whatever the document holds', () => {
    const junk: unknown[] = [null, 1, 'x', [], {}, new Uint8Array(2), true];
    const doc = docOf(DECK);
    const model = reader(doc);
    const pages = doc.getMap<Y.Map<unknown>>('pages');
    const element = (pages.get('s')!.get('elements') as Y.Map<Y.Map<unknown>>).get('x')!;
    let at = 0;
    for (const map of [pages.get('m')!, pages.get('l')!, pages.get('s')!, element, doc.getMap('settings'), doc.getMap('images'), pages]) {
      for (const key of [...map.keys(), 'bg', 'colorMap', 'spare']) {
        map.set(key, junk[at++ % junk.length]);
        for (const id of ['s', 'l', 'm']) model.page(id);
        model.slides();
        model.layouts();
        model.notes('s');
      }
    }
    expect(model.slides()).toEqual([]);
    expect(reader(new Y.Doc()).slides()).toEqual([]);
  });
});
