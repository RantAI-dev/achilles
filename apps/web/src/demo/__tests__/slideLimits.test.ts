// The limits of docs/slides.md: at the limit passes, one more is refused, and a stored deck past a
// limit is still edited and made smaller. The cases follow crates/achilles-slides/tests/limits.rs.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { slideRules, slideRulesWith } from '../slideRules';
import {
  BLOB,
  bodyOf,
  CELL,
  change,
  CONTEXT,
  copyOf,
  deck,
  type Edit,
  elementEntries,
  elementOf,
  elementsOf,
  lineOf,
  make,
  pageEntries,
  pageOf,
  pagesOf,
  paragraph,
  picture,
  runOf,
  tableOf,
  takenInTurn,
  TRACK,
} from './slideRulesSupport';

const line = (deleted = false) => ({ ...elementEntries('line'), deleted: deleted || undefined });
const page = (doc: Y.Doc, id: string, type: string, deleted = false) => void make(pagesOf(doc), id, { ...pageEntries(type), deleted: deleted || undefined });
const track = (doc: Y.Doc, axis: 'rows' | 'cols', id: string, deleted = false) => void make(tableOf(doc, axis), id, { ...TRACK, deleted: deleted || undefined });
const cell = (doc: Y.Doc, table: string, n: number) => void make(elementOf(doc, table).get('cells') as Y.Map<unknown>, `r1:c1:k${n}`, CELL);
const element = (doc: Y.Doc, id: string, entries = line(), on = 's1') => void make(elementsOf(doc, on), id, entries);
const second = (doc: Y.Doc) => bodyOf(doc).get(1) as Y.XmlElement;
const breaks = (count: number) => Array.from({ length: count }, () => new Y.XmlElement('hardBreak'));

/** A second paragraph in `e1` with a text of `units`. */
function filled(doc: Y.Doc, text: string): void {
  const run = new Y.XmlText();
  const next = paragraph();
  bodyOf(doc).push([next]);
  next.push([run]);
  run.insert(0, text);
}

interface Limit {
  max: number;
  /** Takes the deck to `count` of the counted thing. */
  fill: (doc: Y.Doc, count: number) => void;
  /** One more, named so that no two calls collide. */
  add: (doc: Y.Doc, n: number) => void;
  /** One fewer, for a count of things that are not deleted or of text that can go. */
  lower?: Edit;
}

const times = (from: number, to: number, run: (n: number) => void) => {
  for (let n = from; n < to; n += 1) run(n);
};

// The deck has 1 slide, 3 pages, 6 elements, 2 rows, 1 column, 2 cells, 1 picture and, in `e1`,
// 1 paragraph of 5 units.
const LIMITS: Record<string, Limit> = {
  'slides not deleted': {
    max: 500,
    fill: (doc, count) => times(1, count, (n) => page(doc, `f${n}`, 'slide')),
    add: (doc, n) => page(doc, `n${n}`, 'slide'),
    lower: (doc) => void pageOf(doc, 'f1').set('deleted', true),
  },
  'pages stored': {
    max: 2_000,
    fill: (doc, count) => times(3, count, (n) => page(doc, `f${n}`, 'slide', true)),
    add: (doc, n) => page(doc, `n${n}`, 'slide', true),
  },
  'masters stored': {
    max: 20,
    fill: (doc, count) => times(1, count, (n) => page(doc, `f${n}`, 'master')),
    add: (doc, n) => page(doc, `n${n}`, 'master', true),
  },
  'layouts stored': {
    max: 200,
    fill: (doc, count) => times(1, count, (n) => page(doc, `f${n}`, 'layout')),
    add: (doc, n) => page(doc, `n${n}`, 'layout', true),
  },
  'elements not deleted on a page': {
    max: 500,
    fill: (doc, count) => times(6, count, (n) => element(doc, `f${n}`)),
    add: (doc, n) => element(doc, `n${n}`),
    lower: (doc) => void elementOf(doc, 'e1').set('deleted', true),
  },
  'elements stored': {
    max: 20_000,
    fill: (doc, count) => times(6, count, (n) => element(doc, `f${n}`, line(true))),
    add: (doc, n) => element(doc, `n${n}`, line(true), 'l1'),
  },
  'rows not deleted in a table': {
    max: 75,
    fill: (doc, count) => times(2, count, (n) => track(doc, 'rows', `x${n}`)),
    add: (doc, n) => track(doc, 'rows', `y${n}`),
    lower: (doc) => void tableOf(doc, 'rows').get('r2')!.set('deleted', true),
  },
  'columns not deleted in a table': {
    max: 75,
    fill: (doc, count) => times(1, count, (n) => track(doc, 'cols', `x${n}`)),
    add: (doc, n) => track(doc, 'cols', `y${n}`),
    lower: (doc) => void tableOf(doc, 'cols').get('c1')!.set('deleted', true),
  },
  'rows stored in a table': {
    max: 300,
    fill: (doc, count) => times(2, count, (n) => track(doc, 'rows', `x${n}`, true)),
    add: (doc, n) => track(doc, 'rows', `y${n}`, true),
  },
  'columns stored in a table': {
    max: 300,
    fill: (doc, count) => times(1, count, (n) => track(doc, 'cols', `x${n}`, true)),
    add: (doc, n) => track(doc, 'cols', `y${n}`, true),
  },
  'cells stored in a table': {
    max: 10_000,
    fill: (doc, count) => times(2, count, (n) => cell(doc, 't1', n)),
    add: (doc, n) => cell(doc, 't1', 100_000 + n),
  },
  'cells stored in a deck': {
    max: 40_000,
    // Full tables, then the rest in one more, so that no table reaches its own limit.
    fill: (doc, count) => {
      let left = count - 2;
      for (let table = 2; left > 0; table += 1) {
        element(doc, `t${table}`, elementEntries('table') as never);
        const here = Math.min(left, 9_999);
        times(0, here, (n) => cell(doc, `t${table}`, n));
        left -= here;
      }
    },
    add: (doc, n) => cell(doc, 't1', 100_000 + n),
  },
  pictures: {
    max: 2_000,
    fill: (doc, count) => times(1, count, (n) => void doc.getMap('images').set(`f${n}`, picture(BLOB(1)))),
    add: (doc, n) => void doc.getMap('images').set(`n${n}`, picture(BLOB(1))),
  },
  'paragraphs in a body': {
    max: 1_000,
    fill: (doc, count) => void bodyOf(doc).push(Array.from({ length: count - 1 }, paragraph)),
    add: (doc) => void bodyOf(doc).push([paragraph()]),
    lower: (doc) => void bodyOf(doc).delete(0, 1),
  },
  // Half in a second paragraph: the units are those of the body. The emoji is two units.
  'units of a body': {
    max: 32_767,
    fill: (doc, count) => filled(doc, `😀${'a'.repeat(count - 5 - 2)}`),
    add: (doc) => void runOf(doc).insert(0, 'x'),
    lower: (doc) => void runOf(doc).delete(0, 1),
  },
  'units of a body, by hard breaks': {
    max: 32_767,
    fill: (doc, count) => {
      bodyOf(doc).push([paragraph()]);
      second(doc).push(breaks(count - 5));
    },
    add: (doc) => void second(doc).insert(0, breaks(1)),
    lower: (doc) => void second(doc).delete(0, 1),
  },
  'units of a body, by empty texts': {
    max: 32_767,
    fill: (doc, count) => filled(doc, 'a'.repeat(count - 5)),
    add: (doc) => {
      const next = paragraph();
      bodyOf(doc).push([next]);
      next.push([new Y.XmlText()]);
    },
    lower: (doc) => void runOf(doc).delete(0, 1),
  },
};

function stored(fill: (doc: Y.Doc) => void): Y.Doc {
  const doc = deck();
  doc.transact(() => fill(doc));
  return doc;
}

const probe: Edit = (doc) => void pageOf(doc).set('name', 'After');

describe.each(Object.entries(LIMITS))('%s', (_name, { max, fill, add, lower }) => {
  test('the limit is reached and not passed', () => {
    const base = stored((doc) => fill(doc, max - 1));
    expect(takenInTurn(base, [(doc) => add(doc, 0), (doc) => add(doc, 1)])).toStrictEqual([true, false]);
  });

  test('a deck past it is still edited, may fall and may not rise', () => {
    const base = stored((doc) => fill(doc, max + 1));
    const edits = [probe, ...(lower ? [lower] : []), (doc: Y.Doc) => add(doc, 0)];
    expect(takenInTurn(base, edits)).toStrictEqual(edits.map((_, at) => at < edits.length - 1));
  });
});

const onPage = LIMITS['elements not deleted on a page'];

test('a thing counts again when it is no longer deleted', () => {
  const base = stored((doc) => onPage.fill(doc, onPage.max));
  const taken = takenInTurn(base, [
    (doc) => void elementOf(doc, 'e1').set('deleted', true),
    (doc) => onPage.add(doc, 0),
    (doc) => void elementOf(doc, 'e1').delete('deleted'),
  ]);
  expect(taken).toStrictEqual([true, true, false]);
});

test('a thing that two delete at once frees one place', () => {
  const base = stored((doc) => onPage.fill(doc, onPage.max));
  const [one, two] = [copyOf(base, 43), copyOf(base, 44)];
  const gone: Edit = (doc) => void elementOf(doc, 'e1').set('deleted', true);
  const [first, other] = [change(one, gone), change(two, gone)];
  const check = slideRules.open(base, CONTEXT);
  expect([check.takes(first), check.takes(other)]).toStrictEqual([true, true]);
  expect([check.takes(change(one, (doc) => onPage.add(doc, 0))), check.takes(change(one, (doc) => onPage.add(doc, 1)))]).toStrictEqual([true, false]);
  check.destroy();
});

test('a paragraph that goes gives all its units back', () => {
  const base = stored((doc) => {
    filled(doc, 'a'.repeat(100));
    second(doc).push(breaks(3));
  });
  const edits: Edit[] = [
    // A new text in the paragraph and the delete of the paragraph, in one update.
    (doc) => {
      second(doc).push([new Y.XmlText('new')]);
      bodyOf(doc).delete(1, 1);
    },
    (doc) => filled(doc, 'a'.repeat(32_767 - 5)),
    (doc) => void runOf(doc).insert(0, 'x'),
  ];
  expect(takenInTurn(base, edits)).toStrictEqual([true, true, false]);
});

test('two who are offline each add half of the room left', () => {
  const base = deck();
  const half = Math.floor((75 - 2) / 2);
  const offline = (client: number) => {
    const doc = copyOf(base, client);
    return Array.from({ length: half }, (_, n) => change(doc, (held) => track(held, 'rows', `r${client}x${n}`)));
  };
  const check = slideRules.open(base, CONTEXT);
  for (const update of [...offline(43), ...offline(44)]) expect(check.takes(update)).toBe(true);
  check.destroy();
});

test('the Yjs blocks of a deck have a limit', () => {
  const base = deck();
  const blocks = [...base.store.clients.values()].reduce((sum, structs) => sum + structs.length, 0);
  const rules = slideRulesWith({ maxBlocks: blocks + 1 });
  const name: Edit = (doc) => void pageOf(doc).set('name', 'One');
  const hide: Edit = (doc) => void pageOf(doc).set('hidden', true);
  expect(takenInTurn(base, [name, hide], rules)).toStrictEqual([true, false]);
  expect(takenInTurn(base, [(doc) => void lineOf(doc).push(breaks(8))], rules)).toStrictEqual([false]);
});
