// What the screen says about the open sheet, over the real session and the fake room.
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as Y from 'yjs';
import { resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { SHEET_SEED } from '../../model/seed';
import { writeToken } from '../../model/tokens';
import * as sheetText from '../sheetText';
import { failedSheetText } from './failedSheetText';
import { ALEX_ID, cell, input, notice, opened, openSheet, settle, status, storedCell, write, useSheetBrowser } from './sheetHarness';

useSheetBrowser(beforeAll, afterAll);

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

// hidden: an open dialog takes the screen behind it out of the accessibility tree.
const button = (name: string) => screen.queryByRole('button', { name, hidden: true });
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

const person = (connId: string, userId: string, displayName: string, state: Record<string, unknown> | null = {}) => ({
  connId,
  userId,
  displayName,
  role: 'editor' as const,
  state,
});
const here = () => screen.queryByRole('list', { name: 'Also here' });
const names = () => (here() ? within(here()!).getAllByRole('listitem').map((item) => item.textContent) : []);

describe('who is here', () => {
  async function withPeople(...others: ReturnType<typeof person>[]) {
    const doc = await opened();
    for (const other of others) act(() => doc.h.room.awareness(other));
    await settle(doc);
    return doc;
  }

  it('shows nobody when this person is alone, also with a second window of their own', async () => {
    await withPeople(person('c2', ALEX_ID, 'Alex'));
    expect(here() === null).toBe(true);
  }, 20000);

  it('shows each person once, with a name, and takes away who left', async () => {
    const doc = await withPeople(person('c2', 'u-kim', 'Kim Lee'), person('c3', 'u-kim', 'Kim Lee'), person('c4', 'u-ola', 'Ola'));
    expect(names()).toEqual(['KLKim Lee', 'OOla']);
    act(() => doc.h.room.awareness(person('c2', 'u-kim', 'Kim Lee', null)));
    act(() => doc.h.room.awareness(person('c4', 'u-ola', 'Ola', null)));
    await settle(doc);
    expect(names()).toEqual(['KLKim Lee']);
  }, 20000);

  it('shows five and counts the rest', async () => {
    await withPeople(...Array.from({ length: 8 }, (_, i) => person(`c${i}`, `u${i}`, `Person ${i}`)));
    expect(names().length).toBe(6);
    const rest = within(within(here()!).getAllByRole('listitem').at(-1)!);
    expect(rest.getByText('+3').getAttribute('aria-hidden')).toBe('true');
    expect(rest.getByText('and 3 more people').className).toBe('sr-only');
  }, 20000);

  it('says one more person as one', async () => {
    await withPeople(...Array.from({ length: 6 }, (_, i) => person(`c${i}`, `u${i}`, `Person ${i}`)));
    expect(within(here()!).getByText('and 1 more person')).toBeTruthy();
  }, 20000);

  it('does not read the initials before the name', async () => {
    await withPeople(person('c2', 'u-kim', 'Kim Lee'));
    expect(within(here()!).getByText('KL').closest('[aria-hidden="true"]') !== null).toBe(true);
    expect(within(here()!).getByText('Kim Lee').closest('[aria-hidden="true"]') === null).toBe(true);
  }, 20000);

  it('shows nobody while the connection is down', async () => {
    const doc = await withPeople(person('c2', 'u-kim', 'Kim Lee'));
    doc.h.room.holdSync();
    act(() => doc.h.room.drop(doc.h.room.joined()[0]));
    await doc.advance(30_000);
    expect(here() === null).toBe(true);
  }, 20000);
});

describe('with no calculation and no text functions', () => {
  let made: { mockRestore(): void };
  beforeAll(() => void (made = spyOn(sheetText, 'createSheetText').mockImplementation(failedSheetText)));
  afterAll(() => made.mockRestore());
  const foot = () => within(screen.getByRole('group', { name: 'Status' }));
  const described = (row: number, col: number) => cell(row, col);

  async function withFormula() {
    const doc = await opened({
      fill: (model) => {
        const sheet = model.raw.order[0];
        const view = model.view(sheet);
        const first = writeToken(null, {
          shape: 'cell',
          first: { row: { absolute: false, at: view.rowAt(1)! }, col: { absolute: false, at: view.colAt(1)! } },
        });
        model.actions.setCells(sheet, [
          [1, 1, 41],
          [2, 1, `=${first}+1`],
        ]);
      },
    });
    await waitFor(() => expect(foot().getByText('Formulas are not calculated')).toBeTruthy(), { timeout: 8000 });
    return { doc };
  }

  it('says so in one quiet line', async () => {
    await withFormula();
    expect(screen.queryByText('Could not be calculated') === null).toBe(true);
    expect(screen.queryByText('Formulas cannot be edited now') === null).toBe(true);
    expect(foot().getByText('Formulas are not calculated').closest('.text-destructive') === null).toBe(true);
    expect(foot().getAllByRole('button', { name: 'Try formulas again' }).length).toBe(1);
    // A stopped session offers its own "Try again".
    expect(foot().queryByRole('button', { name: 'Try again' }) === null).toBe(true);
  }, 20000);

  it('shows values as they are and a formula cell by its addresses', async () => {
    await withFormula();
    expect(described(1, 1)).toBe('41');
    expect(described(2, 1)).toBe('=A1+1');
  }, 20000);

  it('takes values and text, and keeps a formula open with the reason', async () => {
    const { doc } = await withFormula();
    write(3, 1, '7');
    write(4, 1, 'Note');
    await settle(doc);
    expect([storedCell(doc, 3, 1), storedCell(doc, 4, 1)]).toEqual([7, 'Note']);
    expect([cell(3, 1), cell(4, 1)]).toEqual(['7', 'Note']);
    write(5, 1, '=1+1');
    await settle(doc);
    expect(storedCell(doc, 5, 1)).toBeUndefined();
    expect(screen.getByText('Formulas cannot be edited now')).toBeTruthy();
  }, 20000);
});
