import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { createSheetModel } from '../sheetModel';
import type { RawChange, RawSheet, SheetModel } from '../types';
import { randomOf, Writer } from './randomWriter';
import { workbookOf } from './workbookOf';

const editable = { editable: () => true };

/** A small workbook with a few batches in each list. */
function smallBase(): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = 2;
  for (const id of ['s1', 's2']) {
    const sheet = new Y.Map<unknown>();
    doc.getMap('sheets').set(id, sheet);
    for (const key of ['deletedRows', 'deletedCols', 'rowProps', 'colProps', 'cells', 'cellStyles']) sheet.set(key, new Y.Array());
    sheet.set('merges', new Y.Map());
    for (const [key, prefix, batches] of [['rows', 'r', 3], ['cols', 'c', 2]] as const) {
      const list = new Y.Array<Y.Array<string>>();
      sheet.set(key, list);
      for (let b = 0; b < batches; b += 1) list.push([Y.Array.from([1, 2, 3].map((i) => `${prefix}${b * 3 + i}`))]);
      // A batch inside the first, with ids the first also holds around it.
      const inner = new Y.Array<string>();
      list.get(0).insert(1, [inner as unknown as string]);
      inner.push([`${prefix}1`, `${prefix}2`]);
    }
    sheet.set('name', id);
    doc.getArray('order').push([id]);
  }
  return Y.encodeStateAsUpdate(doc);
}

interface Shadow {
  book: unknown;
  sheets: Map<string, unknown>;
}

const sheetCopy = (sheet: RawSheet) => ({
  fields: [sheet.name, sheet.state, sheet.color, sheet.frozenRows, sheet.frozenCols],
  rows: [...sheet.rows],
  cols: [...sheet.cols],
  deletedRows: [...sheet.deletedRows].sort(),
  deletedCols: [...sheet.deletedCols].sort(),
  rowProps: new Map(sheet.rowProps),
  colProps: new Map(sheet.colProps),
  cells: new Map(sheet.cells),
  cellStyles: new Map(sheet.cellStyles),
  merges: new Map(sheet.merges),
});

const bookCopy = (model: SheetModel) => ({
  order: [...model.raw.order],
  styles: new Map(model.raw.styles),
  names: new Map(model.raw.names),
  settings: [model.raw.locale, model.raw.timeZone],
});

/** What a listener knows when all it does is follow the changes it is told. */
function follower(model: SheetModel): () => void {
  const shadow: Shadow = { book: bookCopy(model), sheets: new Map() };
  for (const [id, sheet] of model.raw.sheets) shadow.sheets.set(id, sheetCopy(sheet));
  model.subscribe((changes: RawChange[]) => {
    for (const change of changes) {
      if (change.kind === 'book') shadow.book = bookCopy(model);
      else if (change.kind === 'sheet') shadow.sheets.set(change.sheet, sheetCopy(model.raw.sheets.get(change.sheet) as RawSheet));
      else {
        const sheet = shadow.sheets.get(change.sheet) as Record<string, Map<string, unknown>>;
        for (const [key, value] of change.set) {
          if (value === null) sheet[change.kind].delete(key);
          else sheet[change.kind].set(key, value);
        }
      }
    }
  });
  return () => {
    expect(shadow.book).toEqual(bookCopy(model));
    for (const [id, sheet] of model.raw.sheets) expect(shadow.sheets.get(id)).toEqual(sheetCopy(sheet));
  };
}

/** Everything a view gives, position by position. */
function seen(model: SheetModel) {
  return {
    workbook: workbookOf(model),
    views: model.raw.order.map((id) => {
      const view = model.view(id);
      const rows = Array.from({ length: view.rowCount }, (_, i) => view.rowAt(i + 1) as string);
      const cols = Array.from({ length: view.colCount }, (_, i) => view.colAt(i + 1) as string);
      return {
        rows,
        cols,
        rowNumbers: rows.map((row) => view.rowOf(row)),
        colReaches: model.raw.sheets.get(id)?.cols.map((col) => view.colReach(col)),
        styles: rows.map((_, r) => cols.map((_, c) => view.styleAt(r + 1, c + 1))),
        used: view.usedArea(),
        merges: view.merges,
      };
    }),
  };
}

function run(seed: number, steps: number): void {
  const random = randomOf(seed);
  const base = smallBase();
  const writers = [new Writer('a', 10, base), new Writer('b', 11, base)];
  const models = writers.map((writer) => createSheetModel(writer.doc, editable));
  const followers = models.map(follower);
  for (let step = 0; step < steps; step += 1) {
    const who = random(2);
    // Updates arrive late and one at a time, so the two writers' edits cross.
    if (random(3) === 0) {
      const update = writers[1 - who].outbox.shift();
      if (update) writers[who].receive(update);
    } else writers[who].step(random);
    const anew = createSheetModel(writers[who].doc, editable);
    expect(seen(models[who])).toEqual(seen(anew));
    anew.destroy();
    followers[who]();
  }
  for (const [at, writer] of writers.entries()) {
    for (const update of writers[1 - at].outbox.splice(0)) writer.receive(update);
  }
  expect(workbookOf(models[0])).toEqual(workbookOf(models[1]));
}

describe('the model follows the document', () => {
  for (let seed = 1; seed <= 16; seed += 1) {
    test(`two writers whose updates cross, seed ${seed}`, () => run(seed, 250));
  }

  test('a sheet deleted and restored by undo is told whole', () => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, smallBase());
    const model = createSheetModel(doc, editable);
    const check = follower(model);
    const undo = new Y.UndoManager(doc.getArray('order'), { trackedOrigins: new Set(['me']) });
    doc.transact(() => doc.getArray('order').delete(1, 1), 'me');
    check();
    expect(model.raw.order).toEqual(['s1']);
    undo.undo();
    check();
    expect(model.raw.order).toEqual(['s1', 's2']);
  });

  test('a document that gets its first content from another is told whole', () => {
    const doc = new Y.Doc();
    const model = createSheetModel(doc, editable);
    const told: [RawChange[], string][] = [];
    model.subscribe((changes, origin) => told.push([changes, origin]));
    Y.applyUpdate(doc, smallBase());
    expect(told).toEqual([[[{ kind: 'book' }, { kind: 'sheet', sheet: 's1' }, { kind: 'sheet', sheet: 's2' }], 'other']]);
    expect(model.raw.order).toEqual(['s1', 's2']);
    expect(model.view('s1').rowCount).toBe(9);
  });
});
