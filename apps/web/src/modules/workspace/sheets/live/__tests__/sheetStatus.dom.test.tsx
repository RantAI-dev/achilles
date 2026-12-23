// What the screen says about the open sheet, over the real session and the fake room.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as Y from 'yjs';
import { resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { SHEET_SEED } from '../../model/seed';
import { useGridSize } from '../../screen/__tests__/support/mount';
import { ALEX_ID, input, notice, opened, openSheet, settle, status, write } from './sheetHarness';

useGridSize(beforeAll, afterAll);

const clipboard: string[] = [];
const realClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

function takeClipboard(): void {
  clipboard.length = 0;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => void clipboard.push(text) },
  });
}

afterEach(() => {
  if (realClipboard) Object.defineProperty(navigator, 'clipboard', realClipboard);
  else delete (navigator as unknown as Record<string, unknown>).clipboard;
  resetDemo();
});

const button = (name: string) => screen.queryByRole('button', { name });
/** Words of a text document that a notice about a sheet may not use. */
const OF_TEXT = /\btext\b|\bblock\b|deletion/i;

function said(): string | null {
  const words = notice();
  expect(words ?? '').not.toMatch(OF_TEXT);
  return words;
}

describe('the status line of a sheet', () => {
  it('goes from connecting to saved, and says saving while a change waits', async () => {
    const doc = openSheet({ before: (h) => h.room.holdSync() });
    await screen.findByRole('button', { name: 'Editor options' }, { timeout: 8000 });
    await waitFor(() => expect(doc.loads()).toBeGreaterThan(0));
    await doc.settle();
    await waitFor(() => expect(status()).toBe('Connecting…'));
    act(() => doc.h.room.releaseSync());
    await waitFor(() => input());
    await settle(doc, 180);
    expect(status()).toBe('Saved');
    doc.h.room.holdAcks();
    write(1, 1, 'Rent');
    await settle(doc);
    expect(status()).toBe('Saving…');
    act(() => doc.h.room.releaseAcks());
    await settle(doc);
    expect(status()).toBe('Saved');
  }, 20000);

  it('warns of a cut after two seconds', async () => {
    const doc = await opened();
    act(() => doc.h.room.drop());
    await act(() => doc.h.step());
    await screen.findByText('Reconnecting. Not saved yet', {}, { timeout: 3000 });
    await doc.advance(60_000);
    expect(status()).toBe('Saved');
  }, 20000);

  it('says the changes are only in this tab while offline', async () => {
    const doc = await opened();
    act(() => doc.tab.setOnline(false));
    expect(status()).toBe('You are offline. Changes are only in this tab');
  }, 20000);

  it.each([
    ['viewer', 'View only'],
    ['commenter', 'Comment only'],
  ] as const)('tells a %s so', async (role, words) => {
    await opened({ before: (h) => h.room.setRole(ALEX_ID, role) });
    expect(status()).toBe(words);
    expect(said()).toBe(null);
  }, 20000);
});

const restored = () => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, SHEET_SEED);
  return Y.encodeStateAsUpdate(doc);
};

describe('a notice about a sheet', () => {
  it('says that the last change could not be saved, and offers to go on', async () => {
    const doc = await opened();
    doc.h.room.nextUpdate({ refuse: 4400 });
    write(1, 1, 'Rent');
    await settle(doc);
    expect(said()).toBe('Your last change could not be saved.');
    expect(status()).toBe('Read-only');
    expect(button('Continue editing') !== null).toBe(true);
  }, 20000);

  it('says when the person can no longer edit', async () => {
    const doc = await opened();
    act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
    await settle(doc);
    expect(said()).toBe('You can no longer edit this sheet.');
    expect(button('Continue editing') === null).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(said()).toBe(null);
  }, 20000);

  it('says that the sheet is gone', async () => {
    const doc = await opened();
    act(() => doc.h.room.setRole(ALEX_ID, null));
    await doc.advance(60_000);
    expect(said()).toBe('This sheet is no longer available.');
  }, 20000);

  it('asks to sign in when the session has ended', async () => {
    const doc = await opened();
    doc.tab.alive = false;
    act(() => doc.h.room.endSession(ALEX_ID));
    await settle(doc);
    expect(said()).toBe('Your session has ended. Sign in again to keep editing.');
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/login?next=%2Fworkspace');
  }, 20000);

  it('offers another try when the connection was refused', async () => {
    const doc = await opened();
    act(() => doc.h.room.endSession(ALEX_ID));
    await settle(doc);
    expect(said()).toBe('The connection was refused.');
    // The editor's own foot line may offer another try too.
    const bar = screen.getByText('The connection was refused.').parentElement!;
    await userEvent.click(within(bar).getByRole('button', { name: 'Try again' }));
    await settle(doc);
    expect(status()).toBe('Saved');
  }, 20000);

  it('says that somebody restored an earlier version', async () => {
    const doc = await opened();
    act(() => doc.h.room.restore(restored()));
    await doc.advance(60_000);
    expect(said()).toBe('This sheet was restored to an earlier version.');
  }, 20000);

  it('names the limit of documents open live, and copies the waiting cells', async () => {
    takeClipboard();
    const doc = await opened();
    doc.h.room.holdAcks();
    write(2, 1, 'Travel');
    await settle(doc);
    doc.h.room.limit = 'onAuth';
    act(() => doc.h.room.drop());
    await doc.advance(100_000);
    expect(said()).toContain('32 documents are open live');
    expect(status()).toBe('Read-only');
    await userEvent.click(screen.getByRole('button', { name: 'Copy unsaved' }));
    expect(clipboard).toEqual(['Sheet1!A2: Travel']);
  }, 20000);
});

describe('the sync client of a sheet', () => {
  it('says so when it cannot be loaded, and loads on another try', async () => {
    let broken = true;
    const doc = openSheet({
      load: (sessions) => (broken ? Promise.reject(new Error('chunk')) : Promise.resolve(sessions)),
    });
    await screen.findByText('The editor could not be loaded', {}, { timeout: 8000 });
    expect(button('Editor options') !== null).toBe(true);
    broken = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(doc.loads()).toBe(2));
    await settle(doc, 180);
    expect(status()).toBe('Saved');
  }, 20000);
});
