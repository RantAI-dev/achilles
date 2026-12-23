import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { SheetModel } from '../types';
import { batchesOf, done, importedDoc, measure, open, seededDoc } from './helpers';
import { workbookOf } from './workbookOf';

const column = (model: SheetModel, rows: number[], sheet = 's1') => rows.map((row) => model.view(sheet).cellAt(row, 1));
const numbered = (model: SheetModel, count: number, sheet = 's1') =>
  model.actions.setCells(sheet, Array.from({ length: count }, (_, i) => [i + 1, 1, i + 1] as [number, number, number]));

describe('inserting rows and columns', () => {
  test('moves what follows, with ids of 8 to 16 characters', () => {
    const { model } = open({}, seededDoc());
    numbered(model, 3);
    expect(model.actions.insertRows('s1', 2, 2)).toEqual({ done: true });
    const view = model.view('s1');
    expect(view.rowCount).toBe(1002);
    expect(column(model, [1, 2, 3, 4, 5])).toEqual([1, undefined, undefined, 2, 3]);
    const added = [view.rowAt(2), view.rowAt(3)] as string[];
    for (const id of added) expect(id).toMatch(/^[A-Za-z0-9_-]{8,16}$/);
    expect(new Set(added).size).toBe(2);
    model.actions.insertCols('s1', 1, 1);
    expect([view.colCount, view.cellAt(1, 2)]).toEqual([27, 1]);
  });

  test('also past the last one', () => {
    const { model } = open({}, seededDoc());
    model.actions.insertRows('s1', 1001, 3);
    model.actions.insertCols('s1', 27, 1);
    const view = model.view('s1');
    expect([view.rowCount, view.colCount, view.rowAt(1000), view.colAt(26)]).toEqual([1003, 27, 'r1000', 'c26']);
  });

  test('many go into new batches, and no batch passes 1,000 ids', async () => {
    const { doc, model } = open({}, seededDoc());
    numbered(model, 600);
    const found = measure(doc);
    await done(model.actions.insertRows('s1', 501, 5_000));
    const view = model.view('s1');
    expect(view.rowCount).toBe(6000);
    expect(column(model, [500, 501, 5501])).toEqual([500, undefined, 501]);
    expect(batchesOf(doc, 's1', 'rows').ids).toBeLessThanOrEqual(1000);
    // The seed's batch of 1,000 takes a few batches in its middle, not the ids.
    expect(batchesOf(doc, 's1', 'rows').longest).toBeLessThanOrEqual(1020);
    expect(found.items).toBeLessThanOrEqual(500);
    expect(found.list).toBeLessThanOrEqual(2000);
  });

  test('again and again at one place stays shallow and within the batch length', () => {
    const { doc, model } = open({}, seededDoc());
    for (let i = 0; i < 40; i += 1) model.actions.insertRows('s1', 500, 300);
    for (let i = 0; i < 40; i += 1) model.actions.insertRows('s1', 700, 100);
    expect(model.view('s1').rowCount).toBe(1000 + 40 * 400);
    const found = batchesOf(doc, 's1', 'rows');
    expect(found.ids).toBeLessThanOrEqual(1000);
    expect(found.longest).toBeLessThanOrEqual(1005);
    expect(found.deepest).toBeLessThanOrEqual(3);
  });

  test('is one step to undo and redo', () => {
    const { model } = open({}, seededDoc());
    numbered(model, 3);
    const before = workbookOf(model);
    model.actions.insertRows('s1', 2, 300);
    const after = model.view('s1').rowCount;
    model.undo();
    expect(model.view('s1').rowCount).toBe(1000);
    expect(column(model, [1, 2, 3])).toEqual([1, 2, 3]);
    model.redo();
    expect([after, model.view('s1').rowCount]).toEqual([1300, 1300]);
    model.undo();
    // The undone rows stay in the list as nothing: the same rows and contents are live.
    expect(workbookOf(model)).toEqual(before);
  });

  test('refuses past the limits and places that are not there', () => {
    const { model } = open({}, seededDoc());
    expect(model.actions.insertRows('s1', 1, 199_001)).toEqual({ refused: 'rows' });
    expect(model.actions.insertCols('s1', 1, 16_359)).toEqual({ refused: 'columns' });
    for (const [before, count] of [[0, 1], [1002, 1], [1, 0], [1, 1.5]]) {
      expect(model.actions.insertRows('s1', before, count)).toEqual({ refused: 'area' });
    }
    expect(model.actions.insertRows('gone', 1, 1)).toEqual({ refused: 'sheet' });
    expect(model.view('s1').rowCount).toBe(1000);
  });
});

describe('deleting rows and columns', () => {
  test('flags the ids and deletes their entries', () => {
    const { doc, model } = open({}, seededDoc());
    numbered(model, 4);
    model.actions.resizeRows('s1', 2, 2, 40);
    model.actions.deleteRows('s1', 2, 3);
    const view = model.view('s1');
    expect(view.rowCount).toBe(998);
    expect(column(model, [1, 2])).toEqual([1, 4]);
    expect([view.rowOf('r2'), view.rowSize(2)]).toEqual([null, undefined]);
    const sheet = model.raw.sheets.get('s1');
    expect([sheet?.deletedRows, sheet?.cells.size, sheet?.rowProps.size]).toEqual([['r2', 'r3'], 2, 0]);
    expect(doc.getMap<Y.Map<unknown>>('sheets').get('s1')?.get('deletedRows')).toBeDefined();
    model.actions.deleteCols('s1', 1, 1);
    expect([view.colCount, view.cellAt(1, 1), sheet?.cells.size]).toEqual([25, undefined, 0]);
  });

  test('undo brings the rows back with their ids, contents and size', () => {
    const { model } = open({}, seededDoc());
    numbered(model, 4);
    model.actions.resizeRows('s1', 2, 2, 40);
    const before = workbookOf(model);
    model.actions.deleteRows('s1', 2, 3);
    model.undo();
    expect(workbookOf(model)).toEqual(before);
    expect([model.view('s1').rowAt(2), model.view('s1').rowSize(2)]).toEqual(['r2', 40]);
  });

  test('many are split and undone in parts, each within rule W4', async () => {
    const { doc, model } = open({}, seededDoc());
    await done(model.actions.insertRows('s1', 1001, 5_000));
    await done(model.actions.setCells('s1', Array.from({ length: 12_000 }, (_, i) => [Math.floor(i / 2) + 1, (i % 2) + 1, i] as [number, number, number])));
    const before = workbookOf(model);
    const found = measure(doc);
    const deleted = model.actions.deleteRows('s1', 1, 5_000);
    expect(deleted).toBeInstanceOf(Promise);
    await done(deleted);
    expect(model.view('s1').rowCount).toBe(1000);
    expect(model.raw.sheets.get('s1')?.cells.size).toBe(2_000);
    await done(model.undo());
    expect(workbookOf(model)).toEqual(before);
    expect(found.items).toBeLessThanOrEqual(500);
    expect(found.bytes).toBeLessThanOrEqual(256 * 1024);
    expect(found.list).toBeLessThanOrEqual(2000);
  }, 60_000);
});

describe('sizes and hidden rows and columns', () => {
  test('are set, kept beside each other, and reset', () => {
    const { model } = open({}, seededDoc());
    const view = model.view('s1');
    model.actions.resizeRows('s1', 2, 3, 40);
    model.actions.hideRows('s1', 3, 4);
    expect([view.rowSize(2), view.rowSize(3), view.rowHidden(3), view.rowHidden(4), view.rowSize(4)]).toEqual([40, 40, true, true, undefined]);
    model.actions.resizeRows('s1', 2, 4, null);
    model.actions.showRows('s1', 1, 10);
    expect(model.raw.sheets.get('s1')?.rowProps.size).toBe(0);
    model.actions.resizeCols('s1', 1, 1, 2500);
    model.actions.hideCols('s1', 2, 2);
    expect([view.colSize(1), view.colHidden(2)]).toEqual([2500, true]);
    model.actions.showCols('s1', 2, 2);
    expect(view.colHidden(2)).toBe(false);
  });

  test('refuses a size the server would refuse', () => {
    const { model } = open({}, seededDoc());
    for (const size of [0, -1, 2501, Number.NaN]) {
      expect(model.actions.resizeRows('s1', 1, 1, size)).toEqual({ refused: 'value' });
    }
    expect(model.actions.resizeRows('s1', 3, 2, 10)).toEqual({ refused: 'area' });
  });
});

describe('a sheet with a batch of 8,000 rows', () => {
  test('takes inserts in a batch of their own, and other edits', async () => {
    const doc = importedDoc(8_000);
    const { model } = open({}, doc);
    const view = model.view('big');
    numbered(model, 8_000, 'big');
    const found = measure(doc);
    for (let i = 0; i < 3; i += 1) model.actions.insertRows('big', 4_000, 2);
    model.actions.insertRows('big', 1, 2);
    model.actions.insertRows('big', view.rowCount + 1, 2);
    await done(model.actions.insertRows('big', 6_000, 2_000));
    expect(view.rowCount).toBe(8_000 + 10 + 2_000);
    expect(column(model, [3, 4_002, 4_008], 'big')).toEqual([1, undefined, 4_000]);
    const rows = doc.getMap<Y.Map<unknown>>('sheets').get('big')?.get('rows') as Y.Array<Y.Array<unknown>>;
    // The long batch takes a batch or two in its middle, not the ids of every insert.
    expect(Math.max(...rows.toArray().map((batch) => batch.length))).toBeLessThanOrEqual(8_192);
    await done(model.actions.deleteRows('big', 100, 2_600));
    await done(model.actions.resizeRows('big', 1, 100, 30));
    expect(view.rowCount).toBe(8_000 + 10 + 2_000 - 2_501);
    expect(found.items).toBeLessThanOrEqual(500);
    expect(found.bytes).toBeLessThanOrEqual(256 * 1024);
    await done(model.undo());
    await done(model.undo());
    expect(view.rowCount).toBe(8_000 + 10 + 2_000);
    const anew = open({}, doc).model;
    expect(workbookOf(anew)).toEqual(workbookOf(model));
  }, 60_000);
});

/** A sheet whose row ids stand 32 batches deep, the most that is read. */
function deepDoc(): Y.Doc {
  const doc = importedDoc(0);
  let batch = (doc.getMap<Y.Map<unknown>>('sheets').get('big')?.get('rows') as Y.Array<Y.Array<unknown>>).get(0);
  doc.transact(() => {
    for (let level = 1; level <= 32; level += 1) {
      const inner = new Y.Array<unknown>();
      batch.push([inner]);
      batch = inner;
    }
    batch.push(['q1', 'q2']);
  }, 'remote');
  return doc;
}

describe('a batch takes no more than 8,192 items', () => {
  test('a full one has no place in its middle, and still one at either end', async () => {
    const doc = importedDoc(8_192);
    const { model } = open({}, doc);
    const found = measure(doc);
    expect(model.actions.insertRows('big', 4_000, 1)).toEqual({ refused: 'rows' });
    expect(model.actions.insertRows('big', 4_000, 5_000)).toEqual({ refused: 'rows' });
    expect(found.updates).toBe(0);
    await done(model.actions.insertRows('big', 1, 300));
    await done(model.actions.insertRows('big', model.view('big').rowCount + 1, 300));
    expect(model.view('big').rowCount).toBe(8_792);
    expect(batchesOf(doc, 'big', 'rows').longest).toBe(8_192);
  });

  test('the last room of one is taken, and no more', async () => {
    const doc = importedDoc(8_191);
    const { model } = open({}, doc);
    await done(model.actions.insertRows('big', 4_000, 1));
    expect(model.actions.insertRows('big', 6_000, 1)).toEqual({ refused: 'rows' });
    // The batch made for the first insert still takes more.
    await done(model.actions.insertRows('big', 4_000, 1));
    expect(batchesOf(doc, 'big', 'rows').longest).toBe(8_192);
  });

  test('also where batches cannot nest deeper', async () => {
    const doc = deepDoc();
    const { model } = open({}, doc);
    const found = measure(doc);
    expect(model.view('big').rowCount).toBe(2);
    expect(model.actions.insertRows('big', 2, 9_000)).toEqual({ refused: 'rows' });
    expect(found.updates).toBe(0);
    await done(model.actions.insertRows('big', 2, 500));
    expect([model.view('big').rowCount, model.view('big').rowAt(502)]).toEqual([502, 'q2']);
    expect(batchesOf(doc, 'big', 'rows').deepest).toBe(32);
    expect(found.list).toBeLessThanOrEqual(2_000);
  });
});
