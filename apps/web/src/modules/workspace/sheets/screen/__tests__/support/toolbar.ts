/** The format toolbar, found and pressed as a person does it. */
import { act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Mounted } from './mount';

export const toolbar = (view: Mounted) => view.getByRole('toolbar', { name: 'Cell formatting' });
export const button = (view: Mounted, name: string | RegExp) => within(toolbar(view)).getByRole('button', { name }) as HTMLButtonElement;
export const pressed = (view: Mounted, name: string | RegExp) => button(view, name).getAttribute('aria-pressed') === 'true';

export async function press(view: Mounted, name: string | RegExp) {
  await userEvent.click(button(view, name));
  await view.settle();
}

export const style = (view: Mounted, row: number, col: number) =>
  view.serverModel((model) => model.view(model.raw.order[0]).styleAt(row, col));

export async function undo(view: Mounted) {
  await act(() => void view.input().focus());
  view.key('z', { ctrlKey: true });
  await view.settle();
}

/** A cell clicked has the focus of the keyboard, as in a browser. */
export async function select(view: Mounted, row: number, col: number, to?: { row: number; col: number }) {
  view.click(row, col);
  if (to) view.click(to.row, to.col, { shiftKey: true });
  await act(() => void view.input().focus());
}
