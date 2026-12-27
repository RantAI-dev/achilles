// What a fill writes: formulas, styles, merges, undo, and others working on the sheet meanwhile.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act } from '@testing-library/react';
import * as Y from 'yjs';
import { MAX_CELLS } from '../../model/limits';
import type { SheetModel } from '../../model/types';
import { Controller } from '../../screen/controller';
import { REFUSAL_TEXT } from '../../screen/refusalText';
import { Workbook } from '../../screen/workbook';
import { FakeCalc } from '../../screen/__tests__/support/fakeCalc';
import { at, person, room, useGridSize, type Mounted } from '../../screen/__tests__/support/mount';
import { other } from '../../screen/__tests__/support/others';
import { StandInText } from '../../screen/__tests__/support/standInText';
import { fillDragged, fillKeyed, holdSource } from '../fillSheet';
import { column, columnOf, drag, move, open, press, release, rowOf, select, selected, type Fill } from './support';

useGridSize(beforeAll, afterAll);

const first = <T,>(view: Mounted, read: (model: SheetModel, sheet: string) => T): T =>
  view.serverModel((model) => read(model, model.raw.order[0]));

const styles = (view: Mounted, col: number, from: number, to: number) =>
  first(view, (model, sheet) => Array.from({ length: to - from + 1 }, (_, i) => model.view(sheet).styleAt(from + i, col) ?? {}));

const key = (model: SheetModel, sheet: string, row: number, col: number) =>
  `${model.view(sheet).rowAt(row)}:${model.view(sheet).colAt(col)}`;

/** `=` a reference to the cell, as stored; `$` holds the row. */
const reference = (model: SheetModel, sheet: string, row: number, col: number, held = '') =>
  `=\`${held}${model.view(sheet).rowAt(row)},${model.view(sheet).colAt(col)}\`*2`;

describe('formulas', () => {
  test('are written as a copy to that place would be', async () => {
    const view = await open((model, sheet) =>
      void model.actions.setCells(sheet, [[1, 2, reference(model, sheet, 1, 1)], [1, 3, reference(model, sheet, 1, 1, '$')]]),
    );
    select(view, 1, 2, 1, 3);
    await drag(view, [1, 3], [3, 3]);
    first(view, (model, sheet) => {
      const grid = model.view(sheet);
      expect([grid.cellAt(2, 2), grid.cellAt(3, 2)]).toEqual([reference(model, sheet, 2, 1), reference(model, sheet, 3, 1)]);
      expect([grid.cellAt(2, 3), grid.cellAt(3, 3)]).toEqual([reference(model, sheet, 1, 1, '$'), reference(model, sheet, 1, 1, '$')]);
    });
  });

  test('an array formula of one cell keeps to its new cell', async () => {
    const view = await open((model, sheet) => void model.actions.setCells(sheet, [[1, 1, { f: '=1', to: key(model, sheet, 1, 1) }]]));
    view.click(1, 1);
    await drag(view, [1, 1], [2, 1]);
    first(view, (model, sheet) => expect(model.view(sheet).cellAt(2, 1)).toEqual({ f: '=1', to: key(model, sheet, 2, 1) }));
  });

  const array: Fill = (model, sheet) =>
    void model.actions.setCells(sheet, [[3, 1, { f: '=1', to: key(model, sheet, 4, 1) }], [1, 1, 5]]);

  test.each([
    ['in the source', 3, 5],
    ['that the fill would cut', 1, 3],
  ] as const)('an array formula %s refuses the fill', async (_what, row, end) => {
    const view = await open(array);
    view.click(row, 1);
    await drag(view, [row, 1], [end, 1]);
    expect(view.getByRole('alert').textContent).toBe(REFUSAL_TEXT.arrayFormula);
    expect(columnOf(view, 1, 2, 5)).toEqual([null, expect.anything(), null, null]);
  });

  test('an array formula wholly inside the filled area is written over', async () => {
    const view = await open(array);
    view.click(1, 1);
    await drag(view, [1, 1], [5, 1]);
    expect(columnOf(view, 1, 1, 5)).toEqual([5, 5, 5, 5, 5]);
  });
});

describe('styles', () => {
  const styled: Fill = (model, sheet) => {
    model.actions.setCells(sheet, [[1, 1, 0.1], [2, 1, 0.2], [4, 1, 'old']]);
    model.actions.setStyle(sheet, { top: 1, bottom: 1, left: 1, right: 1 }, { bold: true, numFmt: '0%' });
    model.actions.setStyle(sheet, { top: 2, bottom: 2, left: 1, right: 1 }, { fill: '#FF0000', numFmt: '0%' });
    model.actions.setStyle(sheet, { top: 5, bottom: 5, left: 1, right: 1 }, { italic: true });
  };

  test('go along with the cell each place takes after', async () => {
    const view = await open(styled);
    select(view, 1, 1, 2, 1);
    await drag(view, [2, 1], [5, 1]);
    expect(columnOf(view, 1, 3, 5)).toEqual([0.3, 0.4, 0.5]);
    const bold = { bold: true, numFmt: '0%' };
    const red = { fill: '#FF0000', numFmt: '0%' };
    expect(styles(view, 1, 3, 5)).toEqual([bold, red, bold]);
  });

  test('a plain source leaves plain cells', async () => {
    const view = await open(styled);
    view.click(3, 1);
    await drag(view, [3, 1], [5, 1]);
    expect(columnOf(view, 1, 4, 5)).toEqual([null, null]);
    expect(styles(view, 1, 4, 5)).toEqual([{}, {}]);
  });
});

describe('merges', () => {
  const merged =
    (row: number): Fill =>
    (model, sheet) => {
      model.actions.setCells(sheet, [[1, 1, 1], [2, 1, 2]]);
      model.actions.merge(sheet, { top: row, bottom: row, left: 1, right: 2 });
    };

  test.each([
    ['in the target', 4, 2],
    ['in the source', 2, 2],
  ] as const)('%s refuse the fill at the cell', async (_what, row, bottom) => {
    const view = await open(merged(row));
    select(view, 1, 1, bottom, 1);
    const right = row === 2 ? 2 : 1;
    await drag(view, [bottom, right], [5, right]);
    expect(view.getByRole('alert').textContent).toBe('Unmerge the cells first.');
    expect(columnOf(view, 1, 1, 5)).toEqual([1, 2, null, null, null]);
    expect(first(view, (model, sheet) => model.view(sheet).merges.length)).toBe(1);
  });

  test('refuse Ctrl+D as well', async () => {
    const view = await open(merged(3));
    select(view, 1, 1, 4, 1);
    view.key('d', { ctrlKey: true });
    await view.settle();
    expect(view.getByRole('alert').textContent).toBe('Unmerge the cells first.');
    expect(columnOf(view, 1, 2, 2)).toEqual([2]);
  });
});

describe('one step to undo', () => {
  test('takes back values and styles together, and redo writes them again', async () => {
    const view = await open((model, sheet) => {
      model.actions.setCells(sheet, [[1, 1, 1], [2, 1, 2], [3, 1, 'old']]);
      model.actions.setStyle(sheet, { top: 1, bottom: 2, left: 1, right: 1 }, { bold: true });
    });
    select(view, 1, 1, 2, 1);
    await drag(view, [2, 1], [4, 1]);
    expect(columnOf(view, 1, 3, 4)).toEqual([3, 4]);
    view.key('z', { ctrlKey: true });
    await view.settle(180);
    expect([columnOf(view, 1, 3, 4), styles(view, 1, 3, 4)]).toEqual([['old', null], [{}, {}]]);
    view.key('y', { ctrlKey: true });
    await view.settle(180);
    expect([columnOf(view, 1, 3, 4), styles(view, 1, 3, 4)]).toEqual([[3, 4], [{ bold: true }, { bold: true }]]);
  });
});

describe('another person during the drag', () => {
  const numbers: Fill = (model, sheet) => void model.actions.setCells(sheet, [[1, 1, 'head'], [2, 1, 1], [3, 1, 2]]);

  async function meanwhile(write: (model: SheetModel, sheet: string) => void, to = 5): Promise<Mounted> {
    const view = await open(numbers);
    const grace = await other(view);
    select(view, 2, 1, 3, 1);
    press(view, 3, 1);
    move(view, at(5, 1));
    await grace((model) => write(model, model.raw.order[0]));
    move(view, at(to, 1));
    release(view, at(to, 1));
    await view.settle(180);
    return view;
  }

  test('inserts a row above: the same cells are the source', async () => {
    const view = await meanwhile((model, sheet) => void model.actions.insertRows(sheet, 1, 1), 7);
    expect(columnOf(view, 1, 1, 8)).toEqual([null, 'head', 1, 2, 3, 4, 5, null]);
    expect(selected(view)).toBe('A3:A7');
  });

  test('changes a source cell: it is read at the release', async () => {
    const view = await meanwhile((model, sheet) => void model.actions.setCells(sheet, [[3, 1, 11]]));
    expect(columnOf(view, 1, 4, 5)).toEqual([21, 31]);
  });

  test('deletes the source: nothing is written', async () => {
    const view = await meanwhile((model, sheet) => void model.actions.deleteRows(sheet, 2, 3));
    expect(columnOf(view, 1, 1, 5)).toEqual(['head', null, null, null, null]);
    expect(view.queryByRole('alert') === null).toBe(true);
  });
});

/** A controller over a model that pauses until it is let go on. */
async function editor() {
  const { h } = room();
  const me = await person(h, 'ada');
  const doc = me.session.getSnapshot().doc as Y.Doc;
  const controller = new Controller(me.session, new StandInText(), () => ({ year: 2026, month: 12, day: 23 }));
  const waiting: (() => void)[] = [];
  const workbook = new Workbook(doc, new FakeCalc(), {
    editable: () => controller.mayWrite(doc),
    pause: () => new Promise<void>((resolve) => waiting.push(resolve)),
  });
  controller.attach(workbook);
  const sheet = controller.sheetId;
  const view = () => workbook.model.view(sheet);
  const select = (top: number, left: number, bottom = top, right = left) => {
    const active = { row: top, col: left };
    controller.select({ active, anchor: active, area: { top, left, bottom, right }, whole: null });
  };
  const release = () =>
    act(async () => {
      for (let quiet = 0; quiet < 20; quiet += 1) {
        for (let next = waiting.shift(); next; next = waiting.shift()) {
          next();
          quiet = 0;
          await Promise.resolve();
        }
        await Promise.resolve();
      }
    });
  return { h, controller, workbook, sheet, view, select, release, waits: () => waiting.length > 0 };
}

const said: string[] = [];
const say = (result: { text: string }) => void said.push(result.text);

describe('a large fill', () => {
  const WIDE = 20;
  const LAST = 400;
  const source = Array.from({ length: WIDE }, (_, i) => [1, i + 1, i] as const);

  test('is written in parts, goes by ids while others insert, and is one step', async () => {
    const { h, controller, workbook, sheet, view, select, release, waits } = await editor();
    const grace = await person(h, 'grace');
    await act(async () => void workbook.model.actions.setCells(sheet, source));
    await act(async () => void workbook.model.actions.setStyle(sheet, { top: 1, bottom: 1, left: 1, right: WIDE }, { bold: true }));
    await release();
    await act(() => h.settle());
    select(1, 1, 1, WIDE);
    said.length = 0;
    await act(async () => fillDragged(controller, holdSource(controller), { direction: 'down', to: LAST }, false, say));
    expect(waits()).toBe(true);
    expect(controller.progress === null).toBe(false);
    expect(said).toEqual([]);
    await act(() => h.settle());
    await act(async () => void grace.model().actions.insertRows(sheet, 1, 2));
    await act(() => h.settle());
    await release();

    const rows = (col: number) => [3, 4, 201, LAST + 2, LAST + 3].map((row) => view().cellAt(row, col));
    expect(rows(1)).toEqual([0, 0, 0, 0, undefined]);
    expect(rows(WIDE)).toEqual([WIDE - 1, WIDE - 1, WIDE - 1, WIDE - 1, undefined]);
    expect([view().cellAt(1, 1), view().cellAt(2, 1)]).toEqual([undefined, undefined]);
    expect([view().styleAt(LAST + 2, WIDE), view().styleAt(LAST + 3, WIDE), view().styleAt(2, 1)]).toEqual([{ bold: true }, undefined, undefined]);
    expect(controller.progress).toBeNull();
    expect(controller.notices).toEqual([]);
    // Named where the cells are now, below the two rows the other put above.
    expect(said).toEqual([`Filled A4 to T${LAST + 2}`]);
    expect(controller.selection().area).toEqual({ top: 3, left: 1, bottom: LAST + 2, right: WIDE });

    await act(async () => controller.undo());
    await release();
    expect([view().cellAt(3, 1), view().cellAt(4, 1), view().cellAt(LAST + 2, WIDE)]).toEqual([0, undefined, undefined]);
  });

  test('stops at the end of the sheet and adds no rows', async () => {
    const { controller, view, select, release } = await editor();
    await act(async () => void controller.workbook!.model.actions.setCells(controller.sheetId, [[1, 1, 'x']]));
    select(1, 1);
    await act(async () => fillDragged(controller, holdSource(controller), { direction: 'down', to: 5_000 }, false, say));
    await release();
    expect([view().rowCount, view().cellAt(view().rowCount, 1)]).toEqual([1000, 'x']);
  });

  test('of more cells than a sheet takes is refused', async () => {
    const { controller, sheet, view, select, release } = await editor();
    await act(async () => void controller.workbook!.model.actions.insertRows(sheet, 1001, 9_000));
    await release();
    await act(async () => void controller.workbook!.model.actions.setCells(sheet, [[1, 1, 'x']]));
    await release();
    expect(view().rowCount * view().colCount).toBeGreaterThan(MAX_CELLS);
    select(1, 1, view().rowCount, view().colCount);
    await act(async () => fillKeyed(controller, 'down', say));
    await release();
    expect(controller.callout).toEqual({ text: REFUSAL_TEXT.cells, place: 'cell' });
    expect(view().cellAt(2, 1)).toBeUndefined();
  });

  test('is not begun while another change is written', async () => {
    const { controller, view, select, release } = await editor();
    select(1, 1, 3, 1);
    controller.progress = { done: 0, total: 1 };
    await act(async () => fillKeyed(controller, 'down', say));
    await release();
    expect(controller.callout?.place).toBe('cell');
    expect(view().cellAt(2, 1)).toBeUndefined();
  });
});

test('a row drag leaves the columns beside the source alone', async () => {
  const view = await open(column(2, 'b'));
  view.click(1, 2);
  await drag(view, [1, 2], [3, 2]);
  expect([rowOf(view, 2, 1, 3), rowOf(view, 3, 1, 3)]).toEqual([
    [null, 'b', null],
    [null, 'b', null],
  ]);
});
