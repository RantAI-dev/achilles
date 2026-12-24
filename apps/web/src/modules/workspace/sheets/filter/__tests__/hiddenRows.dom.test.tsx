// Which rows the filter of a sheet hides, and when that is worked out again.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { selectCell } from '../../grid/selection';
import { mount, useGridSize, type Mounted, type MountOptions, type Room } from '../../screen/__tests__/support/mount';
import { other } from '../../screen/__tests__/support/others';
import { slowCalc } from '../../screen/__tests__/support/sortScreen';
import { sortRows } from '../../screen/sorting';
import { FakeFilter, FakeText, fakeFilters } from './support/fakeFilter';
import { AREA, people, rowsShown } from './support/people';

useGridSize(beforeAll, afterAll);

let fake: FakeFilter;
let restore: () => void;
beforeEach(() => {
  fake = new FakeFilter();
  restore = fakeFilters(() => fake);
});
afterEach(() => restore());

const noBandung: [number, { hide: string[] }] = [2, { hide: ['Bandung'] }];

async function open(given: Room = people(), options?: MountOptions): Promise<Mounted> {
  const view = await mount(given, options);
  await view.settle(180);
  return view;
}

const state = () => fake.controller.filters!.status(fake.controller.sheetId)!;
const activeRow = () => fake.controller.selection().active.row;

describe('the rows of a filter', () => {
  test('those that fail a condition are hidden when the sheet opens', async () => {
    fake.holds(AREA, [noBandung]);
    const view = await open();
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
    expect(state()).toMatchObject({ total: 5, shown: 3, waiting: false, stale: false });
  });

  test('pass the condition of every column', async () => {
    fake.holds(AREA, [noBandung, [3, { if: { is: 'gt', value: 6 } }]]);
    const view = await open();
    expect(rowsShown(view)).toEqual([1, 4, 5, 7, 8]);
  });

  test('never include the header row or a row outside the area', async () => {
    fake.holds(AREA, [[2, { hide: ['City', 'Bandung'] }]]);
    const view = await open(people((model, sheet) => void model.actions.setCells(sheet, [[8, 2, 'Bandung']])));
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
  });

  test('of an open filter are all rows below the header, counted up to the last used one', async () => {
    fake.holds(AREA, [[2, { show: ['Jakarta'] }]], true);
    const view = await open();
    expect(rowsShown(view, 1000)).toEqual([1, 2, 4]);
    expect(state()).toMatchObject({ total: 5, shown: 2 });
  });

  test('follow a filter that another person writes, and all show once it is gone', async () => {
    const view = await open();
    expect(rowsShown(view)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    await fake.others(AREA, [noBandung]);
    await view.settle(180);
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
    await fake.others(null);
    await view.settle(180);
    expect(rowsShown(view)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test('are not hidden or shown by an edit alone, which puts the filter out of date', async () => {
    fake.holds(AREA, [noBandung]);
    const view = await open();
    view.click(2, 2);
    view.type('Bandung');
    view.key('Enter');
    await view.settle(180);
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
    expect(state().stale).toBe(true);
    await act(async () => fake.controller.filters!.apply(fake.controller.sheetId));
    await view.settle(180);
    expect(rowsShown(view)).toEqual([1, 4, 5, 7, 8]);
    expect(state().stale).toBe(false);
  });

  test('stay up to date through an edit of another column', async () => {
    fake.holds(AREA, [noBandung]);
    const view = await open();
    view.click(2, 1);
    view.type('Ani');
    view.key('Enter');
    await view.settle(180);
    expect(state().stale).toBe(false);
  });

  test('are out of date after a style in a column with a condition', async () => {
    fake.holds(AREA, [noBandung]);
    const view = await open();
    const write = await other(view);
    await write((model) => void model.actions.setStyle(model.raw.order[0], { top: 2, left: 1, bottom: 2, right: 1 }, { bold: true }));
    expect(state().stale).toBe(false);
    await write((model) => void model.actions.setStyle(model.raw.order[0], { top: 2, left: 2, bottom: 2, right: 2 }, { numFmt: '@' }));
    expect(state().stale).toBe(true);
  });

  test('are not out of date after an empty row, but after the first value in it', async () => {
    fake.holds(AREA, [noBandung]);
    const view = await open();
    const write = await other(view);
    await write((model) => void model.actions.insertRows(model.raw.order[0], 4, 1));
    expect(state().stale).toBe(false);
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 6, 8]);
    await write((model) => void model.actions.setCells(model.raw.order[0], [[4, 2, 'Medan']]));
    expect(state().stale).toBe(true);
  });

  test('are out of date after another person sorts them', async () => {
    fake.holds(AREA, [noBandung]);
    const view = await open();
    const write = await other(view);
    await write((model) => void model.actions.sortRows(model.raw.order[0], { top: 2, left: 1, bottom: 6, right: 3 }, [4, 3, 2, 1, 0]));
    expect(state().stale).toBe(true);
  });

  test('are out of date after the locale of the workbook changes', async () => {
    fake.holds(AREA, [noBandung]);
    const view = await open();
    await act(async () => void (view.me.session.getSnapshot().doc as import('yjs').Doc).getMap('settings').set('locale', 'id-ID'));
    await view.settle(180);
    expect(state().stale).toBe(true);
  });

  test('are worked out again after an own sort', async () => {
    fake.holds(AREA, [noBandung]);
    const view = await open();
    await act(async () => sortRows(fake.controller, { top: 2, left: 1, bottom: 6, right: 3 }, [{ col: 2, descending: false }]));
    await view.settle(180);
    // Bandung sorts first, so the two hidden rows are now 2 and 3.
    expect(rowsShown(view)).toEqual([1, 4, 5, 6, 7, 8]);
    expect(state().stale).toBe(false);
  });

  test('are worked out again after undo and redo', async () => {
    fake.holds(AREA, [noBandung]);
    const view = await open();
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
    fake.holds(AREA, [[3, { if: { is: 'gt', value: 6 } }]]);
    const given = people((model, sheet) => void model.actions.setCells(sheet, [[2, 3, '=`r3,c3`']]));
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
    const text = new FakeText('loading');
    fake.holds(AREA, [noBandung]);
    const view = await open(people(undefined, text));
    expect(rowsShown(view)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    await act(async () => text.setStatus('ready'));
    await view.settle(180);
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
  });

  test('take the active cell to the next shown row below in its column', async () => {
    const view = await open();
    view.click(3, 2);
    await fake.others(AREA, [noBandung]);
    await view.settle(180);
    expect(fake.controller.selection()).toEqual(selectCell([], { row: 4, col: 2 }));
  });

  test('take the active cell up when no shown row is below', async () => {
    const view = await open();
    view.click(6, 2);
    const write = await other(view);
    await write((model) => void model.actions.hideRows(model.raw.order[0], 7, 1000));
    await fake.others(AREA, [noBandung]);
    await view.settle(180);
    expect(activeRow()).toBe(5);
  });

  test('leave the row of an open edit until it ends', async () => {
    const view = await open();
    view.click(3, 1);
    view.type('Bud');
    await fake.others(AREA, [noBandung]);
    await view.settle(180);
    expect(rowsShown(view)).toEqual([1, 2, 3, 4, 5, 7, 8]);
    view.key('Enter');
    await view.settle(180);
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
    expect(view.stored(3, 1)).toBe('Bud');
    // Enter went on to the next row that shows.
    expect(activeRow()).toBe(4);
  });

  test('are passed over by Enter in the formula bar', async () => {
    fake.holds(AREA, [noBandung]);
    const view = await open();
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
    await fake.others(area, [[1, { hide: ['x'] }]]);
    await view.settle(180);
    // Row 1 stays in the list: it holds the active cell.
    expect(rowsShown(view, 1000).slice(0, 2)).toEqual([1, 41]);
  });

  test('are shown to a reader too', async () => {
    fake.holds(AREA, [noBandung]);
    const given = people();
    given.h.room.setRole('ada', 'viewer');
    const view = await open(given);
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
  });
});
