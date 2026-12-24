// The line at the foot: how many rows the filter leaves, and the buttons beside it.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { FilterCondition } from '../../model/filterTypes';
import { mount, useGridSize, type Mounted, type Room } from '../../screen/__tests__/support/mount';
import { onPhone, slowCalc } from '../../screen/__tests__/support/sortScreen';
import { AREA, filtering, people, rowsShown } from './support/people';

useGridSize(beforeAll, afterAll);

async function open(given: Room): Promise<Mounted> {
  const view = await mount(given, { filters: true });
  await view.settle(180);
  return view;
}

const noBandung: [number, FilterCondition] = [2, { hide: ['Bandung'] }];
const held = (conditions: [number, FilterCondition][] = [noBandung], openEnded = false) =>
  people(filtering(conditions, AREA, openEnded));

const foot = () => within(screen.getByRole('group', { name: 'Status' }));
const text = () => screen.getByRole('group', { name: 'Status' }).textContent;
const button = (name: string) => foot().queryByRole('button', { name });
const press = async (view: Mounted, name: string) => {
  fireEvent.click(button(name)!);
  await view.settle(180);
};
const stored = (view: Mounted) => view.serverModel((model) => model.raw.sheets.get(model.raw.order[0])!.filter!);
const staleWords = 'Rows changed since the filter was applied';

function edit(view: Mounted, value: string) {
  view.click(2, 2);
  view.type(value);
  view.key('Enter');
}

describe('the status line of a filter', () => {
  test('says how many of the rows show', async () => {
    await open(held());
    expect(text()).toContain('Filter: 3 of 5 rows');
  });

  test('says nothing of a filter that has no condition', async () => {
    await open(held([]));
    expect(text()).not.toContain('Filter');
  });

  test('writes the numbers as the locale of the workbook does', async () => {
    const rows = Array.from({ length: 1200 }, (_, i) => [i + 2, 1, 'x'] as const);
    const view = await open(
      people((model, sheet) => {
        model.actions.insertRows(sheet, 1001, 500);
        for (let from = 0; from < rows.length; from += 200) model.actions.setCells(sheet, rows.slice(from, from + 200));
        filtering([[1, { hide: ['y'] }]], { ...AREA, bottom: 1201 })(model, sheet);
      }),
    );
    expect(text()).toContain('Filter: 1,200 of 1,200 rows');
    await act(async () => void (view.me.session.getSnapshot().doc as import('yjs').Doc).getMap('settings').set('locale', 'id-ID'));
    await view.settle(180);
    expect(text()).toContain('Filter: 1.200 of 1.200 rows');
  });

  test('offers to apply a filter again that rows changed under, which hides them', async () => {
    const view = await open(held());
    expect(button('Apply again')).toBe(null);
    edit(view, 'Bandung');
    await view.settle(180);
    expect(text()).toContain(staleWords);
    await press(view, 'Apply again');
    expect(rowsShown(view)).toEqual([1, 4, 5, 7, 8]);
    expect(text()).not.toContain(staleWords);
    expect(text()).toContain('Filter: 2 of 5 rows');
    await waitFor(() => expect(document.activeElement === view.input()).toBe(true));
  });

  test('clears the conditions of all columns in one step to undo, and keeps the filter', async () => {
    const view = await open(held([noBandung, [3, { if: { is: 'gt', value: 6 } }]], true));
    await press(view, 'Clear filter');
    expect(stored(view).cols).toEqual({});
    expect(stored(view).bottom).toBeUndefined();
    expect(rowsShown(view)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(text()).not.toContain('Filter');
    await waitFor(() => expect(document.activeElement === view.input()).toBe(true));
    view.key('z', { ctrlKey: true });
    await view.settle(180);
    expect(Object.keys(stored(view).cols)).toHaveLength(2);
  });

  test('keeps the last row of a filter that has one', async () => {
    const view = await open(held());
    const { bottom } = stored(view);
    await press(view, 'Clear filter');
    expect(stored(view).bottom).toBe(bottom!);
  });

  test('says that the rows wait for the formulas', async () => {
    const calc = slowCalc();
    const given = people((model, sheet) => {
      model.actions.setCells(sheet, [[2, 3, '=`r3,c3`']]);
      filtering([[3, { if: { is: 'gt', value: 6 } }]])(model, sheet);
    });
    calc.wait();
    const view = await open({ ...given, calc });
    expect(text()).toContain('Filter: waiting for the formulas');
    await calc.answer();
    await view.settle(180);
    expect(text()).toContain('Filter: 4 of 5 rows');
  });

  test('shows a reader the line and no button that writes', async () => {
    const given = held();
    given.h.room.setRole('ada', 'viewer');
    await open(given);
    expect(text()).toContain('Filter: 3 of 5 rows');
    expect(button('Clear filter')).toBe(null);
  });

  test('does the same on a phone', async () => {
    await onPhone(async () => {
      await open(held());
      expect(text()).toContain('Filter: 3 of 5 rows');
      expect(button('Clear filter')).toBe(null);
    });
  });
});
