// Sorting a selected range by the columns a person chooses in a dialog.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { at, mount, room, useGridSize, type Mounted } from './support/mount';
import { openMenu, other, rowHeader } from './support/others';
import { choose, colHeader, column, entries, onPhone, said } from './support/sortScreen';

useGridSize(beforeAll, afterAll);

const SORT = 'Sort range';

/** A header over towns and numbers. */
const towns = () =>
  room((model) => {
    model.actions.setCells(model.raw.order[0], [
      [1, 1, 'Town'],
      [1, 2, 'Count'],
      [2, 1, 'Bandung'],
      [2, 2, 1],
      [3, 1, 'Aceh'],
      [3, 2, 2],
      [4, 1, 'Bandung'],
      [4, 2, 3],
      [5, 1, 'Aceh'],
      [5, 2, 1],
    ]);
  });

function select(view: Mounted, to: [row: number, col: number]) {
  view.click(1, 1);
  view.click(to[0], to[1], { shiftKey: true });
}

async function openDialog(view: Mounted, point = at(2, 1)) {
  openMenu(view, point);
  await userEvent.click(await view.findByRole('menuitem', { name: SORT }));
  return view.findByRole('dialog', { name: SORT });
}

/** Picks an option of one of the dialog's lists with the keys. */
async function pick(view: Mounted, list: string, option: string) {
  within(view.getByRole('dialog')).getByRole('combobox', { name: list }).focus();
  await userEvent.keyboard('{Enter}');
  const found = await view.findByRole('option', { name: option });
  await waitFor(() => expect(view.getByRole('listbox').contains(document.activeElement)).toBe(true));
  for (let i = 0; i < 40 && document.activeElement !== found; i += 1) {
    const options = view.getAllByRole('option');
    const back = options.indexOf(found) < options.indexOf(document.activeElement as HTMLElement);
    await userEvent.keyboard(back ? '{ArrowUp}' : '{ArrowDown}');
  }
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(view.queryByRole('listbox') === null).toBe(true));
}

/** Tabs on until the control has the focus, and presses the key. */
async function tabTo(element: HTMLElement, key: string) {
  for (let i = 0; i < 20 && document.activeElement !== element; i += 1) await userEvent.tab();
  expect(document.activeElement === element).toBe(true);
  await userEvent.keyboard(key);
}

const rows = (view: Mounted, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => [view.stored(from + i, 1), view.stored(from + i, 2)]);

describe('the entry that opens the dialog', () => {
  test('stands in the menus of the cells, rows and columns for more than one row', async () => {
    const view = await mount(towns());
    view.click(2, 1);
    openMenu(view, at(2, 1));
    await view.findByRole('menu');
    expect(entries(view)).not.toContain(SORT);
    await userEvent.keyboard('{Escape}');
    await view.settle();

    openMenu(view, rowHeader(2));
    await view.findByRole('menu');
    expect(entries(view)).not.toContain(SORT);
    await userEvent.keyboard('{Escape}');
    await view.settle();

    openMenu(view, colHeader(1));
    await view.findByRole('menu');
    expect(entries(view)).toContain(SORT);
    await userEvent.keyboard('{Escape}');
    await view.settle();

    select(view, [3, 2]);
    openMenu(view, at(2, 1));
    await view.findByRole('menu');
    expect(entries(view)).toContain(SORT);
  });

  test('is not offered to a reader', async () => {
    const view = await mount(towns());
    select(view, [5, 2]);
    await act(() => void view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    openMenu(view, at(2, 1));
    expect(view.queryByRole('menu') === null).toBe(true);
    expect(entries(view)).toEqual([]);
  });

  test('is not offered on a phone', async () => {
    await onPhone(async () => {
      const view = await mount(towns());
      select(view, [5, 2]);
      openMenu(view, at(2, 1));
      expect(view.queryByRole('menu') === null).toBe(true);
      expect(entries(view)).toEqual([]);
    });
  });
});

describe('the dialog', () => {
  test('sorts by the keyboard: header box, two columns, a direction', async () => {
    const view = await mount(towns());
    select(view, [5, 2]);
    const dialog = await openDialog(view);
    const inside = within(dialog);
    const header = inside.getByRole('checkbox', { name: 'Data has header row' });
    await waitFor(() => expect(document.activeElement).toBe(header));
    await userEvent.keyboard(' ');
    expect(header.getAttribute('aria-checked')).toBe('true');
    // With a header, the columns go by its text.
    expect(inside.getByRole('combobox', { name: 'Sort column 1' }).textContent).toBe('Town');

    await tabTo(inside.getByRole('button', { name: 'Add another sort column' }), '{Enter}');
    expect(inside.getByRole('combobox', { name: 'Sort column 2' }).textContent).toBe('Count');
    await pick(view, 'Order of column 2', 'Z to A');
    await tabTo(inside.getByRole('button', { name: 'Sort' }), '{Enter}');
    await view.settle(180);

    expect(view.queryByRole('dialog') === null).toBe(true);
    expect(rows(view, 1, 5)).toEqual([
      ['Town', 'Count'],
      ['Aceh', 2],
      ['Aceh', 1],
      ['Bandung', 3],
      ['Bandung', 1],
    ]);
    // The range stays selected, and the keys go to the grid.
    await waitFor(() => expect(document.activeElement).toBe(view.input()));
    expect(view.nameBox().value).toBe('A1:B5');
  });

  test('without a header sorts the first row too, and columns go by their letters', async () => {
    const view = await mount(towns());
    select(view, [5, 2]);
    const inside = within(await openDialog(view));
    expect(inside.getByRole('combobox', { name: 'Sort column 1' }).textContent).toBe('Column A');
    await pick(view, 'Sort column 1', 'Column B');
    await userEvent.click(inside.getByRole('button', { name: 'Sort' }));
    await view.settle(180);
    expect(column(view, 2, 1, 5)).toEqual([1, 1, 2, 3, 'Count']);
  });

  test('removes a sort column, and offers none twice', async () => {
    const view = await mount(towns());
    select(view, [5, 2]);
    const inside = within(await openDialog(view));
    expect(inside.queryByRole('button', { name: 'Remove sort column 1' }) === null).toBe(true);
    const add = inside.getByRole('button', { name: 'Add another sort column' });
    await userEvent.click(add);
    expect(add.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(inside.getByRole('button', { name: 'Remove sort column 1' }));
    expect(inside.getByRole('combobox', { name: 'Sort column 1' }).textContent).toBe('Column B');
    expect(inside.queryByRole('combobox', { name: 'Sort column 2' }) === null).toBe(true);
    expect(add.getAttribute('aria-disabled')).toBe('false');
    // The focus does not go lost with the row that was removed.
    expect(dialogHasFocus(view)).toBe(true);
  });

  test('of whole columns sorts them down to the last used row', async () => {
    const view = await mount(towns());
    const inside = within(await openDialog(view, colHeader(2)));
    expect(view.getByRole('dialog').textContent).toContain('B1:B5');
    await userEvent.click(inside.getByRole('button', { name: 'Sort' }));
    await view.settle(180);
    expect(column(view, 2, 1, 6)).toEqual([1, 1, 2, 3, 'Count', '']);
    expect(column(view, 1, 2, 3)).toEqual(['Bandung', 'Aceh']);
  });

  test('closes on Escape without sorting and gives the grid the focus', async () => {
    const view = await mount(towns());
    select(view, [5, 2]);
    await openDialog(view);
    await userEvent.keyboard('{Escape}');
    await view.settle();
    expect(view.queryByRole('dialog') === null).toBe(true);
    expect(column(view, 1, 2, 3)).toEqual(['Bandung', 'Aceh']);
    await waitFor(() => expect(document.activeElement).toBe(view.input()));
  });

  test('closes when the right to edit goes, and when another sheet is opened', async () => {
    const view = await mount(towns());
    const grace = await other(view);
    await grace((model) => void model.actions.addSheet('Two'));
    select(view, [5, 2]);
    await openDialog(view);
    fireEvent.keyDown(view.getByRole('dialog'), { key: 'PageDown', ctrlKey: true });
    await waitFor(() => expect(view.queryByRole('dialog') === null).toBe(true));

    fireEvent.click(view.getByRole('tab', { name: 'Sheet1' }));
    await view.settle();
    await openDialog(view);
    await act(() => void view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    await waitFor(() => expect(view.queryByRole('dialog') === null).toBe(true));
  });

  test('sorts the rows it was opened for, also when another inserts above them', async () => {
    const view = await mount(towns());
    const grace = await other(view);
    select(view, [5, 2]);
    const inside = within(await openDialog(view));
    await grace((model) => void model.actions.insertRows(model.raw.order[0], 1, 2));
    expect(view.getByRole('dialog').textContent).toContain('A3:B7');
    await userEvent.click(inside.getByRole('button', { name: 'Sort' }));
    await view.settle(180);
    expect(column(view, 1, 1, 7)).toEqual(['', '', 'Aceh', 'Aceh', 'Bandung', 'Bandung', 'Town']);
  });

  test('follows what another deletes, and closes when nothing of the range is left', async () => {
    const view = await mount(towns());
    const grace = await other(view);
    select(view, [5, 2]);
    const inside = within(await openDialog(view));
    await pick(view, 'Sort column 1', 'Column B');
    await grace((model) => void model.actions.deleteCols(model.raw.order[0], 2, 2));
    expect(view.getByRole('dialog').textContent).toContain('A1:A5');
    expect(inside.getByRole('combobox', { name: 'Sort column 1' }).textContent).toBe('Column A');
    await grace((model) => void model.actions.deleteRows(model.raw.order[0], 1, 5));
    expect(view.queryByRole('dialog') === null).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(view.input()));
  });

  test('says that there is nothing to sort when only the header is left', async () => {
    const view = await mount(towns());
    const grace = await other(view);
    select(view, [5, 2]);
    const inside = within(await openDialog(view));
    await userEvent.click(inside.getByRole('checkbox', { name: 'Data has header row' }));
    await grace((model) => void model.actions.deleteRows(model.raw.order[0], 2, 5));
    await userEvent.click(inside.getByRole('button', { name: 'Sort' }));
    await view.settle(180);
    expect(said(view)).toBe('There is nothing to sort');
    expect(view.stored(1, 1)).toBe('Town');
  });

  test('says at the cell that merged cells are to be unmerged first', async () => {
    const view = await mount(towns());
    const grace = await other(view);
    await grace((model) => void model.actions.merge(model.raw.order[0], { top: 3, left: 1, bottom: 3, right: 2 }));
    select(view, [5, 2]);
    const inside = within(await openDialog(view, at(1, 1)));
    await userEvent.click(inside.getByRole('button', { name: 'Sort' }));
    await view.settle(180);
    expect(said(view)).toBe('Unmerge the cells first.');
    expect(column(view, 1, 2, 3)).toEqual(['Bandung', 'Aceh']);
  });

  test('of rows sorts them across the used columns', async () => {
    const view = await mount(towns());
    openMenu(view, rowHeader(2));
    await userEvent.keyboard('{Escape}');
    fireEvent.pointerDown(view.input().parentElement as HTMLElement, { ...rowHeader(2), button: 0, pointerId: 1, pointerType: 'mouse' });
    fireEvent.pointerUp(view.input().parentElement as HTMLElement, { ...rowHeader(2), button: 0, pointerId: 1, pointerType: 'mouse' });
    fireEvent.pointerDown(view.input().parentElement as HTMLElement, { ...rowHeader(5), button: 0, pointerId: 1, pointerType: 'mouse', shiftKey: true });
    fireEvent.pointerUp(view.input().parentElement as HTMLElement, { ...rowHeader(5), button: 0, pointerId: 1, pointerType: 'mouse', shiftKey: true });
    openMenu(view, rowHeader(2));
    await choose(view, SORT);
    expect(view.getByRole('dialog').textContent).toContain('A2:B5');
    await userEvent.click(within(view.getByRole('dialog')).getByRole('button', { name: 'Sort' }));
    await view.settle(180);
    expect(rows(view, 2, 5)).toEqual([
      ['Aceh', 2],
      ['Aceh', 1],
      ['Bandung', 1],
      ['Bandung', 3],
    ]);
  });
});

const dialogHasFocus = (view: Mounted) => view.getByRole('dialog').contains(document.activeElement);
