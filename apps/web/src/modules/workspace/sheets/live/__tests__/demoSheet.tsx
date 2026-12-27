// What a test reads on the sheet screen of one browser tab (see `demoDoor.tsx`).
import { waitFor, within, type RenderResult } from '@testing-library/react';

export const screenOf = (view: RenderResult) => view.container.querySelector<HTMLElement>('[data-sheet-screen]')!;
export const statusOf = (view: RenderResult) => within(screenOf(view)).getAllByRole('status')[0].textContent;
export const inputOf = (view: RenderResult) => screenOf(view).querySelector<HTMLTextAreaElement>('[data-grid-scroller] textarea')!;
export const cellOf = (view: RenderResult, row: number, col: number) =>
  screenOf(view).querySelector(`[role="grid"] [role="row"][aria-rowindex="${row + 1}"] [role="gridcell"][aria-colindex="${col + 1}"]`)
    ?.textContent;
export const tabsOf = (view: RenderResult) => within(screenOf(view)).queryAllByRole('tab');
// A tab says after its name who else has that sheet open.
export const tabNames = (view: RenderResult) => tabsOf(view).map((tab) => tab.firstChild?.textContent);

export async function saved(view: RenderResult): Promise<void> {
  await waitFor(
    () => {
      if (!inputOf(view) || statusOf(view) !== 'Saved') throw new Error('the sheet is not saved yet');
    },
    { timeout: 8000 },
  );
}

