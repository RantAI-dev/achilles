import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { Area, SheetModel } from '../types';
import { done, measure, open, seededDoc } from './helpers';
import { randomOf, type Random } from './randomWriter';
import { workbookOf } from './workbookOf';

const area = (top: number, left: number, bottom: number, right: number): Area => ({ top, left, bottom, right });
const cell = (model: SheetModel, row: number, col: number) => model.view('s1').cellAt(row, col);
const style = (model: SheetModel, row: number, col: number) => model.view('s1').styleAt(row, col) ?? {};
const column = (model: SheetModel, col: number, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => cell(model, from + i, col));
/** Row `i` gets what row `order[i]` had: here each row what the one below it had. */
const upByOne = (rows: number) => Array.from({ length: rows }, (_, i) => (i + 1) % rows);
const reversed = (rows: number) => Array.from({ length: rows }, (_, i) => rows - 1 - i);

/**
 * Rows 2 to 4, columns A to E: a number, its own row twice, a fixed cell, the row above, a text.
 * Outside the rows that are sorted: formulas that point into them.
 */
function formulas() {
  const { model, doc } = open({}, seededDoc());
  model.actions.setCells('s1', [
    [1, 1, 100],
    ...[2, 3, 4].flatMap((row): [number, number, string | number][] => [
      [row, 1, row * 10],
      [row, 2, `=\`r${row},c1\`*2+SUM(\`r${row},c1:r${row},c1\`)`],
      [row, 3, '=`$r1,$c1`+`$r3,c1`'],
      [row, 4, `=\`r${row - 1},c1\``],
      [row, 5, `row ${row}`],
    ]),
    [6, 1, '=`r2,c1`+SUM(`r2,c1:r4,c1`)'],
    [2, 7, '=`r2,c1`'],
  ]);
  return { model, doc };
}

describe('the model sorts the rows of an area', () => {
  test('a moved formula goes on pointing at its own row, and others shift as a copy would', async () => {
    const { model } = formulas();
    await done(model.actions.sortRows('s1', area(2, 1, 4, 5), upByOne(3)));
    expect(column(model, 1, 2, 4)).toEqual([30, 40, 20]);
    expect(column(model, 5, 2, 4)).toEqual(['row 3', 'row 4', 'row 2']);
    expect(column(model, 2, 2, 4)).toEqual([
      '=`r2,c1`*2+SUM(`r2,c1:r2,c1`)',
      '=`r3,c1`*2+SUM(`r3,c1:r3,c1`)',
      '=`r4,c1`*2+SUM(`r4,c1:r4,c1`)',
    ]);
    // A reference with `$` on the row stays; the row without one moves with the formula.
    expect(column(model, 3, 2, 4)).toEqual(['=`$r1,$c1`+`$r3,c1`', '=`$r1,$c1`+`$r3,c1`', '=`$r1,$c1`+`$r3,c1`']);
    expect(column(model, 4, 2, 4)).toEqual(['=`r1,c1`', '=`r2,c1`', '=`r3,c1`']);
    // From elsewhere, also from a cell beside the area, the references stay where they were.
    expect([cell(model, 6, 1), cell(model, 2, 7)]).toEqual(['=`r2,c1`+SUM(`r2,c1:r4,c1`)', '=`r2,c1`']);
  });

  test('cells outside the columns of the area stay', async () => {
    const { model } = open({}, seededDoc());
    model.actions.setCells('s1', [[1, 1, 'a'], [2, 1, 'b'], [1, 2, 'left'], [2, 2, 'right']]);
    await done(model.actions.sortRows('s1', area(1, 1, 2, 1), [1, 0]));
    expect([column(model, 1, 1, 2), column(model, 2, 1, 2)]).toEqual([['b', 'a'], ['left', 'right']]);
  });

  test('a row without a style that passes a styled row takes nothing of it along', async () => {
    const { model } = open({}, seededDoc());
    model.actions.setCells('s1', [[1, 1, 'A'], [2, 1, 'B'], [3, 1, 'C']]);
    model.actions.setStyle('s1', area(2, 1, 2, 26), { bold: true });
    await done(model.actions.sortRows('s1', area(1, 1, 3, 1), [1, 2, 0]));
    expect(column(model, 1, 1, 3)).toEqual(['B', 'C', 'A']);
    expect([1, 2, 3].map((row) => style(model, row, 1))).toEqual([{ bold: true }, {}, {}]);
  });

  test('styles move as they are shown; row heights and hidden rows stay', async () => {
    const { model } = open({}, seededDoc());
    model.actions.setCells('s1', [[2, 1, 'two'], [3, 1, 'three'], [4, 1, 'four']]);
    model.actions.setStyle('s1', area(2, 1, 2, 1), { bold: true });
    // A whole row and a whole column, which the lines hold and not the cells.
    model.actions.setStyle('s1', area(4, 1, 4, 26), { italic: true });
    model.actions.setStyle('s1', area(1, 3, 1000, 3), { align: 'center' });
    model.actions.resizeRows('s1', 2, 2, 40);
    model.actions.hideRows('s1', 3, 3);
    const view = model.view('s1');

    await done(model.actions.sortRows('s1', area(2, 1, 4, 3), upByOne(3)));
    expect(column(model, 1, 2, 4)).toEqual(['three', 'four', 'two']);
    expect([style(model, 2, 1), style(model, 3, 1), style(model, 4, 1)]).toEqual([{}, { italic: true }, { bold: true }]);
    expect([style(model, 2, 2), style(model, 3, 2), style(model, 4, 2)]).toEqual([{}, { italic: true }, {}]);
    expect([style(model, 2, 3), style(model, 3, 3), style(model, 4, 3)]).toEqual([
      { align: 'center' },
      { align: 'center', italic: true },
      { align: 'center' },
    ]);
    // The row's own style stays outside the area.
    expect(style(model, 4, 4)).toEqual({ italic: true });
    expect([view.rowSize(2), view.rowSize(4), view.rowHidden(3), view.rowHidden(2)]).toEqual([40, undefined, true, false]);
  });

  test('an array formula within one row moves with it', async () => {
    const { model } = open({}, seededDoc());
    model.actions.setCells('s1', [[1, 1, { f: '=`r1,c3`', to: 'r1:c2' }], [2, 1, 'x']]);
    await done(model.actions.sortRows('s1', area(1, 1, 2, 3), [1, 0]));
    expect([cell(model, 1, 1), cell(model, 2, 1)]).toEqual(['x', { f: '=`r2,c3`', to: 'r2:c2' }]);
  });

  test('is one step to undo and to redo', async () => {
    const { model } = formulas();
    model.actions.setStyle('s1', area(2, 1, 2, 5), { bold: true });
    const before = workbookOf(model);
    await done(model.actions.sortRows('s1', area(2, 1, 4, 5), reversed(3)));
    const after = workbookOf(model);
    await done(model.undo());
    expect({ ...workbookOf(model), styles: null }).toEqual({ ...before, styles: null });
    await done(model.redo());
    expect(workbookOf(model)).toEqual(after);
  });

  test('writes nothing when no row changes its place or what it holds', async () => {
    const { model, doc } = open({}, seededDoc());
    model.actions.setCells('s1', [[1, 1, 'same'], [2, 1, 'same']]);
    const found = measure(doc);
    expect(model.actions.sortRows('s1', area(1, 1, 2, 3), [0, 1])).toEqual({ done: true });
    expect(model.actions.sortRows('s1', area(1, 1, 2, 3), [1, 0])).toEqual({ done: true });
    expect(found.updates).toBe(0);
  });
});

describe('a sort that is refused changes nothing', () => {
  const cases: [name: string, fill: (model: SheetModel) => void, sort: (model: SheetModel) => unknown, reason: string][] = [
    ['a merged cell inside', (m) => void m.actions.merge('s1', area(2, 1, 2, 2)), (m) => m.actions.sortRows('s1', area(1, 1, 3, 3), reversed(3)), 'merged'],
    ['a merged cell that reaches in', (m) => void m.actions.merge('s1', area(3, 3, 5, 4)), (m) => m.actions.sortRows('s1', area(1, 1, 3, 3), reversed(3)), 'merged'],
    ['an array over several rows', (m) => void m.actions.setCells('s1', [[2, 2, { f: '=1', to: 'r3:c2' }]]), (m) => m.actions.sortRows('s1', area(1, 1, 3, 3), reversed(3)), 'arrayFormula'],
    ['an array that spills in', (m) => void m.actions.setCells('s1', [[2, 1, { f: '=1', to: 'r2:c3' }]]), (m) => m.actions.sortRows('s1', area(1, 2, 3, 3), reversed(3)), 'arrayFormula'],
    ['an array that leaves the columns', (m) => void m.actions.setCells('s1', [[2, 3, { f: '=1', to: 'r2:c5' }]]), (m) => m.actions.sortRows('s1', area(1, 1, 3, 3), reversed(3)), 'arrayFormula'],
    ['an order that is short', () => {}, (m) => m.actions.sortRows('s1', area(1, 1, 3, 3), [1, 0]), 'value'],
    ['an order that names a row twice', () => {}, (m) => m.actions.sortRows('s1', area(1, 1, 3, 3), [1, 1, 0]), 'value'],
    ['an order past the area', () => {}, (m) => m.actions.sortRows('s1', area(1, 1, 3, 3), [1, 2, 3]), 'value'],
    ['an area past the sheet', () => {}, (m) => m.actions.sortRows('s1', area(999, 1, 1001, 1), [2, 1, 0]), 'area'],
    ['a sheet that is not there', () => {}, (m) => m.actions.sortRows('gone', area(1, 1, 2, 2), [1, 0]), 'sheet'],
  ];

  test.each(cases)('%s', (_name, fill, sort, reason) => {
    const { model, doc } = open({}, seededDoc());
    model.actions.setCells('s1', [[1, 1, 'a'], [3, 1, 'c']]);
    fill(model);
    const found = measure(doc);
    expect(sort(model)).toEqual({ refused: reason });
    expect(found.updates).toBe(0);
  });

  test('a page that may not edit', () => {
    const { model, doc } = open({ editable: () => false }, seededDoc());
    const found = measure(doc);
    expect(model.actions.sortRows('s1', area(1, 1, 2, 1), [1, 0])).toEqual({ readOnly: true });
    expect(found.updates).toBe(0);
  });
});

/** Rows of 26 columns, numbers in the first, with a bold cell and a formula on its own row here and there. */
async function large(model: SheetModel, rows: number, text: (i: number) => string | number = (i) => i): Promise<void> {
  await done(
    model.actions.setCells(
      's1',
      Array.from({ length: rows * 26 }, (_, i): [number, number, string | number] => {
        const row = Math.floor(i / 26) + 1;
        const col = (i % 26) + 1;
        return [row, col, col === 1 ? row : col === 2 ? `=\`r${row},c1\`` : text(i)];
      }),
    ),
  );
  for (let row = 1; row <= rows; row += 7) await done(model.actions.setStyle('s1', area(row, 3, row, 3), { bold: true }));
  await done(model.actions.setStyle('s1', area(3, 1, 3, 26), { italic: true }));
}

const withinW4 = (found: ReturnType<typeof measure>) => {
  expect(found.items).toBeLessThanOrEqual(500);
  expect(found.bytes).toBeLessThanOrEqual(256 * 1024);
  expect(found.list).toBeLessThanOrEqual(2000);
};

describe('a large sort stays within rule W4', () => {
  test('sorting 26,000 cells, and undoing and redoing it', async () => {
    const { model, doc } = open({}, seededDoc());
    await large(model, 1000);
    const found = measure(doc);
    await done(model.actions.sortRows('s1', area(1, 1, 1000, 26), reversed(1000)));
    expect([cell(model, 1, 1), cell(model, 1000, 1), cell(model, 1, 2), cell(model, 998, 2)]).toEqual([1000, 1, '=`r1,c1`', '=`r998,c1`']);
    expect([style(model, 998, 1), style(model, 3, 1), style(model, 6, 3)]).toEqual([{ italic: true }, {}, { bold: true }]);
    expect(found.updates).toBeGreaterThan(100);
    await done(model.undo());
    expect([cell(model, 1, 1), cell(model, 1000, 1), style(model, 3, 1)]).toEqual([1, 1000, { italic: true }]);
    await done(model.redo());
    expect(cell(model, 1, 1)).toBe(1000);
    withinW4(found);
  }, 60_000);

  test('long texts in one row and many columns are split by their bytes', async () => {
    const { model, doc } = open({}, seededDoc());
    await done(
      model.actions.setCells(
        's1',
        Array.from({ length: 52 }, (_, i): [number, number, string] => [Math.floor(i / 26) + 1, (i % 26) + 1, `${i}${'é'.repeat(30_000)}`]),
      ),
    );
    const found = measure(doc);
    await done(model.actions.sortRows('s1', area(1, 1, 2, 26), [1, 0]));
    expect(String(cell(model, 1, 1)).startsWith('26é')).toBe(true);
    await done(model.undo());
    withinW4(found);
  }, 60_000);

  test('a sheet with many columns', async () => {
    const { model, doc } = open({}, seededDoc());
    await done(model.actions.insertCols('s1', 27, 1000));
    await done(model.actions.setStyle('s1', area(1, 1, 1, 1026), { italic: true }));
    await done(model.actions.setStyle('s1', area(2, 1, 2, 1026), { bold: true }));
    const found = measure(doc);
    await done(model.actions.sortRows('s1', area(1, 1, 2, 1026), [1, 0]));
    expect([style(model, 1, 1026), style(model, 2, 1026)]).toEqual([{ bold: true }, { italic: true }]);
    withinW4(found);
  }, 60_000);
});

/** Gives each document what the other has and it does not. */
function sync(a: Y.Doc, b: Y.Doc): void {
  const toB = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
  const toA = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
  Y.applyUpdate(b, toB, 'remote');
  Y.applyUpdate(a, toA, 'remote');
}

/** One random edit of the first rows and columns, sorts among them. */
async function edit(model: SheetModel, random: Random, name: string): Promise<void> {
  const row = () => 1 + random(12);
  const col = () => 1 + random(4);
  const span = (): [number, number] => {
    const top = 1 + random(8);
    return [top, top + 1 + random(5)];
  };
  const [top, bottom] = span();
  switch (random(9)) {
    case 0:
    case 1:
    case 2: {
      const rows = bottom - top + 1;
      const order = Array.from({ length: rows }, (_, i) => i);
      for (let i = rows - 1; i > 0; i -= 1) {
        const j = random(i + 1);
        [order[i], order[j]] = [order[j], order[i]];
      }
      await model.actions.sortRows('s1', area(top, 1, bottom, col()), order);
      return;
    }
    case 3:
      await model.actions.setCells('s1', [[row(), col(), random(3) === 0 ? null : `${name}${random(99)}`]]);
      return;
    case 4:
      await model.actions.setCells('s1', [[row(), col(), `=\`r${row()},c${col()}\``]]);
      return;
    case 5:
      await model.actions.setStyle('s1', area(top, col(), bottom, 4), { bold: random(2) === 0 ? true : null });
      return;
    case 6:
      await model.actions.insertRows('s1', row(), 1);
      return;
    case 7:
      await model.actions.deleteRows('s1', top, top);
      return;
    default:
      await model.undo();
  }
}

describe('two writers who sort', () => {
  test.each([1, 2, 3, 4, 5, 6])('end with the same sheet, round %i', async (seed) => {
    const random = randomOf(seed);
    const a = open({}, seededDoc(11));
    const b = open({}, seededDoc(12));
    await large(a.model, 2);
    sync(a.doc, b.doc);
    for (let turn = 0; turn < 40; turn += 1) {
      for (let i = random(4); i > 0; i -= 1) await edit(a.model, random, 'a');
      for (let i = random(4); i > 0; i -= 1) await edit(b.model, random, 'b');
      sync(a.doc, b.doc);
      expect(workbookOf(a.model)).toEqual(workbookOf(b.model));
    }
  }, 60_000);
});
