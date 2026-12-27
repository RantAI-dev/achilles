// A menu or a dialog belongs to the sheet it was opened for.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as Y from 'yjs';
import { selectCell } from '../../grid/selection';
import type { SheetModel } from '../../model/types';
import { Controller } from '../controller';
import { lineEntries } from '../lineEntries';
import { Workbook } from '../workbook';
import { FakeCalc } from './support/fakeCalc';
import { at, mount, person, room, useGridSize, type Mounted } from './support/mount';
import { openMenu, other, rowHeader } from './support/others';
import { StandInText } from './support/standInText';

useGridSize(beforeAll, afterAll);

const twoSheets = () =>
  room((model) => {
    const made = model.actions.addSheet('Two') as { sheet: string };
    model.actions.setCells(made.sheet, [[1, 1, 'keep'], [2, 1, 'me']]);
  });

const remove = (model: SheetModel) => void model.actions.deleteSheet(model.raw.order[0]);
const hide = (model: SheetModel) => void model.actions.setSheetState(model.raw.order[0], 'hidden');

async function tabMenu(view: Mounted) {
  await userEvent.click(view.getByRole('button', { name: 'Sheet options' }));
  await view.findByRole('menu', { name: 'Sheet options' });
}

const opened: [what: string, open: (view: Mounted) => Promise<void>, role: 'menu' | 'dialog'][] = [
  ['menu of the cells', async (view) => openMenu(view, at(1, 1)), 'menu'],
  ['menu of a header', async (view) => openMenu(view, rowHeader(1)), 'menu'],
  ['menu of a tab', tabMenu, 'menu'],
  [
    'dialog that resizes',
    async (view) => {
      openMenu(view, rowHeader(1));
      await userEvent.click(await view.findByRole('menuitem', { name: 'Resize row…' }));
    },
    'dialog',
  ],
  [
    'dialog that deletes the sheet',
    async (view) => {
      await tabMenu(view);
      await userEvent.click(view.getByRole('menuitem', { name: 'Delete' }));
    },
    'dialog',
  ],
];

describe('menus, dialogs and their sheet', () => {
  describe.each(opened)('the %s', (_what, open, role) => {
    test.each([
      ['deleted', remove],
      ['hidden', hide],
    ] as const)('closes when the sheet is %s by another', async (_how, write) => {
      const view = await mount(twoSheets());
      const grace = await other(view);
      await open(view);
      await view.findByRole(role);

      await grace(write);
      await waitFor(() => expect(view.queryByRole(role) === null).toBe(true));
      expect(view.getByRole('tab', { selected: true }).textContent).toBe('Two');
      expect(view.cell(1, 1)).toBe('keep');
      expect(view.cell(2, 1)).toBe('me');
      expect(document.activeElement).not.toBe(document.body);
    });
  });

  test('a menu closes when another sheet is opened, and does not come back', async () => {
    const view = await mount(twoSheets());
    openMenu(view, at(1, 1));
    const menu = await view.findByRole('menu');

    fireEvent.keyDown(menu, { key: 'PageDown', ctrlKey: true });
    await waitFor(() => expect(view.queryByRole('menu') === null).toBe(true));
    fireEvent.click(view.getByRole('tab', { name: 'Sheet1' }));
    await view.settle();
    expect(view.queryByRole('menu') === null).toBe(true);
  });

  test('a menu of a tab is not shown for a tab that could not be opened', async () => {
    const view = await mount(twoSheets());
    view.type('=SUM(A1))');
    fireEvent.contextMenu(view.getByRole('tab', { name: 'Two' }));
    await view.settle();
    expect(view.queryByRole('menu') === null).toBe(true);
    expect(view.getByRole('tab', { selected: true }).textContent).toBe('Sheet1');
  });

  test('an entry does nothing once another sheet is open', async () => {
    const { h } = twoSheets();
    const me = await person(h, 'ada');
    const doc = me.session.getSnapshot().doc as Y.Doc;
    const controller = new Controller(me.session, new StandInText(), () => ({ year: 2026, month: 12, day: 23 }));
    const workbook = new Workbook(doc, new FakeCalc(), { editable: () => true });
    await act(async () => controller.attach(workbook));
    controller.place(selectCell([], { row: 1, col: 1 }));
    const entries = lineEntries(controller, 'row', () => {}).flat();
    const second = workbook.model.raw.order[1];
    controller.open(second);

    await act(async () => entries.filter(({ label }) => /^(Insert|Delete|Hide|Freeze)/.test(label)).forEach((entry) => entry.run()));
    expect(workbook.model.view(second).cellAt(1, 1)).toBe('keep');
    expect(workbook.model.view(second).rowCount).toBe(workbook.model.view(workbook.model.raw.order[0]).rowCount);
    expect(workbook.model.canUndo).toBe(false);
  });
});
