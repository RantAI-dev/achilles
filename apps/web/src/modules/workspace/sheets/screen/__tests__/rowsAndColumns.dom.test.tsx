import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { at, mount, room, useGridSize, type Mounted } from './support/mount';

useGridSize(beforeAll, afterAll);

/** Column A holds r1 to r8, row 1 holds r1, b, c. */
const filled = () =>
  room((model) => {
    const sheet = model.raw.order[0];
    model.actions.setCells(sheet, [
      ...Array.from({ length: 8 }, (_, i) => [i + 1, 1, `r${i + 1}`] as const),
      [1, 2, 'b'],
      [1, 3, 'c'],
    ]);
  });

const surface = (view: Mounted) => view.input().parentElement as HTMLElement;
const rowHeader = (row: number) => ({ clientX: 10, clientY: at(row, 1).clientY });
const colHeader = (col: number) => ({ clientX: at(1, col).clientX, clientY: 12 });

function press(view: Mounted, point: { clientX: number; clientY: number }, init: PointerEventInit = {}) {
  const event = { ...point, button: 0, pointerId: 1, pointerType: 'mouse', ...init };
  fireEvent.pointerDown(surface(view), event);
  fireEvent.pointerUp(surface(view), event);
}

const openMenu = (view: Mounted, point: { clientX: number; clientY: number }) => void fireEvent.contextMenu(surface(view), point);
const entries = (view: Mounted) => view.queryAllByRole('menuitem').map((item) => item.textContent);

async function choose(view: Mounted, item: string) {
  await userEvent.click(await view.findByRole('menuitem', { name: item }));
  await view.settle(180);
}

const column = (view: Mounted, rows: number) => Array.from({ length: rows }, (_, i) => view.stored(i + 1, 1) ?? '');
const size = (view: Mounted, axis: 'row' | 'col', line: number) =>
  view.serverModel((model) => {
    const sheet = model.view(model.raw.order[0]);
    return axis === 'row' ? sheet.rowSize(line) : sheet.colSize(line);
  });

describe('rows and columns', () => {
  test('inserts as many rows as are selected, above and below', async () => {
    const view = await mount(filled());
    press(view, rowHeader(2));
    press(view, rowHeader(3), { shiftKey: true });
    openMenu(view, rowHeader(2));
    expect(entries(view)).toContain('Delete 2 rows');
    await choose(view, 'Insert 2 rows above');
    expect(column(view, 6)).toEqual(['r1', '', '', 'r2', 'r3', 'r4']);
    press(view, rowHeader(1));
    openMenu(view, rowHeader(1));
    await choose(view, 'Insert 1 row below');
    expect(column(view, 5)).toEqual(['r1', '', '', '', 'r2']);
    await waitFor(() => expect(document.activeElement).toBe(view.input()));
  });

  test('inserts and deletes columns from their header', async () => {
    const view = await mount(filled());
    openMenu(view, colHeader(2));
    await choose(view, 'Insert 1 column left');
    expect([view.stored(1, 2), view.stored(1, 3)]).toEqual([undefined, 'b']);
    openMenu(view, colHeader(3));
    await choose(view, 'Delete 1 column');
    expect(view.stored(1, 3)).toBe('c');
  });

  test('offers rows and columns on a cell', async () => {
    const view = await mount(filled());
    openMenu(view, at(2, 1));
    expect(entries(view)).toEqual([
      'Insert 1 row above',
      'Insert 1 row below',
      'Insert 1 column left',
      'Insert 1 column right',
      'Delete 1 row',
      'Delete 1 column',
      'Freeze up to here',
    ]);
    await choose(view, 'Delete 1 row');
    expect(column(view, 2)).toEqual(['r1', 'r3']);
  });

  test('hides rows and shows them again', async () => {
    const view = await mount(filled());
    press(view, rowHeader(2));
    openMenu(view, rowHeader(2));
    expect(entries(view)).not.toContain('Show rows');
    await choose(view, 'Hide 1 row');
    const hidden = () => view.serverModel((model) => model.view(model.raw.order[0]).rowHidden(2));
    expect(hidden()).toBe(true);
    // Row 3 now stands where row 2 was; hidden rows beside the selection are meant too.
    openMenu(view, rowHeader(2));
    await choose(view, 'Show rows');
    expect(hidden()).toBe(false);
  });

  test('resizes to a number and gives the focus back', async () => {
    const view = await mount(filled());
    openMenu(view, colHeader(2));
    await choose(view, 'Resize column…');
    const dialog = await view.findByRole('dialog', { name: 'Column width' });
    const field = within(dialog).getByRole('spinbutton', { name: 'Width in pixels' }) as HTMLInputElement;
    expect(field.value).toBe('100');
    fireEvent.change(field, { target: { value: '150' } });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Resize' }));
    await view.settle();
    expect(size(view, 'col', 2)).toBe(150);
    await waitFor(() => expect(view.queryByRole('dialog') === null).toBe(true));
    await waitFor(() => expect(document.activeElement).toBe(view.input()));
  });

  test('resizes by dragging a header edge', async () => {
    const view = await mount(filled());
    const edge = { clientX: 148, clientY: 12, button: 0, pointerId: 1, pointerType: 'mouse' };
    fireEvent.pointerDown(surface(view), edge);
    fireEvent.pointerMove(surface(view), { ...edge, clientX: 198 });
    fireEvent.pointerUp(surface(view), { ...edge, clientX: 198 });
    await view.settle();
    expect(size(view, 'col', 1)).toBe(150);
  });

  test('a double click on an edge fits the content in view', async () => {
    const view = await mount(filled());
    await act(() => void view.me.model().actions.setCells(view.me.model().raw.order[0], [[3, 1, 'a long line of text that needs more room than a column has']]));
    await view.settle(180);
    fireEvent.doubleClick(surface(view), { clientX: 148, clientY: 12 });
    await view.settle();
    expect(size(view, 'col', 1)).toBeGreaterThan(200);
  });

  test('gives a row the height of its lines, or its own again', async () => {
    const view = await mount(filled());
    const sheet = view.me.model().raw.order[0];
    await act(() => void view.me.model().actions.setCells(sheet, [[2, 1, 'one\ntwo\nthree']]));
    await view.settle(180);
    fireEvent.doubleClick(surface(view), { clientX: 10, clientY: 24 + 42 });
    await view.settle();
    expect(size(view, 'row', 2)).toBeGreaterThan(40);
    openMenu(view, rowHeader(1));
    await choose(view, 'Automatic height');
    expect(size(view, 'row', 1)).toBeUndefined();
  });

  test('freezes up to here and unfreezes', async () => {
    const view = await mount(filled());
    const frozen = () => view.serverModel((model) => model.raw.sheets.get(model.raw.order[0])!).frozenRows;
    openMenu(view, rowHeader(2));
    await choose(view, 'Freeze up to row 2');
    expect(frozen()).toBe(2);
    openMenu(view, at(4, 3));
    await choose(view, 'Freeze up to here');
    expect(view.serverModel((model) => [frozen(), model.raw.sheets.get(model.raw.order[0])!.frozenCols])).toEqual([4, 3]);
    openMenu(view, { clientX: 10, clientY: 12 });
    await choose(view, 'Unfreeze');
    expect(view.serverModel((model) => [frozen(), model.raw.sheets.get(model.raw.order[0])!.frozenCols])).toEqual([0, 0]);
  });
});
