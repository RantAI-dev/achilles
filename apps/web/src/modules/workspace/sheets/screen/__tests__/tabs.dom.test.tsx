import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { validName } from '../../model/actions/sheets';
import { nameProblem } from '../sheetNames';
import { mount, person, room, useGridSize, type Mounted } from './support/mount';

useGridSize(beforeAll, afterAll);

const names = (view: Mounted) => view.queryAllByRole('tab').map((tab) => tab.textContent);
const tab = (view: Mounted, name: string) => view.getByRole('tab', { name });
const selected = (view: Mounted) => view.queryAllByRole('tab').find((t) => t.getAttribute('aria-selected') === 'true')?.textContent;
const serverNames = (view: Mounted) => view.serverModel((model) => model.sheets().map((sheet) => sheet.name));

/** A sheet "Sheet1" and more after it. */
const withSheets = (...more: string[]) =>
  room((model) => {
    for (const name of more) model.actions.addSheet(name);
  });

async function choose(view: Mounted, item: string): Promise<void> {
  await userEvent.click(view.getByRole('button', { name: 'Sheet options' }));
  await userEvent.click(await view.findByRole('menuitem', { name: item }));
  await view.settle();
}

describe('sheet tabs', () => {
  test('are a tab list with one tab stop that switches by click and by key', async () => {
    const view = await mount(withSheets('Two', 'Three'));
    expect(names(view)).toEqual(['Sheet1', 'Two', 'Three']);
    expect(view.getByRole('tablist', { name: 'Sheets' })).toBeTruthy();
    expect(view.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(tab(view, 'Sheet1').id);
    expect(view.queryAllByRole('tab').map((t) => t.tabIndex)).toEqual([0, -1, -1]);

    fireEvent.click(tab(view, 'Two'));
    expect(selected(view)).toBe('Two');
    fireEvent.keyDown(tab(view, 'Two'), { key: 'ArrowRight' });
    expect(selected(view)).toBe('Three');
    expect(document.activeElement).toBe(tab(view, 'Three'));
    fireEvent.keyDown(tab(view, 'Three'), { key: 'Home' });
    expect(selected(view)).toBe('Sheet1');
    fireEvent.keyDown(tab(view, 'Sheet1'), { key: 'End' });
    expect(selected(view)).toBe('Three');
    fireEvent.keyDown(tab(view, 'Three'), { key: 'ArrowLeft' });
    expect(selected(view)).toBe('Two');

    view.key('PageDown', { ctrlKey: true });
    expect(selected(view)).toBe('Three');
    view.key('PageUp', { ctrlKey: true });
    expect(selected(view)).toBe('Two');
  });

  test('a new sheet takes the first free number and opens', async () => {
    const view = await mount();
    fireEvent.click(view.getByRole('button', { name: 'Add sheet' }));
    await view.settle();
    fireEvent.click(view.getByRole('button', { name: 'Add sheet' }));
    await view.settle();
    expect(serverNames(view)).toEqual(['Sheet1', 'Sheet2', 'Sheet3']);
    expect(selected(view)).toBe('Sheet3');
  });

  test('double click renames in place', async () => {
    const view = await mount();
    fireEvent.doubleClick(tab(view, 'Sheet1'));
    const field = view.getByRole('textbox', { name: 'Sheet name' }) as HTMLInputElement;
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('Sheet1');
    fireEvent.change(field, { target: { value: 'Budget' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await view.settle();
    expect(serverNames(view)).toEqual(['Budget']);
    expect(view.queryByRole('textbox', { name: 'Sheet name' }) === null).toBe(true);
    expect(document.activeElement).toBe(tab(view, 'Budget'));
  });

  test('a name the model would refuse keeps the field with the reason', async () => {
    const view = await mount();
    await choose(view, 'Rename');
    const field = await view.findByRole('textbox', { name: 'Sheet name' });
    fireEvent.change(field, { target: { value: 'a:b' } });
    expect(view.getByRole('alert').textContent).toContain(':');
    fireEvent.keyDown(field, { key: 'Enter' });
    await view.settle();
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(serverNames(view)).toEqual(['Sheet1']);
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(names(view)).toEqual(['Sheet1']);
  });

  test('has a reason for exactly the names the model refuses', () => {
    const tried = ['a', '', 'x'.repeat(31), 'x'.repeat(32), 'a[b', 'a]b', 'a:b', 'a*b', 'a?b', 'a/b', 'a\\b', 'a`b', 'a\nb', "'a", "a'", "a'b", ' ', '😀'.repeat(16)];
    for (const name of tried) expect([name, nameProblem(name) === null]).toEqual([name, validName(name)]);
  });

  test('an open edit is written before another sheet opens', async () => {
    const view = await mount(withSheets('Two'));
    view.type('kept');
    fireEvent.click(view.getByRole('button', { name: 'Add sheet' }));
    await view.settle(180);
    expect(view.stored(1, 1)).toBe('kept');
    expect(view.input().value).not.toContain('kept');
  });

  test('a formula that cannot be read keeps its sheet open', async () => {
    const view = await mount(withSheets('Two'));
    view.type('=SUM(A1))');
    fireEvent.click(tab(view, 'Two'));
    fireEvent.click(view.getByRole('button', { name: 'Add sheet' }));
    await view.settle();
    expect(selected(view)).toBe('Sheet1');
    expect(names(view)).toEqual(['Sheet1', 'Two']);
    expect(view.getByRole('alert').textContent).toBe('This formula cannot be read');
  });

  test('duplicates a sheet beside it and moves it', async () => {
    const view = await mount(withSheets('Two'));
    await choose(view, 'Duplicate');
    expect(serverNames(view)).toEqual(['Sheet1', 'Sheet1 (2)', 'Two']);
    expect(selected(view)).toBe('Sheet1 (2)');
    await choose(view, 'Move right');
    expect(serverNames(view)).toEqual(['Sheet1', 'Two', 'Sheet1 (2)']);
    await choose(view, 'Move left');
    expect(serverNames(view)).toEqual(['Sheet1', 'Sheet1 (2)', 'Two']);
  });

  test('moves by drag', async () => {
    const view = await mount(withSheets('Two', 'Three'));
    const data = new Map<string, string>();
    const dataTransfer = { setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? '' };
    fireEvent.dragStart(tab(view, 'Three'), { dataTransfer });
    fireEvent.dragOver(tab(view, 'Sheet1'), { dataTransfer });
    fireEvent.drop(tab(view, 'Sheet1'), { dataTransfer });
    await view.settle();
    expect(serverNames(view)).toEqual(['Three', 'Sheet1', 'Two']);
  });

  test('asks before it deletes, and gives focus back', async () => {
    const view = await mount(withSheets('Two'));
    await choose(view, 'Delete');
    const dialog = await view.findByRole('dialog', { name: 'Delete “Sheet1”?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(view.queryByRole('dialog') === null).toBe(true));
    expect(names(view)).toEqual(['Sheet1', 'Two']);
    await waitFor(() => expect(document.activeElement).toBe(view.getByRole('button', { name: 'Sheet options' })));

    await choose(view, 'Delete');
    await userEvent.click(within(await view.findByRole('dialog')).getByRole('button', { name: 'Delete sheet' }));
    await view.settle();
    expect(serverNames(view)).toEqual(['Two']);
    expect(selected(view)).toBe('Two');
    expect(view.queryByRole('region', { name: 'Notices' }) === null).toBe(true);
  });

  test('colours a tab and takes the colour off', async () => {
    const view = await mount();
    const color = () => view.serverModel((model) => model.sheets()[0].color);
    await choose(view, 'Red');
    expect(color()).toMatch(/^#[0-9A-F]{6}$/);
    await choose(view, 'No colour');
    expect(color()).toBeUndefined();
  });

  test('hides a sheet and shows it again', async () => {
    const view = await mount(withSheets('Two'));
    expect(view.queryByRole('button', { name: 'Hidden sheets' }) === null).toBe(true);
    await choose(view, 'Hide');
    expect(names(view)).toEqual(['Two']);
    await userEvent.click(view.getByRole('button', { name: 'Hidden sheets' }));
    await userEvent.click(await view.findByRole('menuitem', { name: 'Show Sheet1' }));
    await view.settle();
    expect(names(view)).toEqual(['Sheet1', 'Two']);
    expect(selected(view)).toBe('Sheet1');
  });

  test('says why the last visible sheet cannot be hidden', async () => {
    const view = await mount();
    await choose(view, 'Hide');
    expect(view.getByRole('alert').textContent).toBe('A workbook needs at least one visible sheet');
    expect(names(view)).toEqual(['Sheet1']);
  });

  test('opens the next sheet when someone deletes the open one, and says so', async () => {
    const given = withSheets('Two', 'Three');
    const view = await mount(given);
    fireEvent.click(tab(view, 'Two'));
    const grace = await person(view.h, 'grace');
    const model = grace.model();
    await act(() => void model.actions.deleteSheet(model.sheets()[1].id));
    await view.settle(180);
    expect(selected(view)).toBe('Three');
    expect(view.getByRole('region', { name: 'Notices' }).textContent).toContain('“Two” was deleted');
  });

  test('keeps the focus on the selected tab when an arrow cannot leave its sheet', async () => {
    const view = await mount(withSheets('Two'));
    view.type('=SUM(A1))');
    act(() => tab(view, 'Sheet1').focus());
    fireEvent.keyDown(tab(view, 'Sheet1'), { key: 'ArrowRight' });
    await view.settle();
    expect(selected(view)).toBe('Sheet1');
    expect(document.activeElement).toBe(tab(view, 'Sheet1'));
  });

  test('gives the focus back to what a menu was opened from', async () => {
    const view = await mount(
      room((model) => {
        for (const name of ['Two', 'Three', 'Four']) model.actions.addSheet(name);
        for (const id of model.raw.order.slice(2)) model.actions.setSheetState(id, 'hidden');
      }),
    );
    const close = async () => {
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(view.queryByRole('menu') === null).toBe(true));
    };
    const focused = (element: () => Element) => waitFor(() => expect(document.activeElement).toBe(element()));
    const button = (name: string) => () => view.getByRole('button', { name });

    await userEvent.click(button('Hidden sheets')());
    await view.findByRole('menu', { name: 'Hidden sheets' });
    await close();
    await focused(button('Hidden sheets'));

    await userEvent.click(button('Sheet options')());
    await view.findByRole('menu', { name: 'Sheet options' });
    await close();
    await focused(button('Sheet options'));

    fireEvent.contextMenu(tab(view, 'Two'));
    await view.findByRole('menu', { name: 'Sheet options' });
    await close();
    await focused(() => tab(view, 'Two'));

    await userEvent.click(button('Hidden sheets')());
    await userEvent.click(await view.findByRole('menuitem', { name: 'Show Three' }));
    await view.settle(180);
    await focused(button('Hidden sheets'));
  });

  test('gives the focus to the shown tab when what opened a menu is gone', async () => {
    const view = await mount(
      room((model) => {
        model.actions.addSheet('Two');
        model.actions.setSheetState(model.raw.order[1], 'hidden');
      }),
    );
    await userEvent.click(view.getByRole('button', { name: 'Hidden sheets' }));
    await userEvent.click(await view.findByRole('menuitem', { name: 'Show Two' }));
    await view.settle(180);
    await waitFor(() => expect(document.activeElement).toBe(tab(view, 'Two')));

    fireEvent.contextMenu(tab(view, 'Two'));
    await userEvent.click(await view.findByRole('menuitem', { name: 'Hide' }));
    await view.settle(180);
    await waitFor(() => expect(document.activeElement).toBe(tab(view, 'Sheet1')));
  });
});
