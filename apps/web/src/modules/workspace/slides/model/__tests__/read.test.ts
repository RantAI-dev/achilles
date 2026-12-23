// The reader against the cases, and what it gives beside pages.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { createDeckReader } from '../reader';
import { box, CASES, layout, master, slide, text } from './cases';
import { docOf } from './docOf';

const reader = (doc: Y.Doc) => createDeckReader(doc, { textOrigin: 'text' });

describe('the cases', () => {
  for (const { name, doc, pages } of CASES) {
    test(name, () => {
      const model = reader(docOf(doc));
      for (const [id, expected] of Object.entries(pages)) {
        if (expected === null) expect(model.page(id)).toBe(null);
        else expect(model.page(id)).toMatchObject(expected as object);
      }
    });
  }
});

// Two layouts, three slides, and on the first slide a placeholder with level styles and a table.
const DECK = {
  pages: {
    m: {
      ...master,
      bodyStyle: [{ size: 2800, list: 'bullet' }, { size: 2400 }],
      otherStyle: [{ size: 1400 }],
      elements: { mb: text(['body', 0], { levels: [{ italic: true }] }) },
    },
    l: { ...layout, pos: 'B', elements: { lb: text(['body', 1], { levels: [{ size: 2000 }] }) } },
    k: { ...layout, pos: 'C', name: 'Empty' },
    s: {
      ...slide,
      pos: 'A',
      elements: {
        b: text(['body', 1], { pos: 'B', body: [{ content: ['a'] }, { attrs: { level: 1, list: 'number', start: 3 }, content: ['c'] }] }),
        x: {
          kind: 'table', pos: 'C', frame: [0, 0, 5, 5],
          rows: { r: { pos: 'V', size: 10 } }, cols: { c: { pos: 'V', size: 20 }, d: { pos: 'W', size: 30 } },
          cells: { 'r:c:a': { body: [{ content: ['one'] }] } },
        },
      },
    },
    s2: { ...slide, pos: 'B', hidden: true, name: 'Second', elements: { sc: box('A') } },
    s3: { ...slide, pos: 'C', parent: 'k' },
  },
};

describe('lists and bodies', () => {
  test('slides and layouts in order, with the parents the rules give them', () => {
    const model = reader(docOf(DECK));
    expect(model.size).toEqual([12_192_000, 6_858_000]);
    expect(model.slides()).toEqual([
      { id: 's', name: null, hidden: false, layout: 'l' },
      { id: 's2', name: 'Second', hidden: true, layout: 'l' },
      { id: 's3', name: null, hidden: false, layout: 'k' },
    ]);
    expect(model.layouts()).toEqual([{ id: 'l', name: null, master: 'm' }, { id: 'k', name: 'Empty', master: 'm' }]);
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
    const element = page.elements[0];
    if (element.kind !== 'text') throw new Error('not text');
    const [first, third] = [element.text.paragraphs[0], element.text.paragraphs[1]];
    expect(rules.paragraph({}).base).toEqual(first.base);
    expect(rules.paragraph({ level: 1, list: 'number', start: 3 })).toMatchObject({ style: third.style, list: 'number', start: 3, numbering: '1.', bullet: '•' });
    expect(rules.run({}, { italic: { off: true }, size: { value: 100 } })).toMatchObject({ italic: false, size: 100 });
    expect(model.textRules({ page: 's', notes: true })!.paragraph({}).base.size).toBe(1200);
    expect(model.textRules({ page: 's', element: 'x', cell: 'r:c:a' })!.paragraph({}).base.size).toBe(1400);
  });

  test('a slide whose first master has no layout is listed with none', () => {
    const pages = { m: master, n: { ...master, pos: 'W' }, l: { ...layout, parent: 'n' }, s: { type: 'slide', pos: 'V' } };
    expect(reader(docOf({ pages })).slides()).toMatchObject([{ id: 's', layout: null }]);
  });

  test('notes take the standard colour map and the colours of their master (R6)', () => {
    const notes = [{ content: [['a', { color: { value: { c: 'tx1' } } }], 'b'] }];
    const pages = {
      m: { ...master, colorMap: { tx1: 'accent1' } },
      l: { ...layout, colorMap: { tx1: 'accent2' } },
      s: { ...slide, colorMap: { tx1: 'accent3' }, notes },
    };
    const model = reader(docOf({ pages }));
    const dk1 = { hex: '#111111', alpha: 100_000 };
    expect(model.notes('s')[0].runs).toMatchObject([{ text: 'ab', style: { color: dk1 } }]);
    expect(model.textRules({ page: 's', notes: true })!.paragraph({}).base.color).toEqual(dk1);
  });

  test('a mark with a key this reader does not know is left out', () => {
    const rules = reader(docOf(DECK)).textRules({ page: 's', element: 'b' })!;
    const plain = rules.run({}, {});
    const marks = {
      bold: { later: 1 },
      size: { value: 3000, later: 1 },
      font: { value: 'Verdana', later: 1 },
      color: { value: { c: '#FF0000' }, later: 1 },
    };
    expect(rules.run({}, marks)).toEqual(plain);
  });

  test('a listener that throws keeps nobody from hearing, now or later', () => {
    const doc = docOf(DECK);
    const model = reader(doc);
    const heard: boolean[] = [];
    model.subscribe(() => {
      throw new Error('listener');
    });
    model.subscribe((change) => void heard.push(change.list));
    const slideMap = doc.getMap('pages').get('s') as Y.Map<unknown>;
    expect(() => slideMap.set('name', 'One')).toThrow('listener');
    expect(() => slideMap.set('name', 'Two')).toThrow('listener');
    expect(heard).toEqual([true, true]);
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
