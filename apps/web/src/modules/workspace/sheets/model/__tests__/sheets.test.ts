import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { ActionReturn, SheetModel } from '../types';
import { done, importedDoc, measure, open, seededDoc } from './helpers';
import { workbookOf } from './workbookOf';

const added = (result: ActionReturn | Awaited<ActionReturn>): string => (result as { sheet: string }).sheet;
const names = (model: SheetModel) => model.raw.order.map((id) => model.raw.sheets.get(id)?.name);
const fill = (rows: number) =>
  Array.from({ length: rows * 2 }, (_, i) => [Math.floor(i / 2) + 1, (i % 2) + 1, i] as [number, number, number]);
/** A stored formula: each reference is written between braces here, between backticks in the cell. */
const formula = (text: string) => text.replaceAll('{', '`').replaceAll('}', '`');

describe('adding a sheet', () => {
  test('puts a sheet of 1,000 rows and 26 columns with new ids at the end', () => {
    const { model } = open();
    const id = added(model.actions.addSheet('Plan'));
    expect(id).toMatch(/^[A-Za-z0-9_-]{8,16}$/);
    expect(names(model)).toEqual(['Sheet1', 'Plan']);
    const view = model.view(id);
    expect([view.rowCount, view.colCount]).toEqual([1000, 26]);
    expect(view.rowAt(1)).toMatch(/^[A-Za-z0-9_-]{8,16}$/);
    model.actions.setCells(id, [[1, 1, 'x']]);
    expect(view.cellAt(1, 1)).toBe('x');
  });

  test('is one step to undo and redo, contents written after it kept', () => {
    const { model } = open();
    const id = added(model.actions.addSheet('Plan'));
    model.actions.setCells(id, [[1, 1, 'x']]);
    model.undo();
    model.undo();
    expect(names(model)).toEqual(['Sheet1']);
    model.redo();
    model.redo();
    expect([names(model), model.view(id).cellAt(1, 1)]).toEqual([['Sheet1', 'Plan'], 'x']);
  });
});

describe('duplicating a sheet', () => {
  function source() {
    const { doc, model } = open({}, seededDoc());
    const other = added(model.actions.addSheet('Other'));
    const otherView = model.view(other);
    model.actions.setCells('s1', [
      [1, 1, 'label'],
      [2, 1, 5],
      [3, 1, formula('={r2,c1}+{s1!$r2,$c1}+{r1,c1:r3,c2}+{,c1:,c2}+{r2,:r3,}+{#1005,c1}')],
      [4, 1, formula(`={${other}!${otherView.rowAt(1)},${otherView.colAt(1)}}`)],
      [5, 1, { f: formula('={r2,c1}'), to: 'r6:c1' }],
      [7, 1, formula('={r9,c1}')],
    ]);
    model.actions.setStyle('s1', { top: 2, left: 1, bottom: 2, right: 2 }, { bold: true });
    model.actions.resizeRows('s1', 2, 2, 40);
    model.actions.hideCols('s1', 3, 3);
    model.actions.colorSheet('s1', '#123456');
    model.actions.freeze('s1', 1, 2);
    model.actions.merge('s1', { top: 8, left: 1, bottom: 9, right: 2 });
    model.actions.deleteRows('s1', 9, 9);
    return { doc, model, other };
  }

  test('copies what it holds, with new ids, behind the source', () => {
    const { model } = source();
    const id = added(model.actions.duplicateSheet('s1', 'Copy'));
    expect(names(model)).toEqual(['Sheet1', 'Copy', 'Other']);
    const from = model.view('s1');
    const copy = model.view(id);
    expect([copy.rowCount, copy.colCount]).toEqual([from.rowCount, from.colCount]);
    expect(copy.rowAt(1)).not.toBe(from.rowAt(1));
    expect([copy.cellAt(1, 1), copy.cellAt(2, 1)]).toEqual(['label', 5]);
    expect([copy.styleAt(2, 2), copy.rowSize(2), copy.colHidden(3)]).toEqual([{ bold: true }, 40, true]);
    expect(copy.merges).toEqual(from.merges);
    const sheet = model.raw.sheets.get(id);
    expect([sheet?.color, sheet?.frozenRows, sheet?.frozenCols]).toEqual(['#123456', 1, 2]);
  });

  test('keeps the formulas of the sheet pointing inside the copy', () => {
    const { model } = source();
    const id = added(model.actions.duplicateSheet('s1', 'Copy'));
    const copy = model.view(id);
    const [r1, r2, r3, r6] = [1, 2, 3, 6].map((row) => copy.rowAt(row));
    const [c1, c2] = [1, 2].map((col) => copy.colAt(col));
    expect(copy.cellAt(3, 1)).toBe(
      formula(`={${r2},${c1}}+{${id}!$${r2},$${c1}}+{${r1},${c1}:${r3},${c2}}+{,${c1}:,${c2}}+{${r2},:${r3},}+{#1005,${c1}}`),
    );
    // A reference into another sheet stays.
    expect(copy.cellAt(4, 1)).toBe(model.view('s1').cellAt(4, 1) as string);
    expect(copy.cellAt(5, 1)).toEqual({ f: formula(`={${r2},${c1}}`), to: `${r6}:${c1}` });
    // A reference to a deleted cell is #REF!.
    expect(copy.cellAt(7, 1)).toBe('=#REF!');
  });

  test('copies the names of the sheet', () => {
    const { doc, model } = open({}, seededDoc());
    doc.getMap('names').set('s1/total', formula('={r1,c1}'));
    const id = added(model.actions.duplicateSheet('s1', 'Copy'));
    const view = model.view(id);
    expect(model.raw.names.get(`${id}/total`)).toBe(formula(`={${view.rowAt(1)},${view.colAt(1)}}`));
  });

  test('is one step to undo, and leaves no entries behind', () => {
    const { model } = source();
    const before = workbookOf(model);
    const id = added(model.actions.duplicateSheet('s1', 'Copy'));
    model.undo();
    expect(workbookOf(model).sheets).toEqual(before.sheets as never);
    model.redo();
    expect(model.view(id).cellAt(1, 1)).toBe('label');
  });
});

describe('deleting a sheet', () => {
  test('takes it out of the tabs and deletes its entries and ids, and undo restores them', () => {
    const { doc, model } = open({}, seededDoc());
    const id = added(model.actions.addSheet('Plan'));
    model.actions.setCells(id, [[1, 1, 'x']]);
    model.actions.merge(id, { top: 2, left: 1, bottom: 2, right: 2 });
    model.actions.deleteRows(id, 5, 5);
    const before = workbookOf(model);
    model.actions.deleteSheet(id);
    expect(names(model)).toEqual(['Sheet1']);
    const map = doc.getMap<Y.Map<unknown>>('sheets').get(id) as Y.Map<unknown>;
    for (const key of ['rows', 'cols', 'deletedRows', 'cells']) {
      expect((map.get(key) as Y.Array<Y.Array<unknown>>).toArray().reduce((sum, batch) => sum + batch.length, 0)).toBe(0);
    }
    expect((map.get('merges') as Y.Map<string>).size).toBe(0);
    model.undo();
    expect(workbookOf(model)).toEqual(before);
  });

  test('refuses the last visible sheet, and hiding it', () => {
    const { model } = open({}, seededDoc());
    expect(model.actions.deleteSheet('s1')).toEqual({ refused: 'lastVisibleSheet' });
    expect(model.actions.setSheetState('s1', 'hidden')).toEqual({ refused: 'lastVisibleSheet' });
    const id = added(model.actions.addSheet('Plan'));
    model.actions.setSheetState(id, 'hidden');
    expect(model.actions.deleteSheet('s1')).toEqual({ refused: 'lastVisibleSheet' });
    expect(model.actions.deleteSheet(id)).toEqual({ done: true });
  });
});

describe('an id that stands many times in the tabs', () => {
  test('counts every place among the deletes of one update', async () => {
    const { doc, model } = open({}, seededDoc());
    const id = added(model.actions.addSheet('Plan'));
    await done(model.actions.setCells(id, fill(195)));
    doc.transact(() => doc.getArray('order').push(Array.from({ length: 150 }, () => id)), 'remote');
    const found = measure(doc);
    await done(model.actions.deleteSheet(id));
    expect([names(model), doc.getArray('order').toArray()]).toEqual([['Sheet1'], ['s1']]);
    expect(found.items).toBeLessThanOrEqual(500);
  });
});

describe('a copy whose names outgrow a limit', () => {
  test('is refused for a formula that the longer ids make too long', () => {
    const { doc, model } = open({}, seededDoc());
    doc.transact(() => doc.getMap('names').set('s1/total', formula(`=${Array.from({ length: 1_000 }, () => '{r1,c1}').join('+')}`)));
    const found = measure(doc);
    expect(model.actions.duplicateSheet('s1', 'Copy')).toEqual({ refused: 'formulaLength' });
    expect(found.updates).toBe(0);
  });

  test('is refused for a key that the longer sheet id makes too long', () => {
    const { doc, model } = open({}, seededDoc());
    // 1,019 bytes with the id of the source.
    doc.transact(() => doc.getMap('names').set(`s1/${'\u{20000}'.repeat(254)}`, '=1'));
    const found = measure(doc);
    expect(model.actions.duplicateSheet('s1', 'Copy')).toEqual({ refused: 'names' });
    expect(found.updates).toBe(0);
  });
});

describe('the other actions on tabs', () => {
  test('rename, move, colour and hide', () => {
    const { model } = open();
    const id = added(model.actions.addSheet('Plan'));
    model.actions.renameSheet(id, 'Budget');
    model.actions.moveSheet(id, 0);
    model.actions.colorSheet(id, '#AABBCC');
    expect(model.sheets()).toEqual([
      { id, name: 'Budget', color: '#AABBCC', state: 'visible' },
      { id: 's1', name: 'Sheet1', state: 'visible' },
    ]);
    model.actions.colorSheet(id, null);
    model.actions.setSheetState(id, 'hidden');
    expect(model.sheets().map((tab) => tab.id)).toEqual(['s1']);
    expect(model.raw.order).toEqual([id, 's1']);
    for (let i = 0; i < 4; i += 1) model.undo();
    expect(model.raw.order).toEqual(['s1', id]);
  });

  test('refuse what the server would refuse', () => {
    const { model } = open();
    for (const name of ['', 'x'.repeat(32), 'a[1]', 'a:b', 'a*', 'a?', 'a/b', 'a\\b', 'a`b', "'a", "a'", 'a\nb']) {
      expect(model.actions.renameSheet('s1', name)).toEqual({ refused: 'sheetName' });
      expect(model.actions.addSheet(name)).toEqual({ refused: 'sheetName' });
      expect(model.actions.duplicateSheet('s1', name)).toEqual({ refused: 'sheetName' });
    }
    expect(model.actions.renameSheet('s1', `It's ${'x'.repeat(26)}`)).toEqual({ done: true });
    expect(model.actions.colorSheet('s1', 'blue')).toEqual({ refused: 'value' });
    expect(model.actions.moveSheet('s1', 1)).toEqual({ refused: 'area' });
    expect(model.actions.renameSheet('gone', 'x')).toEqual({ refused: 'sheet' });
  });

  test('refuse a copy past the 2,000 defined names, those of sheets that are gone included', () => {
    const { doc, model } = open({}, seededDoc());
    doc.transact(() => {
      doc.getMap('names').set('s1/own', '=1');
      for (let i = 0; i < 1_999; i += 1) doc.getMap('names').set(`gone/n${i}`, '=1');
    });
    expect(model.actions.duplicateSheet('s1', 'Copy')).toEqual({ refused: 'names' });
  });

  test('refuse a sheet past the 200 tabs', () => {
    const { doc, model } = open({}, seededDoc());
    doc.getArray('order').push(Array.from({ length: 199 }, (_, i) => `ghost${i}`));
    expect(model.actions.addSheet('x')).toEqual({ refused: 'sheets' });
    expect(model.actions.duplicateSheet('s1', 'x')).toEqual({ refused: 'sheets' });
  });
});

describe('a large sheet', () => {
  test('writes the ids of a copy in updates within the byte limit', async () => {
    const doc = importedDoc(40_000);
    const { model } = open({}, doc);
    const found = measure(doc);
    const id = added(await done(model.actions.duplicateSheet('big', 'Copy')));
    expect(model.view(id).rowCount).toBe(40_000);
    expect(found.bytes).toBeLessThanOrEqual(256 * 1024);
    expect(found.items).toBeLessThanOrEqual(500);
  }, 60_000);

  test('is duplicated and deleted in parts, each within rule W4, and undone', async () => {
    const doc = importedDoc(8_192);
    const { model } = open({}, doc);
    await done(model.actions.setCells('big', fill(5_000)));
    const found = measure(doc);
    const duplicated = model.actions.duplicateSheet('big', 'Copy');
    expect(duplicated).toBeInstanceOf(Promise);
    const id = added(await done(duplicated));
    expect(model.view(id).cellAt(5_000, 2)).toBe(9_999);
    const before = workbookOf(model);
    const deleted = model.actions.deleteSheet('big');
    expect(deleted).toBeInstanceOf(Promise);
    await done(deleted);
    expect(model.raw.order).toEqual(['s1', id]);
    await done(model.undo());
    expect(workbookOf(model)).toEqual(before);
    await done(model.undo());
    expect(model.raw.order).toEqual(['s1', 'big']);
    expect(found.items).toBeLessThanOrEqual(500);
    expect(found.bytes).toBeLessThanOrEqual(256 * 1024);
  }, 60_000);
});
