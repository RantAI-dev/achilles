// What the demo refuses in an update of a sheet, each refusal beside the nearest accepted change.
// The cases follow crates/achilles-sheets/tests/{grammar,structure}.rs.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { SHEET_SEED } from '../../modules/workspace/sheets/model/seed';
import { createSheetModel } from '../../modules/workspace/sheets/model/sheetModel';
import type { ActionReturn } from '../../modules/workspace/sheets/model/types';
import { sheetRules } from '../sheetRules';
import {
  addSheet,
  anyContent,
  ARRAY_CONTENT,
  baseDoc,
  batchOf,
  change,
  CONTEXT,
  copyOf,
  type Edit,
  EMPTY_MAP,
  gcUpdate,
  judged,
  listOf,
  LISTS,
  NINE,
  rawUpdate,
  sheetOf,
  sheetsOf,
  takes,
  textValue,
} from './sheetRulesSupport';

const base = baseDoc();

const refused = (label: string, edit: Edit) => expect([label, judged(base, edit)]).toEqual([label, false]);
const accepted = (label: string, edit: Edit) => expect([label, judged(base, edit)]).toEqual([label, true]);

/** A rule as a row: what it is, the value refused, the nearest value accepted. */
type Row = [string, unknown, unknown];

function table(rows: Row[], write: (value: unknown) => Edit) {
  for (const [label, bad, good] of rows) {
    refused(label, write(bad));
    accepted(label, write(good));
  }
}

const inBatch = (list: string) => (item: unknown): Edit => (doc) => batchOf(doc, list).push([item]);
const cell = (value: unknown) => inBatch('cells')(['r3:c2', value]);
const sheetKey = (key: string) => (value: unknown): Edit => (doc) => sheetOf(doc).set(key, value);
const rootKey = (root: string, key: string) => (value: unknown): Edit => (doc) => doc.getMap(root).set(key, value);

const chars = (count: number) => 'a'.repeat(count);
const nested = (depth: number) => `=${'('.repeat(depth)}1${')'.repeat(depth)}`;
const array = (f: string, to: unknown) => ({ f, to });

describe('the first content of a sheet', () => {
  const locale = (client: number, from: Y.Doc) => change(copyOf(from, client), (doc) => doc.getMap('settings').set('locale', 'en-US'));

  test('an empty sheet takes the seed and nothing else', () => {
    expect(takes(new Y.Doc(), SHEET_SEED)).toBe(true);
    const asClientOne = change(copyOf(new Y.Doc(), 1), (doc) => addSheet(doc, 's1'));
    const withDelete = Uint8Array.from([...SHEET_SEED.slice(0, -1), 1, 1, 1, 0, 1]);
    const others: [string, Uint8Array][] = [
      ['a setting of another client', locale(7, new Y.Doc())],
      ['a setting of client 1', locale(1, new Y.Doc())],
      ['another sheet by client 1', asClientOne],
      ['a whole stored document', Y.encodeStateAsUpdate(base)],
      ['the seed and another write in one update', Y.mergeUpdates([SHEET_SEED, locale(7, new Y.Doc())])],
      ['the seed with a delete', withDelete],
    ];
    for (const [label, update] of others) expect([label, takes(new Y.Doc(), update)]).toEqual([label, false]);
  });

  test('after the seed client 1 writes nothing new, and the seed again changes nothing', () => {
    const seeded = new Y.Doc();
    Y.applyUpdate(seeded, SHEET_SEED);
    expect(takes(seeded, locale(1, seeded))).toBe(false);
    expect(takes(seeded, locale(7, seeded))).toBe(true);
    const check = sheetRules.open(new Y.Doc(), CONTEXT);
    expect(check.takes(SHEET_SEED)).toBe(true);
    expect(check.takes(locale(7, seeded))).toBe(true);
    expect(check.takes(SHEET_SEED)).toBe(true);
    check.destroy();
  });

  test('a document that did not start from the seed takes none', () => {
    const imported = new Y.Doc();
    imported.clientID = 2;
    imported.transact(() => imported.getMap('settings').set('locale', 'en-GB'));
    expect(takes(imported, SHEET_SEED)).toBe(false);
    expect(takes(imported, locale(1, new Y.Doc()))).toBe(false);
    expect(takes(imported, locale(7, imported))).toBe(true);
  });
});

describe('cells', () => {
  test('content', () => {
    table(
      [
        ['an empty string', '', 'a'],
        ['null', null, false],
        ['undefined', undefined, 0],
        ['NaN', NaN, 1.5],
        ['infinity', Infinity, Number.MAX_VALUE],
        ['-infinity', -Infinity, -1.5],
        ['a bigint', 1n, 1],
        ['a buffer', Uint8Array.of(1), 'x'],
        ['an array', [1], true],
        ['an empty map', {}, array('=1', 'r2:c2')],
        ['a formula without to', { f: '=1' }, '=1'],
        ['to without a formula', { to: 'r2:c2' }, array('=1', 'r2:c2')],
        ['a third key', { f: '=1', to: 'r2:c2', x: 1 }, array('=1', 'r2:c2')],
        ['an array formula without =', array('1', 'r2:c2'), array('=', 'r2:c2')],
        ['to without a column', array('=1', 'r2'), array('=1', 'r2:c2')],
        ['to of three ids', array('=1', 'r2:c2:r1'), array('=1', 'zz:yy')],
        ['to as a number', array('=1', 1), array('=1', 'r2:c2')],
        ['a bad token', '=`r1`', '=`r1,:r1,`'],
        ['an open token', '=`r1,c1', '=`r1,c1`'],
        ['nesting of 65', nested(65), nested(64)],
        ['a bracket too many', '=(1))', '=((1)'],
        ['a brace too many', '=1}', '=(}'],
        ['a NUL', '=1\u0000', '=1\t\n2'],
        ['a carriage return', '=1\r', '=1\n'],
        ['a control character in a string', '="\u007f"', '="(`"'],
        ['a bad array token', array('=`r1`', 'r2:c2'), array('=`r1,c1`', 'r2:c2')],
      ],
      cell,
    );
  });

  test('literal text may hold what a formula may not', () => {
    for (const value of ['`', "'", '(((((', '="abc', '=#N/A']) accepted(value, cell(value));
  });

  test('text and formulas have a length in UTF-16 units', () => {
    const formula = (units: number) => `=${'1'.repeat(units - 1)}`;
    const emoji = '😀'.repeat(16_383);
    table(
      [
        ['text', chars(32_768), chars(32_767)],
        ['text of two-unit characters', `${emoji}😀`, `${emoji}a`],
        ['text after a quote prefix', `'${chars(32_768)}`, `'${chars(32_767)}`],
        ['formula', formula(8_193), formula(8_192)],
        ['array formula', array(formula(8_193), 'r3:c2'), array(formula(8_192), 'r3:c2')],
      ],
      cell,
    );
    table([['a defined name', formula(8_193), formula(8_192)]], rootKey('names', 'tax'));
  });

  test('keys and entry shapes', () => {
    const pair = (key: unknown) => [key, 1];
    table(
      [
        ['a key without a colon', pair('r1c1'), pair('r1:c1')],
        ['a key of three ids', pair('r1:c1:c2'), pair('r1:c2')],
        ['an empty row id', pair(':c1'), pair('r:c1')],
        ['an empty column id', pair('r1:'), pair('r1:c')],
        ['a 17-character id', pair(`${chars(17)}:c1`), pair(`${chars(16)}:c1`)],
        ['a space in an id', pair('r 1:c1'), pair('r_-1:c1')],
        ['a number as the key', [1, 1], pair('r1:c1')],
        ['one element', ['r1:c1'], pair('r1:c1')],
        ['three elements', ['r1:c1', 1, 2], pair('r1:c1')],
        ['a string as the entry', 'r1:c1', pair('r1:c1')],
        ['a map as the entry', { 'r1:c1': 1 }, pair('r1:c1')],
      ],
      inBatch('cells'),
    );
  });

  test('cell styles', () => {
    table(
      [
        ['a bad style id', 'st 1', 'st1'],
        ['a number', 1, 'unknown'],
        ['a style map in place of an id', {}, 'st1'],
      ],
      (value) => inBatch('cellStyles')(['r1:c1', value]),
    );
    table([['a bad key', 'r1', 'r1:c1']], (key) => inBatch('cellStyles')([key, 'st1']));
  });
});

describe('props and styles', () => {
  test.each(['rowProps', 'colProps'])('%s', (list) => {
    table(
      [
        ['not a map', 1, {}],
        ['an unknown key', { width: 1 }, { size: 1 }],
        ['size 0', { size: 0 }, { size: 0.1 }],
        ['size below 0', { size: -1 }, { size: 1 }],
        ['size 2500.5', { size: 2_500.5 }, { size: 2_500 }],
        ['size as text', { size: '1' }, { size: 1 }],
        ['hidden false', { hidden: false }, { hidden: true }],
        ['a bad style id', { style: 'a b' }, { style: 'st1' }],
        ['a number as style', { style: 1 }, { style: 'zz' }],
      ],
      (value) => inBatch(list)(['r1', value]),
    );
    table([['a cell key', 'r1:c1', 'r1']], (key) => inBatch(list)([key, {}]));
  });

  test('a style', () => {
    const edge = (held: unknown) => ({ border: { top: held } });
    const thin = edge({ style: 'thin' });
    const rows: Row[] = [
      ['not a map', 'bold', {}],
      ['an array', [], {}],
      ['an unknown key', { blink: true }, {}],
      ['the name of a built-in', { toString: 'x' }, {}],
      ['numFmt empty', { numFmt: '' }, { numFmt: '0' }],
      ['numFmt as a number', { numFmt: 1 }, { numFmt: '0.00' }],
      ['numFmt of 256', { numFmt: chars(256) }, { numFmt: chars(255) }],
      ['size 0.5', { size: 0.5 }, { size: 1 }],
      ['size 409.5', { size: 409.5 }, { size: 409 }],
      ['size as text', { size: '12' }, { size: 10.5 }],
      ['font empty', { font: '' }, { font: 'A' }],
      ['font of 65', { font: chars(65) }, { font: chars(64) }],
      ['a colour that is not hex', { color: '#GGGGGG' }, { color: '#abcdef' }],
      ['a short colour', { color: '#fff' }, { color: '#FFFFFF' }],
      ['a colour without #', { color: 'ffffff0' }, { color: '#000000' }],
      ['a colour of null', { color: null }, { color: '#000000' }],
      ['a named fill', { fill: 'red' }, { fill: '#ff0000' }],
      ['align middle', { align: 'middle' }, { align: 'center' }],
      ['vAlign center', { vAlign: 'center' }, { vAlign: 'middle' }],
      ['border as a number', { border: 1 }, { border: {} }],
      ['border of null', { border: null }, { border: {} }],
      ['an unknown border side', { border: { inner: { style: 'thin' } } }, thin],
      ['a side that is not a map', edge('thin'), thin],
      ['a side of null', edge(null), thin],
      ['a side without style', edge({ color: '#000000' }), thin],
      ['an unknown line style', edge({ style: 'hair' }), edge({ style: 'dotted' })],
      ['a named border colour', edge({ style: 'thin', color: 'red' }), edge({ style: 'double', color: '#112233' })],
      ['a border colour of undefined', edge({ style: 'thin', color: undefined }), thin],
      ['an unknown side key', edge({ style: 'thin', width: 1 }), edge({ style: 'medium' })],
      ...['bold', 'italic', 'underline', 'strike', 'wrap'].map((flag): Row => [flag, { [flag]: false }, { [flag]: true }]),
    ];
    table(rows, rootKey('styles', 'st2'));
  });

  test('a style id', () => {
    refused('a space', rootKey('styles', 'st 2')({}));
    accepted('a style id', rootKey('styles', 'st_2-A')({}));
    refused('17 characters', rootKey('styles', chars(17))({}));
    accepted('16 characters', rootKey('styles', chars(16))({}));
  });
});

describe('names, settings and the keys of a sheet', () => {
  test('defined names', () => {
    for (const [bad, good] of [
      ['1abc', '_abc'],
      ['.a', 'a.b_1'],
      ['a b', '\\back'],
      ['a-b', 'Ünits'],
      ['', 'a'],
      ['s 1/abc', 's1/abc'],
      ['s1/1abc', 'zz/abc'],
      ['s1/', 's1/_'],
      ['s1/a/b', 's1/ab'],
      [chars(256), chars(255)],
      [`abcd/${'\u{20000}'.repeat(255)}`, `abc/${'\u{20000}'.repeat(255)}`],
    ]) {
      refused(bad, rootKey('names', bad)('=1'));
      accepted(good, rootKey('names', good)('=1'));
    }
    table(
      [
        ['a number', 1, '=1'],
        ['a value without =', '1', '=1'],
        ['a bad token', '=`r1`', '=`s1!r1,c1`'],
        ['an array formula', array('=1', 'r1:c1'), '=SUM(1)'],
      ],
      rootKey('names', 'tax'),
    );
  });

  test('settings', () => {
    refused('an unknown setting', rootKey('settings', 'theme')('dark'));
    accepted('a time zone', rootKey('settings', 'timeZone')('Etc/GMT+7'));
    table(
      [
        ['empty', '', 'en'],
        ['a space', 'en US', 'en_US'],
        ['a number', 1, 'de-DE'],
        ['65 characters', chars(65), chars(64)],
      ],
      rootKey('settings', 'locale'),
    );
  });

  test('the keys of a sheet and their values', () => {
    refused('an unknown sheet key', sheetKey('owner')('me'));
    refused('a key named as a built-in', sheetKey('toString')('me'));
    for (const bad of ['[', ']', ':', '*', '?', '/', '\\', '`', '\u0001', '\n', '\u0085']) refused(bad, sheetKey('name')(`a${bad}b`));
    accepted('punctuation', sheetKey('name')("a-b (1) 'x' & é!"));
    const keyed: [string, Row[]][] = [
      [
        'name',
        [
          ['empty', '', 'a'],
          ['a leading apostrophe', "'a", "a'b"],
          ['a trailing apostrophe', "a'", "a'b"],
          ['a number', 1, '1'],
          ['null', null, 'a'],
          ['32 units', chars(32), chars(31)],
          ['16 emoji', '😀'.repeat(16), `${'😀'.repeat(15)}a`],
        ],
      ],
      ['state', [['very hidden', 'veryHidden', 'hidden'], ['a flag', true, 'visible']]],
      ['color', [['five digits', '#12345', '#123456'], ['a number', 1, '#aAbBcC']]],
      ['frozenRows', [['below 0', -1, 0], ['1001', 1_001, 1_000], ['a fraction', 1.5, 1], ['text', '1', 1]]],
      ['frozenCols', [['below 0', -1, 0], ['1001', 1_001, 1_000]]],
    ];
    for (const [key, rows] of keyed) table(rows, sheetKey(key));
    accepted('a removed colour', (doc) => sheetOf(doc).delete('color'));
  });
});

describe('ids and merges', () => {
  test.each(['rows', 'cols', 'deletedRows', 'deletedCols'])('the ids of %s', (list) => {
    table(
      [
        ['a bad id', 'r 1', 'r_1'],
        ['an empty id', '', 'r'],
        ['17 characters', chars(17), chars(16)],
        ['a number', 1, '1'],
        ['an entry', ['r1', 1], 'r9'],
        ['a cell key', 'r1:c1', 'r9'],
      ],
      inBatch(list),
    );
  });

  test('the tab order', () => {
    table(
      [
        ['a bad sheet id', 's 9', 's9'],
        ['17 characters', chars(17), chars(16)],
        ['a number', 9, '9'],
      ],
      (value) => (doc) => doc.getArray('order').push([value]),
    );
  });

  test('merges', () => {
    const merge = (key: string, value: unknown): Edit => (doc) => (sheetOf(doc).get('merges') as Y.Map<unknown>).set(key, value);
    refused('a key of one id', merge('r1', 'r2:c2'));
    refused('a bad key', merge('r1:c 1', 'r2:c2'));
    refused('a value of one id', merge('r1:c1', 'r2'));
    refused('a number', merge('r1:c1', 1));
    refused('a map', merge('r1:c1', {}));
    accepted('a merge', merge('r1:c1', 'r2:c2'));
    accepted('a merge of one cell', merge('r1:c1', 'r1:c1'));
  });
});

/** The client and clock of the item that holds a type, to write into it by hand. */
const idOf = (type: Y.AbstractType<unknown>): [number, number] => [type._item!.id.client, type._item!.id.clock];

describe('roots, places and kinds of content', () => {
  test('only the five roots and their places', () => {
    refused('an undeclared root', (doc) => doc.getArray('extra').push([1]));
    refused('an undeclared map', (doc) => doc.getMap('extra').set('k', 1));
    refused('a key in order', (doc) => doc.getMap('order').set('k', 's9'));
    refused('no key in settings', (doc) => doc.getArray('settings').push(['en']));
    refused('no key in styles', (doc) => doc.getArray('styles').push([{}]));
    refused('no key in names', (doc) => doc.getArray('names').push(['=1']));
    refused('no key in sheets', (doc) => doc.getArray('sheets').push([new Y.Map()]));
    const byHand: [string, Uint8Array][] = [
      ['no key in a sheet', rawUpdate(9, 0, [{ parent: idOf(sheetOf(base)), content: anyContent(textValue('x')) }])],
      ['no key in merges', rawUpdate(9, 0, [{ parent: idOf(sheetOf(base).get('merges') as Y.Map<unknown>), content: anyContent(textValue('r1:c1')) }])],
      ['a key in a batch', rawUpdate(9, 0, [{ parent: idOf(batchOf(base, 'cells')), key: 'k', content: anyContent(textValue('x')) }])],
      ['a key in a list', rawUpdate(9, 0, [{ parent: idOf(listOf(base, 'cells')), key: 'k', content: ARRAY_CONTENT }])],
      ['a collected block', gcUpdate(9)],
    ];
    for (const [label, update] of byHand) expect([label, takes(base, update)]).toEqual([label, false]);
  });

  test('each place takes only its kind of content', () => {
    const contents: [string, () => unknown][] = [
      ['an array type', () => new Y.Array()],
      ['a map type', () => new Y.Map()],
      ['a text type', () => new Y.Text('a')],
      ['an XML element', () => new Y.XmlElement('p')],
      ['an XML fragment', () => new Y.XmlFragment()],
      ['an XML text', () => new Y.XmlText()],
      ['a subdocument', () => new Y.Doc()],
      ['bytes', () => Uint8Array.of(1)],
    ];
    for (const [label, made] of contents) {
      refused(`${label} in the order`, (doc) => doc.getArray('order').push([made()]));
      refused(`${label} under a style id`, (doc) => doc.getMap('styles').set('st2', made()));
      refused(`${label} as a sheet name`, (doc) => sheetOf(doc).set('name', made()));
      // Batches nest in the axes only, so an array is no entry anywhere else.
      refused(`${label} in a batch of entries`, (doc) => batchOf(doc, 'cells').push([made()]));
    }
    refused('text in the order', (doc) => doc.getText('order').insert(0, 'x'));
    refused('a value where a batch belongs', (doc) => listOf(doc, 'cells').push([['r3:c2', 1] as never]));
    refused('a map where a batch belongs', (doc) => listOf(doc, 'cells').push([new Y.Map() as never]));
  });

  test('deleted content stands only where a value could', () => {
    const added = (into: () => Y.Array<unknown> | undefined, list: (doc: Y.Doc) => Y.Array<unknown>): Edit => (doc) => {
      const target = into() ?? list(doc);
      target.push([['r3:c2', 1]]);
      target.delete(target.length - 1, 1);
    };
    refused('where a batch belongs', added(() => undefined, (doc) => listOf(doc, 'cells') as unknown as Y.Array<unknown>));
    accepted('an entry added and removed', added(() => undefined, (doc) => batchOf(doc, 'cells')));
    accepted('a removed tab', added(() => undefined, (doc) => doc.getArray('order')));
    accepted('a colour set and removed', (doc) => {
      sheetOf(doc).set('state', 'hidden');
      sheetOf(doc).delete('state');
    });
  });

  test('only the two axes hold batches inside batches', () => {
    for (const list of LISTS) {
      const edit: Edit = (doc) => {
        const inner = new Y.Array<unknown>();
        batchOf(doc, list).push([inner]);
        if (list === 'rows' || list === 'cols') inner.push(['n1']);
      };
      (list === 'rows' || list === 'cols' ? accepted : refused)(list, edit);
    }
  });

  test('batches nest at most 32 deep', () => {
    const deep = (levels: number): Edit => (doc) => {
      let batch = batchOf(doc, 'rows');
      for (let level = 0; level < levels; level += 1) {
        const inner = new Y.Array<unknown>();
        batch.push([inner]);
        batch = inner;
      }
      batch.push(['n1']);
    };
    accepted('32 deep', deep(32));
    refused('33 deep', deep(33));
  });

  test('a map entry of several values passes only when all are deleted', () => {
    const two = (deleted: [number, number][]) =>
      rawUpdate(9, 0, [{ parent: 'styles', key: 'st2', content: anyContent(EMPTY_MAP, EMPTY_MAP) }], deleted);
    expect(takes(base, rawUpdate(9, 0, [{ parent: 'styles', key: 'st2', content: anyContent(EMPTY_MAP) }]))).toBe(true);
    expect(takes(base, two([]))).toBe(false);
    expect(takes(base, two([[0, 1]]))).toBe(false);
    expect(takes(base, two([[0, 2]]))).toBe(true);
  });

  test('an update that needs what the room lacks is refused', () => {
    const writer = copyOf(base, 9);
    change(writer, (doc) => batchOf(doc, 'cells').push([['r3:c2', 1]]));
    const second = change(writer, (doc) => batchOf(doc, 'cells').push([['r4:c2', 1]]));
    expect(takes(base, second)).toBe(false);
  });
});

describe('structure', () => {
  test('a new sheet brings all nine nested types, each of its kind', () => {
    accepted('all nine', (doc) => addSheet(doc, 's9'));
    for (const name of NINE) {
      refused(`without ${name}`, (doc) => addSheet(doc, 's9', name));
      refused(`${name} of the other kind`, (doc) => addSheet(doc, 's9', undefined, name));
      refused(`a second ${name}`, (doc) => sheetOf(doc).set(name, name === 'merges' ? new Y.Map() : new Y.Array()));
    }
    refused('a second map under s1', (doc) => addSheet(doc, 's1'));
    refused('a bad sheet id', (doc) => addSheet(doc, 's 9'));
    refused('an array as a sheet', (doc) => sheetsOf(doc).set('s9', new Y.Array() as never));
    refused('a value as a sheet', (doc) => sheetsOf(doc).set('s9', {} as never));
  });

  test('a sheet made and filled in one update', () => {
    accepted('filled', (doc) => {
      const sheet = addSheet(doc, 's9');
      for (const name of LISTS) (sheet.get(name) as Y.Array<unknown>).push([new Y.Array()]);
      batchOf(doc, 'rows', 's9').push(['n1']);
      batchOf(doc, 'cells', 's9').push([['n1:n2', 1]]);
      doc.getArray('order').push(['s9']);
    });
    refused('with a bad cell', (doc) => {
      const sheet = addSheet(doc, 's9');
      (sheet.get('cells') as Y.Array<unknown>).push([Y.Array.from([['n1:n2', '']])]);
    });
  });

  test('structure is never deleted', () => {
    refused('the sheet', (doc) => sheetsOf(doc).delete('s1'));
    for (const name of NINE) refused(name, (doc) => sheetOf(doc).delete(name));
    for (const name of LISTS) refused(`the batch of ${name}`, (doc) => listOf(doc, name).delete(0, 1));
    refused('a batch made and removed in one update', (doc) => {
      listOf(doc, 'cells').push([new Y.Array()]);
      listOf(doc, 'cells').delete(1, 1);
    });
    accepted('the ids of a batch', (doc) => batchOf(doc, 'rows').delete(0, 5));
    accepted('the entries of a batch', (doc) => batchOf(doc, 'cells').delete(0, 2));
  });

  test('a whole sheet is deleted by its entries and its tab', () => {
    accepted('gone', (doc) => {
      doc.getArray('order').delete(0, 1);
      batchOf(doc, 'rows').delete(0, batchOf(doc, 'rows').length);
      batchOf(doc, 'cols').delete(0, batchOf(doc, 'cols').length);
      batchOf(doc, 'cells').delete(0, 2);
    });
  });
});

/** Waits for every part of an action, so that all its updates are out. */
const done = async (result: ActionReturn) => expect(await result).toHaveProperty('done', true);

test('takes every update the document model writes, undo and redo too', async () => {
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array) => updates.push(update));
  const model = createSheetModel(doc, { editable: () => true, pause: () => Promise.resolve() });
  const { actions } = model;
  const area = { top: 1, left: 1, bottom: 2, right: 3 };
  await done(actions.setCells('s1', [[1, 1, 'Plan'], [2, 1, 12], [2, 2, true], [3, 1, '=1+2']]));
  await done(actions.setStyle('s1', area, { bold: true, numFmt: '#,##0', border: { top: { style: 'thin', color: '#000000' } } }));
  await done(actions.insertRows('s1', 2, 300));
  await done(actions.insertCols('s1', 1, 2));
  await done(actions.deleteRows('s1', 5, 9));
  await done(actions.deleteCols('s1', 4, 4));
  await done(actions.resizeRows('s1', 1, 3, 40));
  await done(actions.hideCols('s1', 2, 2));
  await done(actions.showCols('s1', 2, 2));
  await done(actions.merge('s1', { top: 8, left: 1, bottom: 9, right: 2 }));
  await done(actions.unmerge('s1', { top: 8, left: 1, bottom: 9, right: 2 }));
  await done(actions.freeze('s1', 1, 1));
  await done(actions.clearFormat('s1', area));
  await done(actions.addSheet('Notes'));
  const notes = model.raw.order[1];
  await done(actions.duplicateSheet('s1', 'Copy'));
  await done(actions.renameSheet(notes, 'Ideas'));
  await done(actions.colorSheet(notes, '#aabbcc'));
  await done(actions.setSheetState(notes, 'hidden'));
  await done(actions.moveSheet(notes, 0));
  await done(actions.moveCells('s1', area, notes, 4, 4));
  await done(actions.deleteSheet(notes));
  for (let step = 0; step < 8; step += 1) await done(model.undo());
  for (let step = 0; step < 8; step += 1) await done(model.redo());
  model.destroy();

  const check = sheetRules.open(new Y.Doc(), CONTEXT);
  expect(updates.length).toBeGreaterThan(30);
  expect(updates.map((update) => check.takes(update))).toEqual(updates.map(() => true));
  check.destroy();
});
