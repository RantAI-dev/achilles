// Who may write comes from the document socket, also while the sheet is open.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { PHONE_QUERY } from '../../../../../lib/phone';
import { resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { ALEX_ID, bar, cell, click, input, opened, root, settle, status, storedCell, type, write, useSheetBrowser } from './sheetHarness';

useSheetBrowser(beforeAll, afterAll);
afterEach(() => resetDemo());

const button = (name: string) => screen.queryByRole('button', { name });
/** The editor's own notices, where what was typed is offered. */
const offered = () => screen.queryByRole('region', { name: 'Notices' });

describe('a reader', () => {
  it.each([
    ['viewer', 'View only'],
    ['commenter', 'Comment only'],
  ] as const)('a %s gets the reading screen', async (role, words) => {
    const doc = await opened({
      before: (h) => h.room.setRole(ALEX_ID, role),
      fill: (model) => void model.actions.setCells(model.raw.order[0], [[1, 1, 'Rent']]),
    });
    expect(status()).toBe(words);
    expect(cell(1, 1)).toBe('Rent');
    for (const name of ['Add sheet', 'Undo', 'Redo', 'Sheet options', 'Continue editing']) {
      expect(button(name) === null).toBe(true);
    }
    expect(bar().readOnly).toBe(true);
    write(1, 1, 'Changed');
    fireEvent.doubleClick(input().parentElement as HTMLElement, { clientX: 80, clientY: 34 });
    await settle(doc);
    expect(storedCell(doc, 1, 1)).toBe('Rent');
  }, 20000);
});

describe('a right that goes away while a cell is open', () => {
  const half = async () => {
    const doc = await opened();
    click(2, 2);
    type('Half typed');
    return doc;
  };

  // What a waiting sort, among others, leaves to the screen to say.
  it('says that the sheet is now view only', async () => {
    const doc = await opened();
    act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
    await settle(doc, 180);
    expect(status()).toBe('View only');
  }, 20000);

  it('gives the typed text back when the person may only read', async () => {
    const doc = await half();
    act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
    await settle(doc, 180);
    expect(offered()!.textContent).toContain('Your edit was not saved: you can no longer edit.');
    expect(within(offered()!).getByText('Half typed')).toBeTruthy();
    expect(bar().readOnly).toBe(true);
    expect(storedCell(doc, 2, 2)).toBeUndefined();
  }, 20000);

  it('gives it back when access is taken away, and shows the sheet no more', async () => {
    const doc = await half();
    act(() => doc.h.room.setRole(ALEX_ID, null));
    await doc.advance(60_000);
    expect(screen.getByText('This sheet is no longer available.')).toBeTruthy();
    expect(within(offered()!).getByText('Half typed')).toBeTruthy();
    expect(root().querySelector('[role="grid"]') === null).toBe(true);
    expect(screen.queryByText(/Loading sheet/) === null).toBe(true);
  }, 20000);

  it('gives it back when the session has ended', async () => {
    const doc = await half();
    doc.tab.alive = false;
    act(() => doc.h.room.endSession(ALEX_ID));
    await settle(doc);
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy();
    expect(within(offered()!).getByText('Half typed')).toBeTruthy();
    expect(status()).toBe('Read-only');
  }, 20000);
});

describe('a phone', () => {
  it('gets the reading screen, also for an editor', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === PHONE_QUERY,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      const doc = await opened({ fill: (model) => void model.actions.setCells(model.raw.order[0], [[1, 1, 'Rent']]) });
      expect(cell(1, 1)).toBe('Rent');
      expect(status()).toBe('Saved');
      // The mark under which the shell keeps a screen's foot clear of its floating tab bar.
      expect(root().hasAttribute('data-phone-footer')).toBe(true);
      for (const name of ['Add sheet', 'Undo', 'Sheet options']) expect(button(name) === null).toBe(true);
      expect(bar().readOnly).toBe(true);
      expect(button('Editor options') !== null).toBe(true);
      write(1, 1, 'Changed');
      await settle(doc);
      expect(storedCell(doc, 1, 1)).toBe('Rent');
    } finally {
      window.matchMedia = original;
    }
  }, 20000);
});
