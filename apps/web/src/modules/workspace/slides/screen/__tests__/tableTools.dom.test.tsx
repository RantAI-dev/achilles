import { describe, expect, it } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { LIMIT } from '../../model/limits';
import { mount, room } from './support';
import { area, choose, deck, field, focused, HIGH, key, LEFT, over, point, put, said, table, TOP, words, type View } from './tableSupport';

const press = async (view: View, node: Element) => {
  await act(async () => void fireEvent.click(node));
  await view.settle();
};
const button = (view: View, name: string | RegExp) => press(view, view.getByRole('button', { name }));
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const item = (name: string) => items().find((each) => (each.getAttribute('aria-label') ?? each.textContent) === name)!;
const off = (name: string) => item(name).hasAttribute('data-disabled');
/** The menu of the toolbar that `menu` names, and in it `name`. */
const pick = async (view: View, menu: string, name: string) => {
  await button(view, menu);
  await press(view, item(name));
};
const counts = (view: View) => [table(view).rows.length, table(view).cols.length];
const spans = (view: View) => table(view).cells.filter((cell) => cell.rowSpan > 1 || cell.colSpan > 1).map((cell) => [cell.row, cell.col, cell.rowSpan, cell.colSpan]);
const type = async (view: View, row: number, col: number, word: string) => {
  await choose(view, row, col);
  await key(view, 'Enter');
  await put(view, word);
  await key(view, 'Escape');
};

describe('the tools of a table', () => {
  it('insert as many rows or columns as are chosen, on the side asked for', async () => {
    const view = await mount(deck());
    await type(view, 0, 0, 'Head');
    await choose(view, 0, 0);
    await key(view, 'ArrowDown', { shiftKey: true });
    await pick(view, 'Table', 'Insert 2 rows above');
    expect([counts(view), words(view), said(view)]).toStrictEqual([[5, 4], { '2,0': 'Head' }, '2 rows inserted']);
  });

  it('insert a row or a column beside the one cell that is chosen', async () => {
    const view = await mount(deck());
    await choose(view, 0, 0);
    await pick(view, 'Table', 'Insert column right');
    await pick(view, 'Table', 'Insert row below');
    await pick(view, 'Table', 'Insert column left');
    expect([counts(view), area(view), said(view)]).toStrictEqual([[4, 6], '0 1 0 1', '1 column inserted']);
  });

  it('delete rows, columns and at last the table', async () => {
    const view = await mount(deck());
    await type(view, 2, 1, 'Kept');
    await choose(view, 0, 0);
    await pick(view, 'Table', 'Delete row');
    expect([counts(view), words(view), area(view), said(view)]).toStrictEqual([[2, 4], { '1,1': 'Kept' }, '0 0 0 0', '1 row deleted']);
    await point(view, 0, 1, { shiftKey: true });
    await pick(view, 'Table', 'Delete 2 columns');
    expect([counts(view), said(view), area(view)]).toStrictEqual([[2, 2], '2 columns deleted', '0 0 0 0']);
    await pick(view, 'Table', 'Delete table');
    expect([table(view), said(view), area(view)]).toStrictEqual([undefined, 'Table deleted', null]);
  });

  it('delete the table with every row of it chosen', async () => {
    const view = await mount(deck());
    await choose(view, 0, 0);
    await point(view, 2, 0, { shiftKey: true });
    await pick(view, 'Table', 'Delete 3 rows');
    expect([table(view), said(view)]).toStrictEqual([undefined, 'Table deleted']);
  });

  it('merge cells with their texts, after closing the open one, and part them again', async () => {
    const view = await mount(deck());
    await type(view, 0, 0, 'Q1');
    await choose(view, 0, 1);
    await key(view, 'Enter');
    await put(view, 'Q2');
    // With a text open its cell is chosen, so Shift takes the area from it.
    await point(view, 0, 0, { shiftKey: true });
    await button(view, 'Table');
    expect([off('Merge cells'), off('Unmerge cells')]).toStrictEqual([false, true]);
    await press(view, item('Merge cells'));
    expect([spans(view), words(view), said(view), area(view), field(view) === null]).toStrictEqual([[[0, 0, 1, 2]], { '0,0': 'Q1Q2' }, '2 cells merged', '0 0 0 1', true]);
    await button(view, 'Table');
    expect([off('Merge cells'), off('Unmerge cells')]).toStrictEqual([true, false]);
    await press(view, item('Unmerge cells'));
    expect([spans(view), said(view)]).toStrictEqual([[], 'Cells unmerged']);
  });

  it('are off where there is nothing for them to do', async () => {
    const view = await mount(deck());
    await point(view, 0, 0);
    await button(view, 'Table');
    const state = ['Insert row above', 'Insert column left', 'Delete row', 'Delete column', 'Merge cells', 'Unmerge cells', 'Add header row', 'Delete table'];
    expect(state.map(off)).toStrictEqual([true, true, true, true, true, true, false, false]);
    await press(view, item('Add header row'));
    expect([table(view).headerRow, said(view)]).toStrictEqual([true, 'Header row added']);
    await pick(view, 'Table', 'Remove header row');
    expect(table(view).headerRow).toBe(false);
    await choose(view, 0, 0);
    await button(view, 'Borders');
    expect(['All borders', 'Inner borders'].map(off)).toStrictEqual([false, true]);
  });

  it('fill the chosen cells, or all of a table with none chosen', async () => {
    const view = await mount(deck());
    await choose(view, 1, 1);
    await button(view, 'Cell fill');
    await press(view, document.querySelector('[role="dialog"] [aria-label="Accent 1"]')!);
    const filled = () => table(view).cells.filter((cell) => cell.fill.type === 'solid').map((cell) => [cell.row, cell.col]);
    expect(filled()).toStrictEqual([[1, 1]]);
    await press(view, view.getByRole('button', { name: 'Cell fill' }));
    await choose(view, 1, 1);
    await button(view, 'Cell fill');
    await press(view, [...document.querySelectorAll('[role="dialog"] button')].find((each) => each.textContent === 'No fill')!);
    expect(filled()).toStrictEqual([]);
    await press(view, view.getByRole('button', { name: 'Cell fill' }));
    // Away from the table and back: it is chosen, and no cell of it.
    await act(async () => void fireEvent.pointerDown(view.app(), { clientX: 20, clientY: 20, pointerId: 1, button: 0 }));
    await act(async () => void fireEvent.pointerUp(view.app(), { clientX: 20, clientY: 20, pointerId: 1, button: 0 }));
    await point(view, 0, 0);
    expect(area(view)).toBeNull();
    await button(view, 'Cell fill');
    await press(view, document.querySelector('[role="dialog"] [aria-label="Accent 2"]')!);
    expect(filled()).toHaveLength(12);
  });

  it('draw borders around, inside or over all of the area, in the colour and width set', async () => {
    const view = await mount(deck());
    const drawn = () => table(view).cells.filter((cell) => cell.row < 2 && cell.col < 2).map((cell) => (['top', 'right', 'bottom', 'left'] as const).filter((side) => cell.borders[side].type === 'solid').join(' '));
    await choose(view, 0, 0);
    await point(view, 1, 1, { shiftKey: true });
    await pick(view, 'Borders', 'No borders');
    expect(drawn()).toStrictEqual(['', '', '', '']);
    await pick(view, 'Borders', 'Outer borders');
    expect(drawn()).toStrictEqual(['top left', 'top right', 'bottom left', 'right bottom']);
    await pick(view, 'Borders', 'No borders');
    await button(view, /^Border width/);
    await press(view, [...document.querySelectorAll('[role="menuitemradio"]')].find((each) => each.textContent === '3 pt')!);
    await button(view, 'Border colour');
    await press(view, document.querySelector('[role="dialog"] [aria-label="Accent 3"]')!);
    await choose(view, 0, 0);
    await point(view, 1, 1, { shiftKey: true });
    await pick(view, 'Borders', 'Inner borders');
    expect(drawn()).toStrictEqual(['right bottom', 'bottom left', 'top right', 'top left']);
    const line = table(view).cells[0].borders.right;
    expect(line.type === 'solid' && line.width).toBe(38_100);
  });

  it('put words at the top, the middle or the bottom of their cells', async () => {
    const view = await mount(deck());
    await choose(view, 2, 2);
    await button(view, /^Vertical place/);
    await press(view, [...document.querySelectorAll('[role="menuitemradio"]')].find((each) => each.textContent === 'Bottom')!);
    expect(table(view).cells.filter((cell) => cell.vAlign === 'bottom').map((cell) => [cell.row, cell.col])).toStrictEqual([[2, 2]]);
    expect(view.getByRole('button', { name: 'Vertical place: Bottom' })).toBeDefined();
  });

  it('are the same by a right press and by Shift+F10', async () => {
    const view = await mount(deck());
    await point(view, 0, 0);
    const right = over(1, 2);
    await act(async () => void fireEvent.contextMenu(view.app(), right));
    await view.settle();
    expect(area(view)).toBe('1 2 1 2');
    await press(view, item('Insert row below'));
    expect(counts(view)).toStrictEqual([4, 4]);
    await choose(view, 0, 0);
    await key(view, 'F10', { shiftKey: true });
    await press(view, item('Delete column'));
    expect(counts(view)).toStrictEqual([4, 3]);
    // Beside the table there is no menu of ours.
    await act(async () => void fireEvent.contextMenu(view.app(), { clientX: LEFT - 100, clientY: TOP - 3 * HIGH }));
    expect(items()).toHaveLength(0);
  });

  it('give the keys back to the chosen cell once one has run, and not after Escape', async () => {
    const view = await mount(deck());
    await choose(view, 1, 1);
    /** As a person does: the button has the focus when its menu opens. */
    const open = async (name: string | RegExp) => {
      view.getByRole('button', { name }).focus();
      await button(view, name);
    };
    const tool = async (menu: string | RegExp, name: string) => {
      await open(menu);
      await press(view, [...document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"], [role="dialog"] button')].find((each) => (each.getAttribute('aria-label') ?? each.textContent) === name)!);
    };
    const at = async () => (await view.settle(), focused());
    for (const name of ['Insert row below', 'Add header row', 'Delete column']) {
      await tool('Table', name);
      expect(await at()).toBe('Table, row 2, column 2');
    }
    await tool('Borders', 'All borders');
    expect(await at()).toBe('Table, row 2, column 2');
    await tool('Cell fill', 'Accent 1');
    expect([await at(), document.querySelector('[role="dialog"]')]).toStrictEqual(['Table, row 2, column 2', null]);
    await tool(/^Vertical place/, 'Bottom');
    expect(await at()).toBe('Table, row 2, column 2');
    await point(view, 1, 2, { shiftKey: true });
    await tool('Table', 'Merge cells');
    expect(await at()).toBe('Table, row 2, column 2');
    await open('Table');
    await act(async () => void fireEvent.keyDown(document.activeElement!, { key: 'Escape' }));
    expect(await at()).toBe('Table');
    await tool('Table', 'Delete table');
    await view.settle();
    expect(document.activeElement).toBe(view.app());
  });

  it('give the keys back to the open text of a cell', async () => {
    const view = await mount(deck());
    await choose(view, 0, 0);
    await key(view, 'Enter');
    view.getByRole('button', { name: 'Table' }).focus();
    await pick(view, 'Table', 'Insert row below');
    await view.settle();
    expect(document.activeElement).toBe(field(view));
  });

  it('come to a finger held on a cell of the chosen table, and nowhere else', async () => {
    const view = await mount(deck());
    await choose(view, 0, 0);
    const held = async ({ clientX, clientY }: { clientX: number; clientY: number }) => {
      await act(async () => void fireEvent.touchStart(view.app(), { touches: [{ clientX, clientY }] }));
      await view.settle(700);
      return items().length > 0;
    };
    expect(await held({ clientX: 20, clientY: 20 })).toBe(false);
    expect(await held(over(0, 0))).toBe(true);
  });

  it('say in one line that a table can take no more rows', async () => {
    const view = await mount(room((model) => void model.actions.addTable('s1', LIMIT.tracks, 1, [0, 0, 1_219_200, 6_096_000])));
    const at = { clientX: 60, clientY: 90, pointerId: 1, button: 0, pointerType: 'mouse' };
    for (let presses = 0; presses < 2; presses += 1) {
      await act(async () => {
        fireEvent.pointerDown(view.app(), at);
        fireEvent.pointerUp(view.app(), at);
      });
      await view.settle();
    }
    await pick(view, 'Table', 'Insert row below');
    expect(view.getByRole('status').textContent).toBe('This table can take no more rows or columns. Delete some to add more.');
    expect(table(view).rows).toHaveLength(LIMIT.tracks);
  });
});
