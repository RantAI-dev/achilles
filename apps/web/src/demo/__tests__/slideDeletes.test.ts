// What may be deleted of a deck, and what two people do at once. The cases follow
// crates/achilles-slides/tests/{deletes,edges,hostile}.rs.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { slideRules } from '../slideRules';
import { gcUpdate, rawUpdate } from './sheetRulesSupport';
import {
  after,
  bodyOf,
  change,
  CONTEXT,
  copyOf,
  deck,
  type Edit,
  elementEntries,
  elementOf,
  elementsOf,
  idOf,
  judged,
  lineOf,
  make,
  pageOf,
  pagesOf,
  paragraph,
  runOf,
  SERVER,
  tableOf,
  takenInTurn,
  takes,
  TRACK,
} from './slideRulesSupport';

const base = deck();

const refused = (label: string, edit: Edit) => expect([label, judged(base, edit)]).toStrictEqual([label, false]);
const accepted = (label: string, edit: Edit) => expect([label, judged(base, edit)]).toStrictEqual([label, true]);

describe('what is never deleted', () => {
  test('a shared type and an entry of the pictures', () => {
    const cases: [string, Edit][] = [
      ['a page', (doc) => void pagesOf(doc).delete('s1')],
      ['an element', (doc) => void elementsOf(doc).delete('ln1')],
      ['a row', (doc) => void tableOf(doc, 'rows').delete('r2')],
      ['a column', (doc) => void tableOf(doc, 'cols').delete('c1')],
      ['a cell', (doc) => void tableOf(doc, 'cells').delete('r1:c1:n1')],
      ['the elements', (doc) => void pageOf(doc).delete('elements')],
      ['the elements of a layout', (doc) => void pageOf(doc, 'l1').delete('elements')],
      ['the rows', (doc) => void elementOf(doc, 't1').delete('rows')],
      ['the cols', (doc) => void elementOf(doc, 't1').delete('cols')],
      ['the cells', (doc) => void elementOf(doc, 't1').delete('cells')],
      ['the notes', (doc) => void pageOf(doc).delete('notes')],
      ['the body of a text', (doc) => void elementOf(doc, 'e1').delete('body')],
      ['the body of a cell', (doc) => void tableOf(doc, 'cells').get('r1:c1:n1')!.delete('body')],
      ['an entry of the pictures', (doc) => void doc.getMap('images').delete('img1')],
    ];
    for (const [label, edit] of cases) refused(label, edit);
  });

  test('what an update makes it cannot delete', () => {
    accepted('a row made', (doc) => void make(tableOf(doc, 'rows'), 'r9', TRACK));
    refused('a row made and deleted', (doc) => {
      make(tableOf(doc, 'rows'), 'r9', TRACK);
      tableOf(doc, 'rows').delete('r9');
    });
  });

  test('a range over all that the server wrote', () => {
    const written = Y.decodeStateVector(Y.encodeStateVector(base)).get(SERVER)!;
    expect(takes(base, rawUpdate(SERVER, written, [], [[0, written]]))).toBe(false);
  });

  test('a fixed value', () => {
    refused('a type', (doc) => void pageOf(doc).delete('type'));
    refused('a kind', (doc) => void elementOf(doc, 'e1').delete('kind'));
    refused('a ph', (doc) => void elementOf(doc, 'h1').delete('ph'));
  });
});

describe('what may be deleted', () => {
  test('an optional value', () => {
    const cases: [string, (doc: Y.Doc) => Y.Map<unknown>, string, unknown][] = [
      ['a name', (doc) => elementOf(doc, 'e1'), 'name', 'Title'],
      ['a turn', (doc) => elementOf(doc, 'e1'), 'rot', 5],
      ['the hiding', (doc) => pageOf(doc), 'hidden', true],
      ['the delete flag', (doc) => elementOf(doc, 'e1'), 'deleted', true],
    ];
    for (const [label, thing, key, value] of cases) {
      const taken = takenInTurn(base, [(doc) => void thing(doc).set(key, value), (doc) => void thing(doc).delete(key)]);
      expect([label, taken]).toStrictEqual([label, [true, true]]);
    }
    accepted('the size of the slide', (doc) => void doc.getMap('settings').delete('size'));
  });

  test('the frame and the picture of a placeholder only', () => {
    refused('the frame of a text', (doc) => void elementOf(doc, 'e1').delete('frame'));
    refused('the picture of a picture', (doc) => void elementOf(doc, 'p1').delete('image'));
    accepted('the frame of a placeholder', (doc) => void elementOf(doc, 'h1').delete('frame'));
    const made: Edit = (doc) => void make(elementsOf(doc), 'h2', { ...elementEntries('image', true), image: 'img1' });
    expect(takenInTurn(base, [made, (doc) => void elementOf(doc, 'h2').delete('image')])).toStrictEqual([true, true]);
  });

  test('never the last value of a required key', () => {
    const cases: [string, Edit][] = [
      ['the position of an element', (doc) => void elementOf(doc, 'e1').delete('pos')],
      ['the position of a page', (doc) => void pageOf(doc).delete('pos')],
      ['the parent of a slide', (doc) => void pageOf(doc).delete('parent')],
      ['the colours of a master', (doc) => void pageOf(doc, 'm1').delete('colors')],
      ['the fonts of a master', (doc) => void pageOf(doc, 'm1').delete('fonts')],
      ['the shape of a shape', (doc) => void elementOf(doc, 'sh1').delete('geom')],
      ['the size of a row', (doc) => void tableOf(doc, 'rows').get('r1')!.delete('size')],
      ['the position of a column', (doc) => void tableOf(doc, 'cols').get('c1')!.delete('pos')],
    ];
    for (const [label, edit] of cases) refused(label, edit);
  });

  test('a value that lost may be named in a delete', () => {
    const [low, high] = [copyOf(base, 43), copyOf(base, 44)];
    const lost = change(low, (doc) => void elementOf(doc, 'e1').set('pos', 'b'));
    const won = change(high, (doc) => void elementOf(doc, 'e1').set('pos', 'c'));
    // Of two values written at once the one of the higher client id stands.
    const removal = change(low, (doc) => void elementOf(doc, 'e1').delete('pos'));
    const check = slideRules.open(base, CONTEXT);
    expect([check.takes(lost), check.takes(won), check.takes(removal)]).toStrictEqual([true, true, true]);
    check.destroy();
  });
});

/** A hard break, a slide number, an attribute and a mark in the text `e1`. */
const withInline: Edit = (doc) => {
  lineOf(doc).push([new Y.XmlElement('hardBreak'), new Y.XmlElement('slideNumber')]);
  lineOf(doc).setAttribute('align', 'center');
  runOf(doc).format(0, 5, { bold: {} });
};

describe('what a person types', () => {
  test('may be deleted', () => {
    const cases: [string, Edit][] = [
      ['characters', (doc) => runOf(doc).delete(1, 3)],
      ['a mark', (doc) => runOf(doc).format(0, 5, { bold: null as never })],
      ['inline elements', (doc) => lineOf(doc).delete(1, 2)],
      ['an attribute', (doc) => lineOf(doc).removeAttribute('align')],
      ['a paragraph', (doc) => bodyOf(doc).delete(0, 1)],
    ];
    for (const [label, edit] of cases) expect([label, takenInTurn(base, [withInline, edit])]).toStrictEqual([label, [true, true]]);
  });

  // Another person removes the paragraph before the write reaches the server.
  const writes: [string, Edit][] = [
    ['text', (doc) => runOf(doc).insert(2, 'xx')],
    [
      'an inline element and a new run',
      (doc) => {
        const run = new Y.XmlText();
        lineOf(doc).push([new Y.XmlElement('hardBreak'), run]);
        run.insert(0, 'yy');
      },
    ],
    ['an attribute', (doc) => lineOf(doc).setAttribute('align', 'right')],
    ['a mark', (doc) => runOf(doc).format(1, 2, { italic: {} })],
  ];

  test.each(writes)('%s in a deleted paragraph is taken', (_label, write) => {
    const late = change(copyOf(base, 43), write);
    const removed = after(base, (doc) => bodyOf(doc).delete(0, 1));
    const collected = new Y.Doc({ gc: true });
    Y.applyUpdate(collected, Y.encodeStateAsUpdate(removed));
    expect(takes(collected, late)).toBe(true);
    // Also when the check of this room saw the paragraph go.
    const check = slideRules.open(base, CONTEXT);
    expect(check.takes(change(copyOf(base, 44), (doc) => bodyOf(doc).delete(0, 1)))).toBe(true);
    expect(check.takes(late)).toBe(true);
    check.destroy();
  });

  test.each<[string, unknown]>([
    ['a buffer', new Uint8Array([1])],
    ['a buffer in a value', { x: [new Uint8Array([1])] }],
    ['a BigInt in a value', { x: 1n }],
  ])('%s in a deleted paragraph is refused', (_label, held) => {
    const late = change(copyOf(base, 43), (doc) => lineOf(doc).setAttribute('align', held as string));
    expect(takes(after(base, (doc) => bodyOf(doc).delete(0, 1)), late)).toBe(false);
  });

  test('under a deleted paragraph only what a paragraph holds lands', () => {
    const under = idOf(lineOf(base));
    const removed = after(base, (doc) => bodyOf(doc).delete(0, 1));
    const written = (ref: number, bytes: number[]) => takes(removed, rawUpdate(43, 0, [{ parent: under, content: { ref, bytes } }]));
    const name = (text: string) => [text.length, ...new TextEncoder().encode(text)];
    expect(written(6, [...name('bold'), ...name('{}')])).toBe(true);
    expect(written(6, [...name('bold'), ...name('true')])).toBe(false);
    expect(written(6, [...name('blink'), ...name('{}')])).toBe(false);
    expect(written(7, [3, ...name('hardBreak')])).toBe(true);
    expect(written(7, [3, ...name('paragraph')])).toBe(false);
    expect(written(7, [6])).toBe(true);
    expect(written(7, [1])).toBe(false);
  });
});

test('a collected block comes with its delete', () => {
  expect(takes(base, gcUpdate(43))).toBe(false);
  expect(takes(base, Uint8Array.from([1, 1, 43, 0, 0, 1, 1, 43, 1, 0, 1]))).toBe(true);
});

test('cut and changed updates never hang, and what is taken can be read again', () => {
  const writer = copyOf(base, 43);
  const updates = [
    change(writer, (doc) => {
      make(pagesOf(doc), 'n1', { type: 'layout', pos: 'b', parent: 'm1', elements: new Y.Map() });
      make(elementsOf(doc), 'n2', elementEntries('table'));
    }),
    change(writer, (doc) => {
      lineOf(doc).setAttribute('align', 'right');
      lineOf(doc).push([new Y.XmlElement('hardBreak')]);
      runOf(doc).insert(2, 'é🙂');
      bodyOf(doc).push([paragraph()]);
    }),
    change(writer, (doc) => {
      bodyOf(doc).delete(0, 1);
      elementOf(doc, 'h1').delete('frame');
    }),
  ];
  const state = new Y.Doc();
  Y.applyUpdate(state, Y.encodeStateAsUpdate(base));
  for (const update of updates) {
    for (let at = 0; at < update.length; at += 1) {
      for (const bytes of [update.subarray(0, at), update.map((byte, i) => (i === at ? byte ^ 0x21 : byte))]) {
        const check = slideRules.open(state, CONTEXT);
        try {
          if (check.takes(bytes)) {
            const next = new Y.Doc();
            Y.applyUpdate(next, Y.encodeStateAsUpdate(state));
            Y.applyUpdate(next, bytes);
            slideRules.open(next, CONTEXT).destroy();
          }
        } catch {
          // The room closes the sender on a throw, as on a refusal.
        }
        check.destroy();
      }
    }
    Y.applyUpdate(state, update);
  }
});
