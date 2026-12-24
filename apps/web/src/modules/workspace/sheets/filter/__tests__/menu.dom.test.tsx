// The menu of a filtered column: sorting, a condition, the values, and what becomes of them.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FilterCondition } from '../../model/filterTypes';
import type { Area, SheetModel } from '../../model/types';
import { at, mount, useGridSize, type Mounted, type MountOptions, type Room } from '../../screen/__tests__/support/mount';
import { other, surface } from '../../screen/__tests__/support/others';
import { column, said, slowCalc } from '../../screen/__tests__/support/sortScreen';
import { AREA, filtering, people, rowsShown } from './support/people';

useGridSize(beforeAll, afterAll);

async function open(given: Room, options: MountOptions = {}): Promise<Mounted> {
  const view = await mount(given, { filters: true, ...options });
  await view.settle(180);
  return view;
}

const held = (conditions: [number, FilterCondition][] = [], area: Area = AREA, openEnded = false) =>
  people(filtering(conditions, area, openEnded));

const menu = () => screen.queryByRole('dialog', { name: /^Filter column/ });
const inMenu = () => within(menu()!);
const options = () => inMenu().queryAllByRole('option');
const values = () => options().map((option) => option.textContent);
const ticked = () => options().filter((option) => option.getAttribute('aria-selected') === 'true').map((option) => option.textContent);
const value = (name: string) => inMenu().getByRole('option', { name });
const list = () => inMenu().getByRole('listbox', { name: 'Values' });
const button = (name: string) => inMenu().getByRole('button', { name });
const focused = (view: Mounted) => waitFor(() => expect(document.activeElement === view.input()).toBe(true));

async function openMenu(view: Mounted, col: number, row = 1): Promise<void> {
  view.click(row, col);
  view.key('ArrowDown', { altKey: true });
  await view.settle();
}

/** Presses a button of the menu and lets the grid catch up. */
async function press(view: Mounted, name: string): Promise<void> {
  fireEvent.click(button(name));
  await view.settle(180);
}

async function choose(view: Mounted, condition: string): Promise<void> {
  await userEvent.click(inMenu().getByRole('button', { name: /^Condition/ }));
  await userEvent.click(await screen.findByRole('menuitemradio', { name: condition }));
  await view.settle();
}

const field = (name: string) => inMenu().getByRole('textbox', { name }) as HTMLInputElement;
const fill = (name: string, text: string) => void fireEvent.change(field(name), { target: { value: text } });
const enter = async (view: Mounted, name: string) => {
  await userEvent.type(field(name), '{Enter}');
  await view.settle(180);
};

const stored = (view: Mounted, col: number) =>
  view.serverModel((model) => model.view(model.raw.order[0]).filter()?.cols.get(col) ?? null);

describe('the menu of a filtered column', () => {
  test('opens with Alt and the down arrow on a header cell, and takes the focus', async () => {
    const view = await open(held());
    await openMenu(view, 2);
    expect(menu() === null).toBe(false);
    expect(menu()!.contains(document.activeElement)).toBe(true);
  });

  test('opens from the button in the header cell', async () => {
    const view = await open(held());
    // The button stands at the right end of the cell.
    const point = { clientX: at(1, 2).clientX + 40, clientY: at(1, 2).clientY, button: 0, pointerId: 1, pointerType: 'mouse' };
    fireEvent.pointerDown(surface(view), point);
    fireEvent.pointerUp(surface(view), point);
    await view.settle();
    expect(screen.queryByRole('dialog', { name: 'Filter column B' }) === null).toBe(false);
  });

  test('closes on Escape without a change and gives the focus back to the grid', async () => {
    const view = await open(held());
    await openMenu(view, 2);
    fireEvent.click(value('Bandung'));
    await userEvent.keyboard('{Escape}');
    await view.settle(180);
    expect(menu() === null).toBe(true);
    expect(stored(view, 2)).toBe(null);
    await focused(view);
  });

  test('does not write on Cancel', async () => {
    const view = await open(held());
    await openMenu(view, 2);
    fireEvent.click(value('Bandung'));
    await press(view, 'Cancel');
    expect(menu() === null).toBe(true);
    expect(stored(view, 2)).toBe(null);
  });

  test('lists each value of the rows once, ticked, in the order of a sort, blanks last', async () => {
    const view = await open(
      people((model, sheet) => {
        model.actions.setCells(sheet, [[4, 2, null]]);
        filtering()(model, sheet);
      }),
    );
    await openMenu(view, 2);
    expect(values()).toEqual(['Bandung', 'Jakarta', 'Surabaya', '(Blanks)']);
    expect(ticked()).toEqual(values());
  });

  test('lists the values of the rows that pass the other columns', async () => {
    const view = await open(held([[3, { if: { is: 'gt', value: 6 } }]]));
    await openMenu(view, 2);
    expect(values()).toEqual(['Bandung', 'Jakarta', 'Surabaya']);
    await press(view, 'Cancel');
    await openMenu(view, 3);
    expect(values()).toEqual(['1', '5', '7', '12', '20']);
  });

  test('writes the texts to hide when those are fewer', async () => {
    const view = await open(held());
    await openMenu(view, 2);
    fireEvent.click(value('Bandung'));
    await press(view, 'OK');
    expect(menu() === null).toBe(true);
    expect(stored(view, 2)).toEqual({ hide: ['Bandung'] });
    expect(rowsShown(view)).toEqual([1, 2, 4, 5, 7, 8]);
    await focused(view);
  });

  test('writes the texts to show when those are fewer', async () => {
    const view = await open(held());
    await openMenu(view, 2);
    await press(view, 'Clear');
    expect(ticked()).toEqual([]);
    fireEvent.click(value('Jakarta'));
    await press(view, 'OK');
    expect(stored(view, 2)).toEqual({ show: ['Jakarta'] });
  });

  test('takes the condition away when everything is ticked again', async () => {
    const view = await open(held([[2, { hide: ['Bandung'] }]]));
    await openMenu(view, 2);
    expect(ticked()).toEqual(['Jakarta', 'Surabaya']);
    await press(view, 'Select all');
    await press(view, 'OK');
    expect(stored(view, 2)).toBe(null);
  });

  test('keeps hidden what was hidden and is not listed', async () => {
    const view = await open(held([
      [2, { hide: ['Jakarta'] }],
      [3, { if: { is: 'gt', value: 10 } }],
    ]));
    await openMenu(view, 2);
    expect(values()).toEqual(['Bandung', 'Surabaya']);
    fireEvent.click(value('Surabaya'));
    await press(view, 'OK');
    expect(stored(view, 2)).toEqual({ show: ['Bandung'] });
  });

  test('leaves the lists as they are when no tick changed', async () => {
    const view = await open(held([[2, { show: ['Jakarta', 'Medan'] }]]));
    await openMenu(view, 2);
    await press(view, 'OK');
    expect(stored(view, 2)).toEqual({ show: ['Jakarta', 'Medan'] });
  });

  test('narrows the list as one searches, and ticks and clears what is listed then', async () => {
    const view = await open(held());
    await openMenu(view, 2);
    fireEvent.change(inMenu().getByRole('textbox', { name: 'Search values' }), { target: { value: 'AB' } });
    await waitFor(() => expect(values()).toEqual(['Surabaya']));
    await press(view, 'Clear');
    fireEvent.change(inMenu().getByRole('textbox', { name: 'Search values' }), { target: { value: '' } });
    await waitFor(() => expect(values()).toHaveLength(3));
    expect(ticked()).toEqual(['Bandung', 'Jakarta']);
  });

  test('is one stop of the Tab key, walked with the arrows and ticked with Space', async () => {
    const view = await open(held());
    await openMenu(view, 2);
    await act(() => void list().focus());
    fireEvent.keyDown(list(), { key: 'ArrowDown' });
    fireEvent.keyDown(list(), { key: ' ' });
    expect(ticked()).toEqual(['Bandung', 'Surabaya']);
    expect(document.getElementById(list().getAttribute('aria-activedescendant')!)!.textContent).toBe('Jakarta');
    expect(options().every((option) => option.tabIndex === -1)).toBe(true);
    fireEvent.keyDown(list(), { key: 'Enter' });
    await view.settle(180);
    expect(stored(view, 2)).toEqual({ hide: ['Jakarta'] });
  });

  test('draws only what is in view of a long list', async () => {
    const rows = Array.from({ length: 300 }, (_, i) => [i + 2, 1, `v${String(i).padStart(3, '0')}`] as const);
    const view = await open(
      people((model, sheet) => {
        model.actions.setCells(sheet, rows);
        filtering([], { ...AREA, bottom: 301 })(model, sheet);
      }),
    );
    await openMenu(view, 1);
    expect(options().length).toBeLessThan(30);
    expect(options()[0].getAttribute('aria-setsize')).toBe('300');
    fireEvent.keyDown(list(), { key: 'End' });
    expect(values()).toContain('v299');
    expect(options().length).toBeLessThan(30);
  });

  test('takes a condition on the text, and Enter in its field is OK', async () => {
    const view = await open(held());
    await openMenu(view, 2);
    await choose(view, 'Text contains');
    fill('Value', 'bay');
    await enter(view, 'Value');
    expect(menu() === null).toBe(true);
    expect(stored(view, 2)).toEqual({ if: { is: 'contains', value: 'bay' } });
    expect(rowsShown(view)).toEqual([1, 5, 7, 8]);
  });

  test('shows the condition a column has, and reads numbers as the cells of the workbook do', async () => {
    const view = await open(held([[3, { if: { is: 'between', value: 1.5, to: 12 } }]]));
    await act(async () => void (view.me.session.getSnapshot().doc as import('yjs').Doc).getMap('settings').set('locale', 'id-ID'));
    await view.settle(180);
    await openMenu(view, 3);
    expect(field('Value').value).toBe('1,5');
    expect(field('And').value).toBe('12');
    fill('And', '7,5');
    await press(view, 'OK');
    expect(stored(view, 3)).toEqual({ if: { is: 'between', value: 1.5, to: 7.5 } });
  });

  test('stays open and says so when a number cannot be read', async () => {
    const view = await open(held());
    await openMenu(view, 3);
    await choose(view, 'Greater than');
    fill('Value', 'ten');
    await press(view, 'OK');
    expect(inMenu().getByRole('alert').textContent).toBe('Type a number');
    expect(field('Value').getAttribute('aria-invalid')).toBe('true');
    expect(stored(view, 3)).toBe(null);
  });

  test('reads a date as a cell does', async () => {
    const view = await open(held());
    await openMenu(view, 3);
    await choose(view, 'Date is after');
    fill('Date', '12:30');
    await press(view, 'OK');
    expect(inMenu().getByRole('alert').textContent).toBe('Type a date');
    fill('Date', '1/31/2026');
    await press(view, 'OK');
    expect(stored(view, 3)).toEqual({ if: { is: 'dateAfter', value: 46053 } });
  });

  test('clears the filter of its column alone', async () => {
    const view = await open(held([
      [2, { hide: ['Bandung'] }],
      [3, { if: { is: 'gt', value: 6 } }],
    ]));
    await openMenu(view, 2);
    await press(view, 'Clear filter for this column');
    expect(menu() === null).toBe(true);
    expect(stored(view, 2)).toBe(null);
    expect(stored(view, 3)).toEqual({ if: { is: 'gt', value: 6 } });
  });

  test('offers to clear nothing where there is no condition', async () => {
    const view = await open(held());
    await openMenu(view, 2);
    expect(inMenu().queryByRole('button', { name: 'Clear filter for this column' }) === null).toBe(true);
  });

  test('sorts every row of the filter below its header, and works the rows out again', async () => {
    const view = await open(held([[2, { hide: ['Bandung'] }]]));
    await openMenu(view, 1);
    await press(view, 'Sort Z to A');
    expect(menu() === null).toBe(true);
    // Eka and Budi, both filtered out, move with the rest.
    expect(column(view, 1, 1, 6)).toEqual(['Name', 'Eka', 'Dewi', 'Citra', 'Budi', 'Ana']);
    expect(rowsShown(view)).toEqual([1, 3, 4, 6, 7, 8]);
    await focused(view);
  });

  test.each([
    ['the filter is taken away', (model: SheetModel, sheet: string) => void model.actions.setFilter(sheet, null), 'The filter was removed'],
    ['the column is deleted', (model: SheetModel, sheet: string) => void model.actions.deleteCols(sheet, 2, 2), 'The column was removed'],
    [
      'the condition of this column changes',
      (model: SheetModel, sheet: string) => void model.actions.setFilterColumn(sheet, 2, { hide: ['Jakarta'] }),
      'Someone else changed this column’s filter',
    ],
  ])('closes with a word when %s', async (_when, change, word) => {
    const view = await open(held());
    const write = await other(view);
    await openMenu(view, 2);
    await write((model) => change(model, model.raw.order[0]));
    expect(menu() === null).toBe(true);
    expect(said(view)).toContain(word);
  });

  test('stays through a change of another column, and OK keeps that change', async () => {
    const view = await open(held());
    const write = await other(view);
    await openMenu(view, 2);
    fireEvent.click(value('Bandung'));
    await write((model) => void model.actions.setFilterColumn(model.raw.order[0], 3, { if: { is: 'gt', value: 6 } }));
    expect(menu() === null).toBe(false);
    await press(view, 'OK');
    expect(stored(view, 2)).toEqual({ hide: ['Bandung'] });
    expect(stored(view, 3)).toEqual({ if: { is: 'gt', value: 6 } });
  });

  test('stays and says why when the filter cannot hold what was picked', async () => {
    const rows = Array.from({ length: 1400 }, (_, i) => [i + 2, 1, `${i % 2 ? 'x' : 'y'}${String(i).padEnd(200, '.')}`] as const);
    const view = await open(
      people((model, sheet) => {
        model.actions.insertRows(sheet, 1001, 500);
        // In parts: a write of all at once would not be done when the room is left.
        for (let from = 0; from < rows.length; from += 200) model.actions.setCells(sheet, rows.slice(from, from + 200));
        filtering([], { ...AREA, bottom: 1401 })(model, sheet);
      }),
    );
    await openMenu(view, 1);
    fireEvent.change(inMenu().getByRole('textbox', { name: 'Search values' }), { target: { value: 'x' } });
    await waitFor(() => expect(options()[0].getAttribute('aria-setsize')).toBe('700'));
    await press(view, 'Clear');
    await press(view, 'OK');
    expect(inMenu().getByRole('alert').textContent).toBe('Choose fewer values, or use a condition');
    expect(stored(view, 1)).toBe(null);
  });

  test('lists the values once the formulas are calculated', async () => {
    const calc = slowCalc();
    const given = people((model, sheet) => {
      model.actions.setCells(sheet, [[2, 3, '=`r3,c3`']]);
      filtering()(model, sheet);
    });
    calc.wait();
    const view = await open({ ...given, calc });
    await openMenu(view, 3);
    expect(inMenu().getByRole('status').textContent).toBe('Waiting for the formulas');
    expect(options()).toEqual([]);
    await calc.answer();
    await view.settle(180);
    expect(values()).toEqual(['1', '7', '12', '20']);
  });

  test('does not open for someone who may only read', async () => {
    const given = held();
    given.h.room.setRole('ada', 'viewer');
    const view = await open(given);
    await openMenu(view, 2);
    expect(menu() === null).toBe(true);
  });

  test('does not open where the server does not know filters', async () => {
    const view = await open(held(), { filters: false });
    await openMenu(view, 2);
    expect(menu() === null).toBe(true);
  });
});
