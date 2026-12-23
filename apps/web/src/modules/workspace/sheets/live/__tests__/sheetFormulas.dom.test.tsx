// Formulas of a shared sheet on the demo door, with the real text functions and the real engine.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within, type RenderResult } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ALEX_ID, ELENA_ID } from '../../../drive/__tests__/demoDriveHarness';
import { at } from '../../screen/__tests__/support/mount';
import { closeAll, server } from './demoDoor';
import { cellOf, inputOf, saved, screenOf, tabNames, tabsOf } from './demoSheet';
import { EngineWorker, useSheetBrowser } from './sheetHarness';

useSheetBrowser(beforeAll, afterAll, EngineWorker);

afterEach(() => {
  closeAll();
  localStorage.clear();
  sessionStorage.clear();
});

const barOf = (view: RenderResult) => screenOf(view).querySelector<HTMLTextAreaElement>('textarea[aria-label="Cell content"]')!;

/** Column A, which is where every place of a new sheet is known. */
function select(view: RenderResult, row: number): void {
  const surface = inputOf(view).parentElement as HTMLElement;
  const press = { ...at(row, 1), button: 0, pointerId: 1, pointerType: 'mouse' };
  fireEvent.pointerDown(surface, press);
  fireEvent.pointerUp(surface, press);
}

function write(view: RenderResult, row: number, value: string): void {
  select(view, row);
  fireEvent.input(inputOf(view), { target: { value } });
  fireEvent.keyDown(inputOf(view), { key: 'Enter' });
}

async function shows(view: RenderResult, row: number, value: string, formula?: string): Promise<void> {
  await waitFor(() => expect(cellOf(view, row, 1)).toBe(value), { timeout: 8000 });
  if (formula === undefined) return;
  select(view, row);
  expect(barOf(view).value).toBe(formula);
}

async function choose(view: RenderResult, name: string): Promise<void> {
  await waitFor(() => expect(tabNames(view)).toContain(name), { timeout: 8000 });
  fireEvent.click(tabsOf(view)[tabNames(view).indexOf(name)]);
}

function rename(view: RenderResult, from: string, to: string): void {
  fireEvent.doubleClick(tabsOf(view)[tabNames(view).indexOf(from)]);
  const field = within(screenOf(view)).getByRole('textbox', { name: 'Sheet name' });
  fireEvent.change(field, { target: { value: to } });
  fireEvent.keyDown(field, { key: 'Enter' });
}

async function addSheet(view: RenderResult): Promise<string> {
  const before = tabNames(view).length;
  fireEvent.click(within(screenOf(view)).getByRole('button', { name: 'Add sheet' }));
  await waitFor(() => expect(tabNames(view).length).toBe(before + 1), { timeout: 8000 });
  return tabNames(view)[before] as string;
}

/** From the menu of a row's number. */
async function rowMenu(view: RenderResult, row: number, entry: string): Promise<void> {
  select(view, row);
  fireEvent.contextMenu(inputOf(view).parentElement as HTMLElement, { clientX: 10, clientY: at(row, 1).clientY });
  await userEvent.click(await screen.findByRole('menuitem', { name: entry }));
}

const press = (view: RenderResult, name: 'Undo' | 'Redo') =>
  act(() => void fireEvent.click(within(screenOf(view)).getByRole('button', { name })));

describe('formulas of a shared sheet', () => {
  it('are calculated, follow what another person does and come back by undo and redo', async () => {
    const { openTab } = server();
    const alex = openTab(ALEX_ID);
    await saved(alex);
    const elena = openTab(ELENA_ID);
    await saved(elena);

    const figures = await addSheet(alex);
    write(alex, 1, '10');
    write(alex, 2, '32');
    write(alex, 3, '=A1+A2');
    await shows(alex, 3, '42', '=A1+A2');
    await choose(elena, figures);
    await shows(elena, 3, '42', '=A1+A2');

    await rowMenu(elena, 1, 'Insert 1 row above');
    await shows(elena, 4, '42', '=A2+A3');
    await shows(alex, 4, '42', '=A2+A3');

    const totals = await addSheet(alex);
    write(alex, 1, `=${figures}!A4*2`);
    await shows(alex, 1, '84', `=${figures}!A4*2`);
    rename(alex, figures, 'Plan');
    await shows(alex, 1, '84', '=Plan!A4*2');
    await choose(elena, totals);
    await shows(elena, 1, '84', '=Plan!A4*2');

    write(alex, 2, '=1/0');
    await shows(alex, 2, '#DIV/0!', '=1/0');

    write(alex, 3, '=Plan!A3+1');
    await shows(alex, 3, '33', '=Plan!A3+1');
    press(alex, 'Undo');
    await shows(alex, 3, '', '');
    await shows(elena, 3, '', '');
    press(alex, 'Redo');
    await shows(alex, 3, '33', '=Plan!A3+1');
    await shows(elena, 3, '33', '=Plan!A3+1');

    await choose(elena, 'Plan');
    await rowMenu(elena, 2, 'Delete 1 row');
    await shows(elena, 3, '#REF!', '=#REF!+A2');
    await shows(alex, 1, '#REF!', '=Plan!A3*2');
  }, 60000);

  it('are finished on Enter when a text or a bracket is open', async () => {
    const view = server().openTab(ALEX_ID);
    await saved(view);
    await addSheet(view);
    write(view, 1, '2');
    write(view, 2, '=SUM(A1:A1');
    await shows(view, 2, '2', '=SUM(A1:A1)');
    write(view, 3, '=IF(A1>0,"yes');
    await shows(view, 3, 'yes', '=IF(A1>0,"yes")');

    // Nothing to close: it is kept as typed, and the engine says that it cannot work it out.
    write(view, 4, '=1+');
    // Which error it is, the engine says.
    await waitFor(() => expect(cellOf(view, 4, 1)).toStartWith('#'), { timeout: 8000 });
    select(view, 4);
    expect(barOf(view).value).toBe('=1+');
  }, 45000);
});
