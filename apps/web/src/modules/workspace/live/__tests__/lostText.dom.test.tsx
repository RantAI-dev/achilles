// The app's message that keeps text typed on a screen of a shared file that is gone.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Toaster, toast } from 'sonner';
import { resetAllStores } from '../../../../store/resetRegistry';
import { keepLostText, personEpoch } from '../lostText';

const real = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const give = (value: unknown) => Object.defineProperty(navigator, 'clipboard', { configurable: true, value });

afterEach(() => {
  if (real) Object.defineProperty(navigator, 'clipboard', real);
  else delete (navigator as unknown as Record<string, unknown>).clipboard;
  act(() => void toast.dismiss());
});

const FIRST = { message: 'Your edit was not saved: the screen was closed.', text: 'Travel' };
const SECOND = { message: 'The new name was not saved: the screen was closed.', text: 'Spending' };
const COULD_NOT = 'Could not copy. Select the text and copy it yourself.';

const messages = () => Array.from(document.querySelectorAll('[data-sonner-toast]:not([data-removed="true"])'), (one) => one.textContent ?? '');
const copyButton = () => screen.getByRole('button', { name: 'Copy text' });
const show = () =>
  render(
    <>
      <main>
        <button type="button">Elsewhere</button>
      </main>
      <Toaster closeButton />
    </>,
  );
const lose = async (...lost: (typeof FIRST)[]) => {
  act(() => lost.forEach((one) => keepLostText(one, personEpoch())));
  await waitFor(() => expect(messages().join()).toContain(lost.at(-1)!.text));
};

describe('a text that could not be copied', () => {
  it.each([
    ['a clipboard that refuses', { writeText: () => Promise.reject(new Error('denied')) }],
    ['no clipboard, as on a page without https', undefined],
  ])('is said so and stays, with %s', async (_what, clipboard) => {
    give(clipboard);
    show();
    await lose(FIRST);
    fireEvent.click(copyButton());
    await waitFor(() => expect(messages().join()).toContain(COULD_NOT));
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toContain('Travel');
  });
});

describe('several lost texts', () => {
  it('are one message, and one button copies them, one line each', async () => {
    const copied: string[] = [];
    give({ writeText: async (text: string) => void copied.push(text) });
    show();
    await lose(FIRST, SECOND);
    expect(messages()).toHaveLength(1);
    for (const part of [FIRST.message, FIRST.text, SECOND.message, SECOND.text]) expect(messages()[0]).toContain(part);
    fireEvent.click(copyButton());
    await waitFor(() => expect(messages()).toEqual([]));
    expect(copied).toEqual(['Travel\nSpending']);
  });

  it('start a new message once the last one was closed', async () => {
    show();
    await lose(FIRST);
    fireEvent.click(screen.getByRole('button', { name: 'Close toast' }));
    await waitFor(() => expect(messages()).toEqual([]));
    await lose(SECOND);
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).not.toContain('Travel');
  });
});

describe('the focus after a good copy', () => {
  const copyWithFocus = async (before: () => HTMLElement | null) => {
    give({ writeText: async () => {} });
    show();
    await lose(FIRST);
    const from = before();
    act(() => from?.focus());
    act(() => copyButton().focus());
    fireEvent.click(copyButton());
    await waitFor(() => expect(messages()).toEqual([]));
    return from;
  };

  it('goes back to where it came into the message from', async () => {
    const from = await copyWithFocus(() => screen.getByRole('button', { name: 'Elsewhere' }));
    await waitFor(() => expect(document.activeElement === from).toBe(true));
  });

  it('goes to the main region when it came from nowhere', async () => {
    await copyWithFocus(() => null);
    await waitFor(() => expect(document.activeElement === document.querySelector('main')).toBe(true));
  });
});

describe('a message without a text', () => {
  it('offers no copy, and goes with the person it was for', async () => {
    show();
    act(() => keepLostText({ message: 'Only a part was done.', text: '' }, personEpoch()));
    await waitFor(() => expect(messages()).toHaveLength(1));
    expect(screen.queryByRole('button', { name: 'Copy text' }) === null).toBe(true);
    act(() => resetAllStores());
    await waitFor(() => expect(messages()).toHaveLength(0));
  });
});
