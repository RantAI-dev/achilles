// Which rows the filter of a sheet hides, and when that is worked out again.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { selectCell } from '../../grid/selection';
import type { FilterCondition } from '../../model/filterTypes';
import type { Area, SheetModel } from '../../model/types';
import { mount, useGridSize, type Mounted, type MountOptions, type Room } from '../../screen/__tests__/support/mount';
import { other } from '../../screen/__tests__/support/others';
import { slowCalc } from '../../screen/__tests__/support/sortScreen';
import { StandInText } from '../../screen/__tests__/support/standInText';
import { sortRows } from '../../screen/sorting';
import { watchControllers } from './support/controllers';
import { AREA, filtering, people, rowsShown } from './support/people';

useGridSize(beforeAll, afterAll);

let watched: ReturnType<typeof watchControllers>;
beforeEach(() => void (watched = watchControllers()));
afterEach(() => watched.restore());

const controller = () => watched.last();
const noBandung: [number, FilterCondition] = [2, { hide: ['Bandung'] }];

async function open(given: Room = people(), options?: MountOptions): Promise<Mounted> {
  const view = await mount(given, options);
  await view.settle(180);
  return view;
}

/** People whose sheet holds a filter when it opens. */
const held = (conditions: [number, FilterCondition][], area: Area = AREA, open = false) =>
  people(filtering(conditions, area, open));

/** A second person, who writes the filter or cells. */
async function others(view: Mounted) {
  const write = await other(view);
  return (change: (model: SheetModel, sheet: string) => void) => write((model) => change(model, model.raw.order[0]));
}

const state = () => controller().filters!.status(controller().sheetId)!;
const activeRow = () => controller().selection().active.row;

describe('the rows of a filter', () => {
  test('those that fail a condition are hidden when the sheet opens', async () => {
    const view = await open(held([noBandung]));
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
    expect(state()).toMatchObject({ total: 5, shown: 3, waiting: false, stale: false });
  });

  test('pass the condition of every column', async () => {
    const view = await open(held([noBandung, [3, { if: { is: 'gt', value: 6 } }]]));
    expect(rowsShown(view)).toEqual([1, 4, 5, 7, 8]);
  });

  test('never include the header row or a row outside the area', async () => {
    const view = await open(
      people((model, sheet) => {
        model.actions.setCells(sheet, [[8, 2, 'Bandung']]);
        filtering([[2, { hide: ['City', 'Bandung'] }]])(model, sheet);
      }),
    );
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
  });

  test('of an open filter are all rows below the header, counted up to the last used one', async () => {
    const view = await open(held([[2, { show: ['Jakarta'] }]], AREA, true));
    expect(rowsShown(view, 1000)).toEqual([1, 2, 4]);
    expect(state()).toMatchObject({ total: 5, shown: 2 });
  });

  test('follow a filter that another person writes, and all show once it is gone', async () => {
    const view = await open();
    const write = await others(view);
    expect(rowsShown(view)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    await write(filtering([noBandung]));
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
    await write((model, sheet) => void model.actions.setFilter(sheet, null));
    expect(rowsShown(view)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test('are not hidden or shown by an edit alone, which puts the filter out of date', async () => {
    const view = await open(held([noBandung]));
    view.click(2, 2);
    view.type('Bandung');
    view.key('Enter');
    await view.settle(180);
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
    expect(state().stale).toBe(true);
    await act(async () => controller().filters!.apply(controller().sheetId));
    await view.settle(180);
    expect(rowsShown(view)).toEqual([1, 4, 5, 7, 8]);
    expect(state().stale).toBe(false);
  });

  test('stay up to date through an edit of another column', async () => {
    const view = await open(held([noBandung]));
    view.click(2, 1);
    view.type('Ani');
    view.key('Enter');
    await view.settle(180);
    expect(state().stale).toBe(false);
  });

  test('are out of date after a style in a column with a condition', async () => {
    const view = await open(held([noBandung]));
    const write = await others(view);
    await write((model, sheet) => void model.actions.setStyle(sheet, { top: 2, left: 1, bottom: 2, right: 1 }, { bold: true }));
    expect(state().stale).toBe(false);
    await write((model, sheet) => void model.actions.setStyle(sheet, { top: 2, left: 2, bottom: 2, right: 2 }, { numFmt: '@' }));
    expect(state().stale).toBe(true);
  });

  test('are not out of date after an empty row, but after the first value in it', async () => {
    const view = await open(held([noBandung]));
    const write = await others(view);
    await write((model, sheet) => void model.actions.insertRows(sheet, 4, 1));
    expect(state().stale).toBe(false);
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 6, 8]);
    await write((model, sheet) => void model.actions.setCells(sheet, [[4, 2, 'Medan']]));
    expect(state().stale).toBe(true);
  });

  test.each([
    ['inserts', (model: SheetModel, sheet: string) => void model.actions.insertRows(sheet, 4, 1), [1, 2, 4, 5, 6, 8]],
    ['deletes', (model: SheetModel, sheet: string) => void model.actions.deleteRows(sheet, 4, 4), [1, 2, 4, 6, 7, 8]],
  ])('stay as they are when another person %s a row of an open filter', async (_does, change, shown) => {
    const view = await open(held([noBandung], AREA, true));
    const write = await others(view);
    view.click(2, 2);
    view.type('Bandung');
    view.key('Enter');
    await view.settle(180);
    await write(change);
    // Worked out again, row 2 would be gone: it now fails the condition.
    expect(rowsShown(view)).toEqual(shown);
    expect(state().stale).toBe(true);
  });

  test.each([
    ['the header row', (model: SheetModel, sheet: string) => void model.actions.deleteRows(sheet, 1, 1)],
    ['the column with the condition', (model: SheetModel, sheet: string) => void model.actions.deleteCols(sheet, 2, 2)],
  ])('all show after another person deletes %s', async (_what, change) => {
    const view = await open(held([noBandung]));
    const write = await others(view);
    await write(change);
    expect(rowsShown(view)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test('are out of date after another person sorts them', async () => {
    const view = await open(held([noBandung]));
    const write = await others(view);
    await write((model, sheet) => void model.actions.sortRows(sheet, { top: 2, left: 1, bottom: 6, right: 3 }, [4, 3, 2, 1, 0]));
    expect(state().stale).toBe(true);
  });

  test('are out of date after the locale of the workbook changes', async () => {
    const view = await open(held([noBandung]));
    await act(async () => void (view.me.session.getSnapshot().doc as import('yjs').Doc).getMap('settings').set('locale', 'id-ID'));
    await view.settle(180);
    expect(state().stale).toBe(true);
  });

  test('are worked out again after an own sort', async () => {
    const view = await open(held([noBandung]));
    await act(async () => sortRows(controller(), { top: 2, left: 1, bottom: 6, right: 3 }, [{ col: 2, descending: false }]));
    await view.settle(180);
    // Bandung sorts first, so the two hidden rows are now 2 and 3.
    expect(rowsShown(view)).toEqual([1, 4, 5, 6, 7, 8]);
    expect(state().stale).toBe(false);
  });

  test('are worked out again after undo and redo', async () => {
    const view = await open(held([noBandung]));
    const write = (value: string) => {
      view.click(2, 2);
      view.type(value);
      view.key('Enter');
    };
    write('Bandung');
    await view.settle(180);
    view.click(7, 1);
    view.type('note');
    view.key('Enter');
    await view.settle(180);
    expect(rowsShown(view)).toContain(2);
    view.key('z', { ctrlKey: true });
    await view.settle(180);
    expect(rowsShown(view)).toEqual([1, 4, 5, 7, 8]);
  });

  test('all show while the formulas of a filtered column are calculated', async () => {
    const calc = slowCalc();
    const given = people((model, sheet) => {
      model.actions.setCells(sheet, [[2, 3, '=`r3,c3`']]);
      filtering([[3, { if: { is: 'gt', value: 6 } }]])(model, sheet);
    });
    calc.wait();
    const view = await open({ ...given, calc });
    expect(rowsShown(view)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(state().waiting).toBe(true);
    await calc.answer();
    await view.settle(180);
    // Row 2 reads 12, so it passes.
    expect(rowsShown(view)).toEqual([1, 2, 3, 4, 5, 7, 8]);
    expect(state().waiting).toBe(false);
  });

  test('all show while there is nothing to match with', async () => {
    const text = new StandInText('loading');
    const view = await open(people(filtering([noBandung]), text));
    expect(rowsShown(view)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    await act(async () => text.setStatus('ready'));
    await view.settle(180);
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
  });

  test('take the active cell to the next shown row below in its column', async () => {
    const view = await open();
    const write = await others(view);
    view.click(3, 2);
    await write(filtering([noBandung]));
    expect(controller().selection()).toEqual(selectCell([], { row: 4, col: 2 }));
  });

  test('take the active cell up when no shown row is below', async () => {
    const view = await open();
    view.click(6, 2);
    const write = await others(view);
    await write((model, sheet) => void model.actions.hideRows(sheet, 7, 1000));
    await write(filtering([noBandung]));
    expect(activeRow()).toBe(5);
  });

  test('leave the row of an open edit until it ends', async () => {
    const view = await open();
    const write = await others(view);
    view.click(3, 1);
    view.type('Bud');
    await write(filtering([noBandung]));
    expect(rowsShown(view)).toEqual([1, 2, 3, 4, 5, 7, 8]);
    view.key('Enter');
    await view.settle(180);
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
    expect(view.stored(3, 1)).toBe('Bud');
    // Enter went on to the next row that shows.
    expect(activeRow()).toBe(4);
  });

  test('are passed over by Enter in the formula bar', async () => {
    const view = await open(held([noBandung]));
    view.click(2, 1);
    await act(() => void view.bar().focus());
    fireEvent.change(view.bar(), { target: { value: 'Ani' } });
    fireEvent.keyDown(view.bar(), { key: 'Enter' });
    await view.settle(180);
    expect(activeRow()).toBe(4);
  });

  test('keep the row at the top of the window where it is', async () => {
    const area = { top: 1, left: 1, bottom: 100, right: 1 };
    const view = await open(
      people((model, sheet) => void model.actions.setCells(sheet, Array.from({ length: 30 }, (_, i) => [i + 8, 1, 'x'] as const))),
    );
    const scroller = view.input().closest('[data-grid-scroller]') as HTMLElement;
    scroller.scrollTop = 21 * 40;
    fireEvent.scroll(scroller);
    await view.settle(180);
    // Rows above the window are hidden: the same row stays at its top.
    const write = await others(view);
    await write(filtering([[1, { hide: ['x'] }]], area));
    // Row 1 stays in the list: it holds the active cell.
    expect(rowsShown(view, 1000).slice(0, 2)).toEqual([1, 41]);
  });

  test('are shown to a reader too', async () => {
    const given = held([noBandung]);
    given.h.room.setRole('ada', 'viewer');
    const view = await open(given);
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
  });
});
