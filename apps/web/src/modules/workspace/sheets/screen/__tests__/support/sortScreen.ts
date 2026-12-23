/** What the DOM tests of sorting share: the menus, what a column holds and a calculation that waits. */
import { act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PHONE_QUERY } from '../../../../../../lib/phone';
import type { FromWorker } from '../../../calc/protocol';
import { testCalc, type TestCalc } from './calcPort';
import { at, type Mounted } from './mount';
import { openMenu } from './others';

export const colHeader = (col: number) => ({ clientX: at(1, col).clientX, clientY: 12 });

export const entries = (view: Mounted) => view.queryAllByRole('menuitem').map((item) => item.textContent);

export async function choose(view: Mounted, item: string) {
  await userEvent.click(await view.findByRole('menuitem', { name: item }));
  await view.settle(180);
}

export async function fromMenu(view: Mounted, point: { clientX: number; clientY: number }, item: string) {
  openMenu(view, point);
  await choose(view, item);
}

/** The stored content of the rows `from` to `to` of a column. */
export const column = (view: Mounted, col: number, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => view.stored(from + i, col) ?? '');

/** The text of every reason shown, or ''. */
export const said = (view: Mounted) => view.queryAllByRole('alert').map((alert) => alert.textContent).join(' ');

/** A calculation whose answers wait while a test holds them back. */
export function slowCalc(): TestCalc & { wait(): void; answer(): Promise<void> } {
  const inner = testCalc();
  const held: (() => void)[] = [];
  let waiting = false;
  return Object.assign(inner, {
    start: (
      (start) => () => {
        const port = start();
        return {
          ...port,
          onMessage: (run: (message: FromWorker) => void) =>
            port.onMessage((message) => (waiting ? void held.push(() => run(message)) : run(message))),
        };
      }
    )(inner.start),
    wait() {
      waiting = true;
    },
    async answer() {
      waiting = false;
      await act(async () => held.splice(0).forEach((deliver) => deliver()));
    },
  });
}

/** Runs `work` in a window as narrow as a phone's. */
export async function onPhone(work: () => Promise<void>): Promise<void> {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === PHONE_QUERY,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  try {
    await work();
  } finally {
    window.matchMedia = original;
  }
}
