// Which key stands where, what may stand at it, and what a text body holds. The cases follow
// crates/achilles-slides/tests/{keys,values,text}.rs.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { rawUpdate } from './sheetRulesSupport';
import {
  after,
  bodyOf,
  change,
  colors,
  copyOf,
  deck,
  type Edit,
  elementOf,
  idOf,
  judged,
  lineOf,
  pageOf,
  paragraph,
  runOf,
  tableOf,
  takes,
  thingOf,
} from './slideRulesSupport';

const base = deck();

const refused = (label: string, edit: Edit) => expect([label, judged(base, edit)]).toStrictEqual([label, false]);
const accepted = (label: string, edit: Edit) => expect([label, judged(base, edit)]).toStrictEqual([label, true]);

const THINGS = ['m1', 'l1', 's1', 'e1', 'sh1', 'ln1', 'p1', 't1', 'row', 'cell'];
const PAGES = ['m1', 'l1', 's1'];
const ELEMENTS = ['e1', 'sh1', 'ln1', 'p1', 't1'];
const NAMED = [...PAGES, ...ELEMENTS];
const ORDERED = [...NAMED, 'row'];
const TURNS = ['e1', 'sh1', 'ln1', 'p1'];
const WORDS = ['e1', 'sh1'];
const BOXED = ['e1', 'sh1', 'cell'];

const none = { type: 'none' };
const levels = [{ bold: true }];

const PLACED: [string, unknown, string[]][] = [
  ['pos', 'b', ORDERED],
  ['deleted', true, ORDERED],
  ['name', 'A', NAMED],
  ['parent', 'l9', ['l1', 's1']],
  ['hidden', true, ['s1']],
  ['hideParent', true, ['l1', 's1']],
  ['bg', none, PAGES],
  ['transition', { type: 'fade' }, ['s1']],
  ['colors', colors(), ['m1']],
  ['colorMap', { bg1: 'lt1' }, PAGES],
  ['fonts', { major: 'Inter', minor: 'Inter' }, ['m1']],
  ['titleStyle', levels, ['m1']],
  ['bodyStyle', levels, ['m1']],
  ['otherStyle', levels, ['m1']],
  ['frame', [0, 0, 1, 1], ELEMENTS],
  ['group', 'g1', ELEMENTS],
  ['alt', 'A', ELEMENTS],
  ['rot', 5, TURNS],
  ['flip', 'h', TURNS],
  ['link', { page: 's9' }, ['e1', 'sh1', 'p1']],
  ['fill', none, ['e1', 'sh1', 't1', 'cell']],
  ['stroke', none, TURNS],
  ['geom', 'ellipse', ['sh1', 'p1']],
  ['geom', 'straight', ['ln1']],
  ['adjust', [5], ['sh1', 'ln1', 'p1']],
  ['ends', ['none', 'arrow'], ['ln1']],
  ['image', 'img1', ['p1']],
  ['crop', [0, 0, 0, 0], ['p1']],
  ['alpha', 1, ['p1']],
  ['inset', [0, 0, 0, 0], BOXED],
  ['vAlign', 'middle', BOXED],
  ['fit', 'grow', WORDS],
  ['levels', levels, WORDS],
  ['headerRow', true, ['t1']],
  ['size', 5, ['row']],
  ['spanTo', ['r2', 'c1'], ['cell']],
  ['borderTop', none, ['cell']],
  ['borderRight', none, ['cell']],
  ['borderBottom', none, ['cell']],
  ['borderLeft', none, ['cell']],
];

test('a key stands only where the page puts it', () => {
  for (const [key, value, on] of PLACED) {
    for (const thing of THINGS) {
      const label = `${key} ${JSON.stringify(value)} on ${thing}`;
      expect([label, judged(base, (doc) => void thingOf(doc, thing).set(key, value))]).toStrictEqual([label, on.includes(thing)]);
    }
  }
});

/** The thing, the key, a value its rule refuses, and the nearest value it takes. */
type Row = [string, string, unknown, unknown];

const rows = (table: Row[]) => {
  for (const [of, key, bad, good] of table) {
    const write = (value: unknown): Edit => (doc) => void (of === 'settings' ? doc.getMap('settings') : thingOf(doc, of)).set(key, value);
    const label = `${of} ${key} ${String(JSON.stringify(bad, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v))).slice(0, 80)}`;
    refused(label, write(bad));
    accepted(label, write(good));
  }
};

const fewer = () => {
  const { lt1: _lt1, ...rest } = colors();
  return rest;
};

describe('the values', () => {
  test('of a page', () => {
    rows([
      ['m1', 'pos', 'a0', 'a1'],
      ['m1', 'pos', 'a'.repeat(257), 'a'.repeat(256)],
      ['m1', 'colors', fewer(), colors()],
      ['m1', 'fonts', { major: '+major', minor: 'Inter' }, { major: 'Inter', minor: 'Inter' }],
      ['m1', 'titleStyle', [], [{ size: 100 }]],
      ['m1', 'bodyStyle', [{ level: 1 }], [{ lineSpacing: 10_000 }]],
      ['m1', 'colorMap', { bg1: 'none' }, { bg1: 'lt1' }],
      ['s1', 'parent', 'a b', 'l9'],
      ['s1', 'deleted', false, true],
      ['s1', 'name', 'a\u0007', 'a'],
      ['s1', 'name', null, 'a'],
      ['s1', 'name', 'a'.repeat(256), 'a'.repeat(255)],
      ['s1', 'bg', { type: 'solid' }, { type: 'none' }],
      ['s1', 'transition', { type: 'spin' }, { type: 'fade' }],
      ['s1', 'transition', { type: 'fade', ms: 99 }, { type: 'fade', ms: 100 }],
    ]);
  });

  test('of an element', () => {
    rows([
      ['e1', 'pos', '', 'a'],
      ['e1', 'frame', [0, 0, 1], [0, 0, 1, 1]],
      ['e1', 'frame', [0, 0, -1, 1], [-1, 0, 0, 1]],
      ['e1', 'frame', [0, 0, 1.5, 1], [0, 0, 2, 1]],
      ['e1', 'rot', 21_600_000, 21_599_999],
      ['e1', 'flip', 'x', 'hv'],
      ['e1', 'group', 'a b', 'g1'],
      ['e1', 'alt', 'a'.repeat(1025), 'a'.repeat(1024)],
      ['e1', 'alt', 'a\tb', 'a\nb'],
      ['e1', 'link', { href: 'javascript:x' }, { page: 's9' }],
      ['e1', 'stroke', { type: 'solid' }, { type: 'none' }],
      ['e1', 'inset', [0, 0, 0], [0, 0, 0, 0]],
      ['e1', 'vAlign', 'center', 'middle'],
      ['e1', 'fit', 'shrink', 'grow'],
      ['e1', 'levels', [{ level: 1 }], [{ bold: true }]],
      ['sh1', 'geom', 'straight', 'ellipse'],
      ['ln1', 'geom', 'rect', 'straight'],
      ['ln1', 'ends', ['none'], ['none', 'arrow']],
      ['sh1', 'adjust', [], [5]],
      ['p1', 'alpha', 100_001, 100_000],
      ['p1', 'crop', [50_000, 0, 50_000, 0], [50_000, 0, 49_999, 0]],
      ['p1', 'image', 1, 'img9'],
      ['t1', 'headerRow', 'yes', true],
    ]);
  });

  test('of a row, a cell and the settings', () => {
    rows([
      ['row', 'size', 0, 1],
      ['cell', 'spanTo', ['r2'], ['r2', 'c1']],
      ['cell', 'borderTop', 'none', { type: 'none' }],
      ['settings', 'size', [914_399, 914_400], [914_400, 914_400]],
    ]);
  });

  test('hold no buffer, no BigInt and nothing undefined', () => {
    rows([
      ['e1', 'frame', [0, 0, 1, 1n], [0, 0, 1, 1]],
      ['e1', 'alt', new Uint8Array([65]), 'A'],
      ['e1', 'name', undefined, 'A'],
      ['sh1', 'fill', { type: 'solid', color: { c: 'dk1', tint: undefined } }, { type: 'solid', color: { c: 'dk1', tint: 1 } }],
      ['sh1', 'fill', { type: 'gradient', angle: 0, stops: [[0, { c: 'dk1', off: undefined }], [1, { c: 'dk1' }]] }, { type: 'none' }],
    ]);
  });
});

type Body = (doc: Y.Doc) => Y.XmlFragment;
const BODIES: [string, Body][] = [
  ['a text', (doc) => bodyOf(doc)],
  ['the notes', (doc) => pageOf(doc).get('notes') as Y.XmlFragment],
  ['a cell', (doc) => tableOf(doc, 'cells').get('r1:c1:n1')!.get('body') as Y.XmlFragment],
];

describe('a text body', () => {
  test.each(BODIES)('%s holds paragraphs only', (_label, body) => {
    const push = (name: string): Edit => (doc) => body(doc).push([new Y.XmlElement(name)]);
    refused('a heading', push('heading'));
    refused('a bare hard break', push('hardBreak'));
    accepted('a paragraph', push('paragraph'));
    refused('text outside a paragraph', (doc) => body(doc).push([new Y.XmlText('x')]));
  });

  test('a new one may have no paragraph', () => {
    accepted('empty', (doc) => bodyOf(doc).delete(0, 1));
  });

  test('a paragraph holds text, hard breaks and slide numbers', () => {
    const push = (name: string): Edit => (doc) => lineOf(doc).push([new Y.XmlElement(name)]);
    accepted('a hard break', push('hardBreak'));
    accepted('a slide number', push('slideNumber'));
    refused('an image', push('image'));
    refused('a paragraph in a paragraph', push('paragraph'));
    accepted('a run of text', (doc) => lineOf(doc).push([new Y.XmlText('x')]));
  });

  test('an inline element holds nothing', () => {
    const inside = (change: (element: Y.XmlElement) => void): Edit => (doc) => {
      const element = new Y.XmlElement('hardBreak');
      lineOf(doc).push([element]);
      change(element);
    };
    accepted('an empty one', inside(() => {}));
    refused('an attribute', inside((element) => element.setAttribute('align', 'left')));
    refused('a run of text', inside((element) => element.push([new Y.XmlText('x')])));
    refused('an element', inside((element) => element.push([new Y.XmlElement('slideNumber')])));
  });

  test('a paragraph has the attributes of the page and no other', () => {
    const write = (name: string, value: unknown): Edit => (doc) => lineOf(doc).setAttribute(name, value as string);
    const cases: [string, unknown, unknown][] = [
      ['align', 'middle', 'justify'],
      ['level', 9, 8],
      ['list', 'dash', 'number'],
      ['bullet', 'abcde', 'abcd'],
      ['numbering', '1', 'i.'],
      ['start', 0, 1],
      ['indent', -1, 0],
      ['hanging', 51_206_401, 51_206_400],
      ['lineSpacing', 9_999, 10_000],
      ['spaceBefore', 158_401, 158_400],
      ['spaceAfter', 1.5, 1],
    ];
    for (const [name, bad, good] of cases) {
      refused(`${name} ${bad}`, write(name, bad));
      accepted(`${name} ${good}`, write(name, good));
    }
    refused('an attribute of no name', write('color', 'red'));
    refused('a null of no name', write('color', null));
    accepted('null is no alignment', write('align', null));
    refused('a Map as an attribute', write('align', new Y.Map()));
    refused('an attribute of a run of text', (doc) => runOf(doc).setAttribute('align', 'left'));
  });

  test('a mark has its rule', () => {
    const mark = (key: string, value: unknown): Edit => (doc) => runOf(doc).format(0, 3, { [key]: value as object });
    const cases: [string, unknown, unknown][] = [
      ['bold', true, {}],
      ['italic', { off: 1 }, { off: true }],
      ['underline', { on: true }, { off: false }],
      ['strike', 'yes', {}],
      ['link', { href: 'javascript:x' }, { href: 'https://example.com' }],
      ['color', { value: 'red' }, { value: { c: 'accent1' } }],
      ['size', { value: 99 }, { value: 100 }],
      ['font', { value: '' }, { value: 'Inter' }],
    ];
    for (const [key, bad, good] of cases) {
      refused(`${key} ${JSON.stringify(bad)}`, mark(key, bad));
      accepted(`${key} ${JSON.stringify(good)}`, mark(key, good));
    }
    refused('a mark of no name', mark('blink', {}));
  });

  test('nothing else is in a text', () => {
    refused('an embed', (doc) => runOf(doc).insertEmbed(1, { picture: 1 }));
    refused('a Map in a text', (doc) => runOf(doc).insertEmbed(1, new Y.Map()));
    accepted('typed text', (doc) => runOf(doc).insert(5, ' world'));
  });

  test('plain text stands in a run only', () => {
    const under = idOf(lineOf(base));
    const written = (ref: number, bytes: number[]) => takes(base, rawUpdate(43, 0, [{ parent: under, content: { ref, bytes } }]));
    expect(written(4, [1, 120])).toBe(false);
    expect(written(3, [1, 1])).toBe(false);
    expect(written(5, [1, 49])).toBe(false);
    expect(written(7, [6])).toBe(true);
  });

  test('a key repeated in the JSON of a mark reads as its last', () => {
    const run = idOf(runOf(base));
    const bold = (json: string) => {
      const bytes = [4, ...new TextEncoder().encode('bold'), json.length, ...new TextEncoder().encode(json)];
      return takes(base, rawUpdate(43, 0, [{ parent: run, content: { ref: 6, bytes } }]));
    };
    expect(bold('{"off":1,"off":true}')).toBe(true);
    expect(bold('{"off":true,"off":1}')).toBe(false);
  });

  test('a deleted value names an attribute of the page', () => {
    const under = idOf(lineOf(base));
    const gone = (name: string) =>
      takes(base, rawUpdate(43, 0, [{ parent: under, key: name, content: { ref: 1, bytes: [1] } }], [[0, 1]]));
    expect(gone('color')).toBe(false);
    expect(gone('align')).toBe(true);
  });
});

test('a key takes one value', () => {
  const [client, clock] = idOf(elementOf(base, 'e1'));
  const text = (value: string) => [119, value.length, ...new TextEncoder().encode(value)];
  const names = (values: string[], deleted: [number, number][] = []) =>
    rawUpdate(43, 0, [{ parent: [client, clock], key: 'name', content: { ref: 8, bytes: [values.length, ...values.flatMap(text)] } }], deleted);
  expect(takes(base, names(['a']))).toBe(true);
  expect(takes(base, names(['a', 'b']))).toBe(false);
  expect(takes(base, names(['a', 'b'], [[0, 2]]))).toBe(true);
  expect(takes(base, names(['a', ''], [[0, 2]]))).toBe(false);
  expect(takes(base, names(['', 'a'], [[0, 2]]))).toBe(false);
  // A block the document holds in part is judged whole, and only its new end must be deleted.
  const one = after(base, (doc) => void elementOf(doc, 'e1').set('name', 'z'), 43);
  expect(takes(one, names(['a', 'b'], [[1, 1]]))).toBe(true);
  expect(takes(one, names(['a', 'b']))).toBe(false);
});

test('an update is judged by what it wrote, not by what the deck holds', () => {
  const stored = after(base, (doc) => {
    pageOf(doc).set('colour', 'red');
    elementOf(doc, 'e1').set('pos', '0');
    bodyOf(doc).push([new Y.XmlElement('heading')]);
    bodyOf(doc).push([paragraph()]);
  });
  const edit = change(copyOf(stored, 43), (doc) => void pageOf(doc).set('name', 'Plan'));
  expect(takes(stored, edit)).toBe(true);
});
