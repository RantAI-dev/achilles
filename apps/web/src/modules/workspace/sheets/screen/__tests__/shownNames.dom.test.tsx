// Two sheets can hold one name after two people named them at once. The screen shows them apart, as
// the text functions say, and the stored names stay.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as Y from 'yjs';
import { mount, person, room, useGridSize, type Mounted, type Room } from './support/mount';
import { ShownText } from './support/shownText';

useGridSize(beforeAll, afterAll);

/** "Budget" and, after it, a sheet that another person called "budget". */
function twice(): Room {
  const given = room((model) => {
    model.actions.renameSheet(model.raw.order[0], 'Budget');
    model.actions.addSheet('Other');
  }, new ShownText());
  const sheets = given.h.room.doc.getMap<Y.Map<unknown>>('sheets');
  [...sheets.values()].find((sheet) => sheet.get('name') === 'Other')!.set('name', 'budget');
  return given;
}

const names = (view: Mounted) => view.queryAllByRole('tab').map((tab) => tab.textContent);
const tab = (view: Mounted, name: string) => view.getByRole('tab', { name });
const serverNames = (view: Mounted) => view.serverModel((model) => model.sheets().map((sheet) => sheet.name));

async function choose(view: Mounted, item: string): Promise<void> {
  await userEvent.click(view.getByRole('button', { name: 'Sheet options' }));
  await userEvent.click(await view.findByRole('menuitem', { name: item }));
  await view.settle();
}

describe('sheets that hold one name', () => {
  test('are told apart on the tabs and in the label of the grid', async () => {
    const view = await mount(twice());
    expect(names(view)).toEqual(['Budget', 'budget (2)']);
    fireEvent.click(tab(view, 'budget (2)'));
    expect(view.getByRole('grid').getAttribute('aria-label')).toContain('budget (2)');
  });

  test('are renamed from the stored name, and a name left as it is writes nothing', async () => {
    const view = await mount(twice());
    fireEvent.doubleClick(tab(view, 'budget (2)'));
    const field = view.getByRole('textbox', { name: 'Sheet name' }) as HTMLInputElement;
    expect(field.value).toBe('budget');
    const sent = view.h.room.snapshot();
    fireEvent.keyDown(field, { key: 'Enter' });
    await view.settle();
    expect(view.h.room.snapshot()).toEqual(sent);
    expect(view.queryByRole('alert') === null).toBe(true);

    fireEvent.doubleClick(tab(view, 'budget (2)'));
    fireEvent.change(view.getByRole('textbox', { name: 'Sheet name' }), { target: { value: 'Travel' } });
    fireEvent.keyDown(view.getByRole('textbox', { name: 'Sheet name' }), { key: 'Enter' });
    await view.settle();
    expect(serverNames(view)).toEqual(['Budget', 'Travel']);
    expect(names(view)).toEqual(['Budget', 'Travel']);
  });

  test('are reached by the shown name in the name box', async () => {
    const view = await mount(twice());
    fireEvent.change(view.nameBox(), { target: { value: "'budget (2)'!B3" } });
    fireEvent.keyDown(view.nameBox(), { key: 'Enter' });
    await view.settle();
    expect(tab(view, 'budget (2)').getAttribute('aria-selected')).toBe('true');
    expect(view.nameBox().value).toBe('B3');
  });

  test('are written with the shown name while a reference is pointed at', async () => {
    const view = await mount(twice());
    view.type('=');
    fireEvent.click(tab(view, 'budget (2)'));
    view.click(3, 2);
    expect(view.bar().value).toBe("='budget (2)'!B3");
  });

  test('are copied under a name that no sheet shows', async () => {
    const view = await mount(twice());
    fireEvent.click(tab(view, 'budget (2)'));
    await choose(view, 'Duplicate');
    expect(serverNames(view)).toEqual(['Budget', 'budget', 'budget (3)']);
    expect(names(view)).toEqual(['Budget', 'budget (2)', 'budget (3)']);
  });

  test('take no new name that a sheet shows', async () => {
    const given = twice();
    const sheets = given.h.room.doc.getMap<Y.Map<unknown>>('sheets');
    for (const sheet of sheets.values()) sheet.set('name', 'Sheet1');
    const view = await mount(given);
    fireEvent.click(view.getByRole('button', { name: 'Add sheet' }));
    await view.settle();
    expect(names(view)).toEqual(['Sheet1', 'Sheet1 (2)', 'Sheet2']);
  });

  test('are shown in the menu of hidden sheets', async () => {
    const view = await mount(twice());
    fireEvent.click(tab(view, 'budget (2)'));
    await choose(view, 'Hide');
    await userEvent.click(view.getByRole('button', { name: 'Hidden sheets' }));
    expect(await view.findByRole('menuitem', { name: 'Show budget (2)' })).toBeTruthy();
  });

  test('are named as they show now when the first one is deleted by another', async () => {
    const view = await mount(twice());
    const other = await person(view.h, 'bo');
    act(() => void other.model().actions.deleteSheet(other.model().raw.order[0]));
    await view.settle();
    expect(names(view)).toEqual(['budget']);
    expect(view.getByText('“Budget” was deleted. Now showing “budget”.')).toBeTruthy();
  });
});
