// The limits of docs/sheets.md on the demo, each reached and then passed, and what an update is read
// for. The cases follow crates/achilles-sheets/tests/{limits,edges}.rs.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import * as limits from '../../modules/workspace/sheets/model/limits';
import type { DocumentRules } from '../documentRules';
import { sheetRules, sheetRulesWith } from '../sheetRules';
import { addSheet, baseDoc, batchOf, change, CONTEXT, copyOf, type Edit, fill, judged, listOf, series, sheetOf } from './sheetRulesSupport';

const BATCH_ITEMS = 8_192;

/** Whether each edit of one client, sent after the other to one check of `base`, is taken. */
function takenInTurn(base: Y.Doc, edits: Edit[], rules: DocumentRules = sheetRules): boolean[] {
  const client = copyOf(base);
  const check = rules.open(base, CONTEXT);
  const taken = edits.map((edit) => check.takes(change(client, edit)));
  check.destroy();
  return taken;
}

function stored(build: (doc: Y.Doc) => void): Y.Doc {
  const doc = baseDoc();
  doc.transact(() => build(doc));
  return doc;
}

/** How many items the batches of one list hold, in every sheet. */
const held = (doc: Y.Doc, name: string) =>
  [...doc.getMap<Y.Map<unknown>>('sheets').keys()].reduce(
    (sum, id) => sum + listOf(doc, name, id).toArray().reduce((of, batch) => of + batch.length, 0),
    0,
  );

const push =
  (name: string, item: unknown, id = 's1'): Edit =>
  (doc) =>
    fill(listOf(doc, name, id), [item]);

const settings: Edit = (doc) => doc.getMap('settings').set('locale', 'en-US');

const cellEntry = (id: string) => [`${id}:c1`, 1];
const styleEntry = (id: string) => [`${id}:c1`, 'st1'];
const propsEntry = (id: string) => [id, { size: 20 }];

/** `lists` filled until one more item reaches `limit`. */
function nearly(limit: number, name: string, entry: (id: string) => unknown, before: (doc: Y.Doc) => void = () => {}) {
  return stored((doc) => {
    before(doc);
    fill(listOf(doc, name), series('x', limit - held(doc, name) - 1).map(entry));
  });
}

describe('the counts of the entry lists', () => {
  test('cells: at the limit a cell is replaced and other things are written, one more is refused', () => {
    const base = nearly(limits.MAX_CELLS, 'cells', cellEntry);
    const replace: Edit = (doc) => {
      batchOf(doc, 'cells').delete(0, 1);
      push('cells', cellEntry('new'))(doc);
    };
    expect(takenInTurn(base, [push('cells', cellEntry('last')), replace, settings, push('cells', cellEntry('past'))])).toEqual([true, true, true, false]);
  });

  test('cell styles', () => {
    const base = nearly(limits.MAX_CELL_STYLES, 'cellStyles', styleEntry);
    expect(takenInTurn(base, [push('cellStyles', styleEntry('last')), push('cellStyles', styleEntry('past'))])).toEqual([true, false]);
  });

  test('the props of rows and of columns count together', () => {
    const base = stored((doc) => {
      fill(listOf(doc, 'rowProps'), series('r', 200_000).map(propsEntry));
      fill(listOf(doc, 'colProps'), series('c', limits.MAX_PROPS - 200_000 - 1).map(propsEntry));
    });
    expect(takenInTurn(base, [push('colProps', propsEntry('last')), push('rowProps', propsEntry('past'))])).toEqual([true, false]);
  });
});

describe('the counts of rows and columns', () => {
  test('the rows of one sheet, and another sheet beside a full one', () => {
    const base = nearly(limits.MAX_SHEET_ROWS, 'rows', (id) => id, (doc) => addSheet(doc, 's2'));
    expect(takenInTurn(base, [push('rows', 'last'), push('rows', 'other', 's2'), push('rows', 'past')])).toEqual([true, true, false]);
  });

  test('the columns of one sheet', () => {
    const base = nearly(limits.MAX_SHEET_COLS, 'cols', (id) => id);
    expect(takenInTurn(base, [push('cols', 'last'), push('cols', 'past')])).toEqual([true, false]);
  });

  test('the row and column ids of all sheets', () => {
    const base = stored((doc) => {
      for (const id of ['s2', 's3']) addSheet(doc, id);
      fill(listOf(doc, 'rows'), series('a', 190_000));
      fill(listOf(doc, 'rows', 's2'), series('b', 190_000));
      const rest = limits.MAX_AXIS_IDS - 380_000 - batchOf(doc, 'rows').length - batchOf(doc, 'cols').length;
      fill(listOf(doc, 'rows', 's3'), series('d', rest - 1));
    });
    expect(takenInTurn(base, [push('rows', 'last', 's3'), push('cols', 'past', 's3')])).toEqual([true, false]);
  });

  test('the deleted ids', () => {
    const base = stored((doc) => {
      fill(listOf(doc, 'deletedRows'), series('r', 300_000));
      fill(listOf(doc, 'deletedCols'), series('c', limits.MAX_DELETED_IDS - 300_000 - 1));
    });
    expect(takenInTurn(base, [push('deletedCols', 'last'), push('deletedRows', 'past')])).toEqual([true, false]);
  });
});

describe('the counts of the maps, the order and the sheets', () => {
  const merge =
    (id: string): Edit =>
    (doc) =>
      (sheetOf(doc).get('merges') as Y.Map<unknown>).set(`${id}:c1`, `${id}:c2`);
  const style = (id: string): Edit => (doc) => doc.getMap('styles').set(id, { bold: true });
  const name = (id: string): Edit => (doc) => doc.getMap('names').set(id, '=1');
  const ordered = (id: string): Edit => (doc) => doc.getArray('order').push([id]);
  const sheet = (id: string): Edit => (doc) => addSheet(doc, id);

  const cases: [string, number, (doc: Y.Doc) => number, (id: string) => Edit][] = [
    ['merges', limits.MAX_MERGES, (doc) => (sheetOf(doc).get('merges') as Y.Map<unknown>).size, merge],
    ['styles', limits.MAX_STYLES, (doc) => doc.getMap('styles').size, style],
    ['defined names', limits.MAX_NAMES, (doc) => doc.getMap('names').size, name],
    ['order', limits.MAX_ORDER, (doc) => doc.getArray('order').length, ordered],
    ['sheets', limits.MAX_SHEETS, (doc) => doc.getMap('sheets').size, sheet],
  ];

  for (const [label, limit, size, write] of cases) {
    test(`${label}: the limit is reached and not passed`, () => {
      const base = stored((doc) => {
        for (let at = size(doc); at < limit - 1; at += 1) write(`n${at}`)(doc);
      });
      expect(takenInTurn(base, [write('last'), write('past')])).toEqual([true, false]);
    });
  }

  test('past a limit a document is still edited and made smaller, only growth is refused', () => {
    const base = stored((doc) => {
      for (let at = 0; at <= limits.MAX_STYLES; at += 1) style(`n${at}`)(doc);
    });
    const remove: Edit = (doc) => doc.getMap('styles').delete('n0');
    expect(takenInTurn(base, [style('n1'), settings, remove, style('past')])).toEqual([true, true, true, false]);
  });
});

describe('the items of one batch', () => {
  const full = (items: number) =>
    stored((doc) => batchOf(doc, 'cells').push(series('x', items - batchOf(doc, 'cells').length).map(cellEntry)));
  const intoFirst = (id: string): Edit => (doc) => batchOf(doc, 'cells').push([cellEntry(id)]);

  test('a batch is filled to the limit and not past it', () => {
    expect(takenInTurn(full(BATCH_ITEMS - 1), [intoFirst('last'), intoFirst('past')])).toEqual([true, false]);
  });

  test('a batch past the limit takes deletes and no new item', () => {
    const remove: Edit = (doc) => batchOf(doc, 'cells').delete(0, 1);
    expect(takenInTurn(full(BATCH_ITEMS + 100), [remove, intoFirst('past')])).toEqual([true, false]);
  });

  test('a new batch is judged the same', () => {
    const batch = (items: number): Edit => (doc) => listOf(doc, 'cells').push([Y.Array.from(series('x', items).map(cellEntry))]);
    expect(judged(baseDoc(), batch(BATCH_ITEMS))).toBe(true);
    expect(judged(baseDoc(), batch(BATCH_ITEMS + 1))).toBe(false);
  });

  test('a batch inside a batch is one item of it', () => {
    const base = stored((doc) => batchOf(doc, 'rows').push(series('x', BATCH_ITEMS - 1 - batchOf(doc, 'rows').length)));
    const inner: Edit = (doc) => batchOf(doc, 'rows').push([Y.Array.from(['inner'])]);
    const item: Edit = (doc) => batchOf(doc, 'rows').push(['past']);
    expect(takenInTurn(base, [inner, item])).toEqual([true, false]);
  });
});

test('the Yjs blocks of a document have a limit too', () => {
  const base = baseDoc();
  const blocks = [...base.store.clients.values()].reduce((sum, structs) => sum + structs.length, 0);
  const rules = sheetRulesWith({ maxBlocks: blocks + 1 });
  const zone: Edit = (doc) => doc.getMap('settings').set('timeZone', 'UTC');
  expect(takenInTurn(base, [settings, zone], rules)).toEqual([true, false]);
});

test('an update is judged by what it wrote, not by what the sheet already holds', () => {
  // Stored values that no update could write: an empty cell and a style that is none.
  const base = stored((doc) => {
    batchOf(doc, 'cells').push([['r9:c1', '']]);
    doc.getMap('styles').set('broken', 'none');
  });
  const edits: Edit[] = [
    (doc) => batchOf(doc, 'cells').push([['r3:c1', 2]]),
    (doc) => batchOf(doc, 'cells').delete(0, 1),
    (doc) => listOf(doc, 'cells').push([Y.Array.from([['r4:c1', 3]])]),
    (doc) => doc.getMap('styles').set('st2', { italic: true }),
  ];
  expect(takenInTurn(base, edits)).toEqual([true, true, true, true]);
  expect(judged(base, (doc) => batchOf(doc, 'cells').push([['r9:c2', '']]))).toBe(false);
});
