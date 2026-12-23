// The whole path on the demo door: the real sync client, the demo's document socket and its store.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { fireEvent, waitFor, within, type RenderResult } from '@testing-library/react';
import { ALEX_ID, ELENA_ID } from '../../../drive/__tests__/demoDriveHarness';
import { at } from '../../screen/__tests__/support/mount';
import { closeAll, server } from './demoDoor';
import { useSheetBrowser } from './sheetHarness';

useSheetBrowser(beforeAll, afterAll);

afterEach(() => {
  closeAll();
  localStorage.clear();
  sessionStorage.clear();
});

const screenOf = (view: RenderResult) => view.container.querySelector<HTMLElement>('[data-sheet-screen]')!;
const statusOf = (view: RenderResult) => within(screenOf(view)).getAllByRole('status')[0].textContent;
const inputOf = (view: RenderResult) => screenOf(view).querySelector<HTMLTextAreaElement>('[data-grid-scroller] textarea')!;
const cellOf = (view: RenderResult, row: number, col: number) =>
  screenOf(view).querySelector(`[role="grid"] [role="row"][aria-rowindex="${row + 1}"] [role="gridcell"][aria-colindex="${col + 1}"]`)
    ?.textContent;
const tabsOf = (view: RenderResult) => within(screenOf(view)).queryAllByRole('tab');
// A tab says after its name who else has that sheet open.
const tabNames = (view: RenderResult) => tabsOf(view).map((tab) => tab.firstChild?.textContent);

async function saved(view: RenderResult): Promise<void> {
  await waitFor(() => expect(inputOf(view)).toBeTruthy(), { timeout: 8000 });
  await waitFor(() => expect(statusOf(view)).toBe('Saved'), { timeout: 8000 });
}

// Column A only: the budget sheet has widths of its own, so a place further right is not known here.
function write(view: RenderResult, row: number, value: string): void {
  const surface = inputOf(view).parentElement as HTMLElement;
  const press = { ...at(row, 1), button: 0, pointerId: 1, pointerType: 'mouse' };
  fireEvent.pointerDown(surface, press);
  fireEvent.pointerUp(surface, press);
  fireEvent.input(inputOf(view), { target: { value } });
  fireEvent.keyDown(inputOf(view), { key: 'Enter' });
}

const shows = (view: RenderResult, row: number, col: number, value: string) =>
  waitFor(() => expect(cellOf(view, row, col)).toBe(value), { timeout: 8000 });

describe('a shared sheet on the demo door', () => {
  it('is written by two people, undone, renamed and still there when loaded again', async () => {
    const { openTab } = server();
    const alex = openTab(ALEX_ID);
    await saved(alex);
    const elena = openTab(ELENA_ID);
    await saved(elena);

    write(alex, 9, 'Printing');
    write(alex, 10, 'Posters');
    await shows(elena, 9, 1, 'Printing');
    await shows(elena, 10, 1, 'Posters');

    fireEvent.click(within(screenOf(alex)).getByRole('button', { name: 'Undo' }));
    await shows(elena, 10, 1, '');
    expect(cellOf(elena, 9, 1)).toBe('Printing');

    fireEvent.doubleClick(tabsOf(alex)[0]);
    const field = within(screenOf(alex)).getByRole('textbox', { name: 'Sheet name' });
    fireEvent.change(field, { target: { value: 'Plan' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(tabNames(elena)[0]).toBe('Plan'), { timeout: 8000 });
    await saved(alex);
    closeAll();

    const again = openTab(ALEX_ID);
    await saved(again);
    await shows(again, 9, 1, 'Printing');
    expect(cellOf(again, 10, 1)).toBe('');
    expect(tabNames(again)[0]).toBe('Plan');
  }, 45000);
});
