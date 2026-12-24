// Text that could not be written, offered on the screen for copying.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent, waitFor, within } from '@testing-library/react';
import { mount, useGridSize } from './support/mount';

useGridSize(beforeAll, afterAll);

const real = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
afterEach(() => {
  if (real) Object.defineProperty(navigator, 'clipboard', real);
  else delete (navigator as unknown as Record<string, unknown>).clipboard;
});

const COULD_NOT = 'Could not copy. Select the text and copy it yourself.';

/** An edit is open when the right to write goes. */
async function offered(clipboard: unknown) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
  const view = await mount();
  view.click(2, 2);
  view.type('Travel');
  await act(() => void view.h.room.setRole('ada', 'viewer'));
  await view.settle();
  const notices = () => within(view.getByRole('region', { name: 'Notices' }));
  fireEvent.click(notices().getByRole('button', { name: 'Copy text' }));
  return { view, notices };
}

describe('a notice whose text is copied', () => {
  test.each([
    ['a clipboard that refuses', { writeText: () => Promise.reject(new Error('denied')) }],
    ['no clipboard, as on a page without https', undefined],
  ])('says that it could not, and keeps the whole text, with %s', async (_what, clipboard) => {
    const { notices } = await offered(clipboard);
    await waitFor(() => expect(notices().getByText(COULD_NOT)).toBeTruthy());
    expect(notices().getByText('Travel').className).not.toContain('truncate');
  });

  test('says nothing of the kind when it could', async () => {
    const copied: string[] = [];
    const { notices } = await offered({ writeText: async (text: string) => void copied.push(text) });
    await waitFor(() => expect(copied).toEqual(['Travel']));
    expect(notices().queryByText(COULD_NOT) === null).toBe(true);
  });
});

describe('the focus after a notice is closed', () => {
  const clipboard = { writeText: async () => {} };
  const dismiss = (notices: Awaited<ReturnType<typeof offered>>['notices']) => notices().getByRole('button', { name: 'Dismiss' });

  test('goes from the button that goes away to the grid, for a reader too', async () => {
    const { view, notices } = await offered(clipboard);
    const button = dismiss(notices);
    button.focus();
    await act(async () => void fireEvent.click(button));
    expect(view.queryByRole('region', { name: 'Notices' }) === null).toBe(true);
    expect(document.activeElement === view.input()).toBe(true);
  });

  test('goes to the grid from nowhere', async () => {
    const { view, notices } = await offered(clipboard);
    (document.activeElement as HTMLElement).blur();
    await act(async () => void fireEvent.click(dismiss(notices)));
    expect(document.activeElement === view.input()).toBe(true);
  });

  test('stays where something else has it, as where a click does not focus the button', async () => {
    const { view, notices } = await offered(clipboard);
    view.nameBox().focus();
    await act(async () => void fireEvent.click(dismiss(notices)));
    expect(document.activeElement === view.nameBox()).toBe(true);
  });
});
