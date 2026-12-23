// A move never leaves a cell in neither place, and never passes a limit on its way.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { SheetModel, StoredCell } from '../types';
import { done, measure, open, seededDoc } from './helpers';

const many = <T>(count: number, make: (i: number) => T): T[] => Array.from({ length: count }, (_, i) => make(i));
const ROWS = 200;
const COLS = 25;
const block = (top: number) => many(ROWS * COLS, (i) => [top + Math.floor(i / COLS), (i % COLS) + 1, i] as [number, number, number]);
const source = { top: 1, left: 1, bottom: ROWS, right: COLS };

/** What another person does, in their own page. */
async function other(doc: Y.Doc, act: (model: SheetModel) => unknown): Promise<void> {
  const replica = new Y.Doc();
  Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc));
  const { model } = open({}, replica);
  await act(model);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(replica, Y.encodeStateVector(doc)), 'remote');
}

/** A model whose first pause after `arm` lets another person act. */
function interrupted(act: (model: SheetModel) => unknown) {
  const doc = seededDoc();
  let armed = false;
  const opened = open(
    {
      pause: async () => {
        if (!armed) return;
        armed = false;
        await other(doc, act);
      },
    },
    doc,
  );
  return { ...opened, arm: () => void (armed = true), fired: () => !armed };
}

const values = (model: SheetModel, sheet: string): StoredCell[] => [...(model.raw.sheets.get(sheet)?.cells.values() ?? [])];

describe('a move whose target goes during a pause', () => {
  async function prepared(act: (model: SheetModel, sheet: string) => unknown) {
    let target = '';
    const run = interrupted((theirs) => act(theirs, target));
    const { model } = run;
    const added = await done(model.actions.addSheet('Other'));
    target = 'sheet' in added ? (added.sheet as string) : '';
    await done(model.actions.setCells('s1', block(1)));
    await done(model.actions.setStyle('s1', { top: 2, left: 1, bottom: 2, right: 1 }, { bold: true }));
    // Formulas that stay, in the column beside the moved ones.
    await done(model.actions.setCells('s1', [[1, 26, '=`r2,c1`'], [2, 26, '=`r3,c1`']]));
    return { ...run, target };
  }
  const before = () => block(1).map(([, , value]) => value);

  test('keeps every cell when the sheet is deleted', async () => {
    const { model, arm, fired, target } = await prepared((theirs, sheet) => theirs.actions.deleteSheet(sheet));
    const view = model.view('s1');
    arm();
    expect(await model.actions.moveCells('s1', source, target, 1, 1)).toEqual({ dropped: true, reason: 'sheet' });
    expect(fired()).toBe(true);
    const kept = () => block(1).every(([row, col, value]) => view.cellAt(row, col) === value);
    expect(kept()).toBe(true);
    expect([view.cellAt(1, 26), view.cellAt(2, 26), view.styleAt(2, 1)]).toEqual(['=`r2,c1`', '=`r3,c1`', { bold: true }]);
    await done(model.undo());
    expect(kept()).toBe(true);
  });

  for (const [name, remove, stays] of [
    ['a row', (theirs: SheetModel, sheet: string) => theirs.actions.deleteRows(sheet, 2, 2), (row: number) => row === 2],
    ['a column', (theirs: SheetModel, sheet: string) => theirs.actions.deleteCols(sheet, 1, 1), (_: number, col: number) => col === 1],
  ] as const) {
    test(`keeps the cells whose target went with ${name}`, async () => {
      const { model, arm, fired, target } = await prepared(remove);
      const view = model.view('s1');
      arm();
      await done(model.actions.moveCells('s1', source, target, 1, 1));
      expect(fired()).toBe(true);
      const wrong = block(1).filter(([row, col, value]) => view.cellAt(row, col) !== (stays(row, col) ? value : undefined));
      expect(wrong).toEqual([]);
      expect(values(model, target).length).toBe(before().filter((_, i) => !stays(Math.floor(i / COLS) + 1, (i % COLS) + 1)).length);
      expect(view.styleAt(2, 1)).toEqual({ bold: true });
      // A formula follows the cell it refers to, and only when that one moved.
      expect(view.cellAt(1, 26)).toBe('=`r2,c1`');
      expect(view.cellAt(2, 26) === '=`r3,c1`').toBe(stays(3, 1));
      await done(model.undo());
      expect(block(1).every(([row, col, value]) => view.cellAt(row, col) === value)).toBe(true);
      expect(values(model, target)).toEqual([]);
    });
  }

  for (const [name, from, to] of [
    ['downwards', 1, 3],
    ['upwards', 3, 1],
  ] as const) {
    test(`ends an overlapping move ${name} without losing a cell`, async () => {
      const { model, arm, fired } = interrupted((theirs) => theirs.actions.deleteRows('s1', 100, 100));
      await done(model.actions.setCells('s1', block(from)));
      arm();
      const result = await model.actions.moveCells('s1', { ...source, top: from, bottom: from + ROWS - 1 }, 's1', to, 1);
      expect([result, fired()]).toEqual([{ dropped: true, reason: 'area' }, true]);
      const present = new Set(values(model, 's1'));
      // All but what the other person deleted themselves.
      const lost = block(from).filter(([row, , value]) => row !== 100 && !present.has(value));
      expect(lost).toEqual([]);
    });
  }
});

/** Entries of a sheet that is not in the workbook, so that the workbook holds `held`. */
function fill(doc: Y.Doc, list: 'cells' | 'cellStyles', held: number): void {
  const total = () =>
    [...doc.getMap<Y.Map<unknown>>('sheets').values()]
      .flatMap((sheet) => (sheet.get(list) as Y.Array<Y.Array<unknown>>).toArray())
      .reduce((sum, batch) => sum + batch.length, 0);
  const count = held - total();
  const map = new Y.Map<unknown>();
  const batch = new Y.Array<unknown>();
  doc.transact(() => {
    doc.getMap('sheets').set('aside', map);
    for (const key of ['rows', 'cols', 'deletedRows', 'deletedCols', 'rowProps', 'colProps', 'cells', 'cellStyles']) {
      map.set(key, new Y.Array());
    }
    map.set('merges', new Y.Map());
    (map.get(list) as Y.Array<unknown>).push([batch]);
    batch.push(many(count, (i) => [`x${i}:c1`, list === 'cells' ? 1 : 'no']));
  }, 'remote');
}

describe('a move with no room for both places at once', () => {
  test('is refused before anything is written', async () => {
    for (const list of ['cells', 'cellStyles'] as const) {
      const { doc, model } = open({}, seededDoc());
      await done(model.actions.setCells('s1', [[1, 1, 'a'], [2, 1, 'b'], [3, 1, 'c']]));
      await done(model.actions.setStyle('s1', { top: 1, left: 1, bottom: 3, right: 1 }, { bold: true }));
      fill(doc, list, 249_998);
      const found = measure(doc);
      const area = { top: 1, left: 1, bottom: 3, right: 1 };
      expect(model.actions.moveCells('s1', area, 's1', 1, 2)).toEqual({ refused: list });
      expect(found.updates).toBe(0);
      expect(model.view('s1').cellAt(1, 1)).toBe('a');
    }
  }, 60_000);

  test('takes what just fits', async () => {
    const { doc, model } = open({}, seededDoc());
    await done(model.actions.setCells('s1', [[1, 1, 'a'], [2, 1, 'b'], [3, 1, 'c']]));
    fill(doc, 'cells', 249_997);
    expect(model.actions.moveCells('s1', { top: 1, left: 1, bottom: 3, right: 1 }, 's1', 1, 2)).toEqual({ done: true });
  }, 60_000);

  test('counts every entry of a target key it writes over', async () => {
    const { doc, model } = open({}, seededDoc());
    await done(model.actions.setCells('s1', [[1, 1, 'a'], [1, 2, 'b']]));
    const batch = new Y.Array<[string, string]>();
    (doc.getMap<Y.Map<unknown>>('sheets').get('s1')?.get('cells') as Y.Array<unknown>).push([batch]);
    batch.push(many(3, () => ['r1:c3', 'old']));
    fill(doc, 'cells', 250_000);
    // Two entries fewer for C1, one more for D1.
    expect(model.actions.moveCells('s1', { top: 1, left: 1, bottom: 1, right: 2 }, 's1', 1, 3)).toEqual({ done: true });
  }, 60_000);
});

test('a style change that adds and removes own styles removes first', async () => {
  const { doc, model } = open({}, seededDoc());
  const lower = (col: number) => ({ top: 500, left: col, bottom: 999, right: col });
  await done(model.actions.setStyle('s1', { top: 1, left: 1, bottom: 1000, right: 1 }, { italic: true, bold: true }));
  await done(model.actions.setStyle('s1', lower(2), { bold: true }));
  await done(model.actions.setStyle('s1', lower(1), { underline: true }));
  fill(doc, 'cellStyles', 250_000);
  const cells = () => model.raw.sheets.get('s1')?.cellStyles.size ?? 0;
  const at = cells();
  let most = 0;
  doc.on('update', () => (most = Math.max(most, cells())));
  // A1 to A499 need a style of their own, B500 to B999 lose theirs.
  expect(await model.actions.setStyle('s1', { top: 1, left: 1, bottom: 999, right: 2 }, { bold: false })).toEqual({ done: true });
  expect([cells(), most <= at]).toEqual([at - 1, true]);
}, 60_000);

test('a move onto a column style needs room in the style table', async () => {
  for (const [held, expected] of [
    [4_000, { refused: 'styles' }],
    [3_999, { done: true }],
  ] as const) {
    const { doc, model } = open({}, seededDoc());
    await done(model.actions.setCells('s1', [[1, 1, 'a']]));
    await done(model.actions.setStyle('s1', { top: 1, left: 2, bottom: 1000, right: 2 }, { bold: true }));
    const styles = doc.getMap('styles');
    doc.transact(() => {
      for (let i = styles.size; i < held; i += 1) styles.set(`other${i}`, { italic: true });
    }, 'remote');
    const found = measure(doc);
    // A1 shows no style, and column B gives one: the moved cell needs the plain style.
    expect(model.actions.moveCells('s1', { top: 1, left: 1, bottom: 1, right: 1 }, 's1', 1, 2)).toEqual(expected);
    expect(found.updates === 0).toBe('refused' in expected);
    expect(styles.size).toBe(4_000);
  }
});

describe('merges under a move', () => {
  const stored = (doc: Y.Doc) => doc.getMap<Y.Map<unknown>>('sheets').get('s1')?.get('merges') as Y.Map<string>;

  test('every stored merge in the target goes, also one that does not stand', async () => {
    const { doc, model } = open({}, seededDoc());
    await done(model.actions.setCells('s1', [[1, 1, 'a']]));
    // Two writers merged overlapping areas; rule R6 keeps one of them.
    doc.transact(() => {
      stored(doc).set('r5:c5', 'r6:c6');
      stored(doc).set('r6:c6', 'r7:c7');
    }, 'remote');
    await done(model.actions.moveCells('s1', { top: 1, left: 1, bottom: 3, right: 3 }, 's1', 5, 5));
    expect([...stored(doc).keys()]).toEqual([]);
  });

  test('are not moved onto a sheet that would hold too many merged cells', async () => {
    const { doc, model } = open({}, seededDoc());
    await done(model.actions.insertCols('s1', 27, 975));
    await done(model.actions.merge('s1', { top: 1, left: 1, bottom: 999, right: 1001 }));
    const added = await done(model.actions.addSheet('Other'));
    const sheet = 'sheet' in added ? (added.sheet as string) : '';
    await done(model.actions.merge(sheet, { top: 1, left: 1, bottom: 1, right: 26 }));
    const found = measure(doc);
    expect(model.actions.moveCells(sheet, { top: 1, left: 1, bottom: 1, right: 26 }, 's1', 1000, 1)).toEqual({ refused: 'merges' });
    expect(found.updates).toBe(0);
  });
});
