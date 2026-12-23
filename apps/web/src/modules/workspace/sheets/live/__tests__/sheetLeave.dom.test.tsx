// Leaving the screen with a cell still open: it is written, or what was typed stays within reach.
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { JORDAN_ID, openWorkspaceAsset, resetDemo, switchToUser } from '../../../drive/__tests__/demoDriveHarness';
import { LAUNCH_ID, type Screen } from '../../../docs/__tests__/screenHarness';
import { isSheetEditorOn } from '../../../docs/liveEditor';
import { at } from '../../screen/__tests__/support/mount';
import * as sheetText from '../sheetText';
import { failedSheetText } from './failedSheetText';
import { ALEX_ID, click, input, key, opened, root, settle, storedCell, type, useSheetBrowser, write } from './sheetHarness';

useSheetBrowser(beforeAll, afterAll);
// `=1+1` stands here for a formula that cannot be written.
let made: { mockRestore(): void };
beforeAll(() => void (made = spyOn(sheetText, 'createSheetText').mockImplementation(failedSheetText)));
afterAll(() => made.mockRestore());

const clipboard: string[] = [];
const realClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
afterEach(() => {
  if (realClipboard) Object.defineProperty(navigator, 'clipboard', realClipboard);
  else delete (navigator as unknown as Record<string, unknown>).clipboard;
  resetDemo();
});

/** The messages of the whole app, which stay when a screen goes. */
const messages = () => Array.from(document.querySelectorAll('[data-sonner-toast]'), (toast) => toast.textContent ?? '');
const offered = () => screen.queryByRole('region', { name: 'Notices' });
const gone = () => waitFor(() => expect(root() === null).toBe(true));

/** B2 open with `value` typed and no Enter. */
async function half(value: string): Promise<Screen> {
  const doc = await opened();
  click(2, 2);
  type(value);
  return doc;
}

async function oldScreen() {
  await userEvent.click(screen.getByRole('button', { name: 'Editor options' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Use the old screen' }));
}
const back = () =>
  act(() => {
    window.history.pushState(null, '', '/tasks');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
const anotherFile = () => act(() => openWorkspaceAsset!(LAUNCH_ID));
const hidePage = () => act(() => void window.dispatchEvent(new Event('pagehide')));

async function lowerRight(doc: Screen) {
  act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
  await settle(doc, 180);
}

/** How often a cell of the room's sheets is written from now on. */
function cellWrites(doc: Screen): () => number {
  let count = 0;
  doc.h.room.doc.getMap('sheets').observeDeep((events) => {
    count += events.filter((event) => event.path.at(-1) === 'cells').length;
  });
  return () => count;
}

const LEAVING = [
  ['the old screen is chosen', async () => void (await oldScreen())],
  ['the person goes back', async () => back()],
  ['another file is opened', async () => anotherFile()],
] as const;

describe.each(LEAVING)('when %s', (_how, leave) => {
  it('writes the open cell, once', async () => {
    const doc = await half('Travel');
    const written = cellWrites(doc);
    await leave();
    await gone();
    await settle(doc);
    expect(storedCell(doc, 2, 2)).toBe('Travel');
    expect(written()).toBe(1);
    expect(messages()).toEqual([]);
  }, 20000);

  it('hands the text on when the right was lost meanwhile', async () => {
    const doc = await half('Travel');
    await lowerRight(doc);
    expect(within(offered()!).getByText('Travel')).toBeTruthy();
    await leave();
    await gone();
    await waitFor(() => expect(messages().join()).toContain('Travel'));
    expect(messages().join()).toContain('Your edit was not saved: you can no longer edit.');
    expect(messages().length).toBe(1);
    expect(storedCell(doc, 2, 2)).toBeUndefined();
  }, 20000);

  it('writes nothing after Escape', async () => {
    const doc = await half('Travel');
    key('Escape');
    await leave();
    await gone();
    await settle(doc);
    expect(storedCell(doc, 2, 2)).toBeUndefined();
    expect(messages()).toEqual([]);
  }, 20000);
});

describe('the old screen, chosen over a cell that cannot be written', () => {
  it.each([
    ['a formula while there are no text functions', '=1+1', 'Formulas cannot be edited now'],
    ['a value the sheet refuses', 'x'.repeat(40_000), 'This text is too long for one cell'],
  ])('stays for %s, with the reason at the cell', async (_what, value, reason) => {
    const doc = await half(value);
    await oldScreen();
    await settle(doc);
    expect(root() !== null).toBe(true);
    expect(isSheetEditorOn()).toBe(true);
    expect(within(root()).getByRole('alert').textContent).toBe(reason);
    expect(input().value).toBe(value);
    await waitFor(() => expect(document.activeElement === input()).toBe(true));
    expect(messages()).toEqual([]);
    expect(storedCell(doc, 2, 2)).toBeUndefined();
  }, 20000);
});

describe.each(LEAVING.slice(1))('a cell that cannot be written, when %s', (_how, leave) => {
  it.each([
    ['a formula while there are no text functions', '=1+1', 'formulas cannot be edited now'],
    ['a value the sheet refuses', 'x'.repeat(40_000), 'this text is too long for one cell'],
  ])('keeps the text of %s to copy', async (_what, value, reason) => {
    const doc = await half(value);
    await leave();
    await gone();
    await waitFor(() => expect(messages().join()).toContain(`Your edit was not saved: ${reason}.`));
    expect(messages().length).toBe(1);
    expect(messages()[0]).toContain(value);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void clipboard.push(text) },
    });
    clipboard.length = 0;
    fireEvent.click(screen.getByRole('button', { name: 'Copy text' }));
    await waitFor(() => expect(clipboard).toEqual([value]));
    await settle(doc);
    expect(storedCell(doc, 2, 2)).toBeUndefined();
  }, 20000);
});

describe('a text under an input method', () => {
  const composing = async () => {
    const doc = await opened();
    click(2, 2);
    fireEvent.compositionStart(input());
    fireEvent.input(input(), { target: { value: 'にほ' } });
    return doc;
  };

  it('is not written when the screen goes, but kept to copy', async () => {
    const doc = await composing();
    back();
    await gone();
    await waitFor(() => expect(messages().join()).toContain('にほ'));
    await settle(doc);
    expect(storedCell(doc, 2, 2)).toBeUndefined();
  }, 20000);

  it('is written on pagehide only once it has ended', async () => {
    const doc = await composing();
    hidePage();
    await settle(doc);
    expect(storedCell(doc, 2, 2)).toBeUndefined();
    act(() => void fireEvent.compositionEnd(input()));
    await settle(doc);
    expect(storedCell(doc, 2, 2)).toBe('にほ');
  }, 20000);
});

describe('the tab being hidden for good', () => {
  const kept = (doc: Screen) => JSON.stringify(doc.tab.store.list(ALEX_ID));

  it('writes the open cell into what the tab keeps unsent', async () => {
    const doc = await half('Travel');
    doc.h.room.holdAcks();
    hidePage();
    // A browser says after `pagehide` that the page is hidden.
    act(() => doc.tab.setVisible(false));
    expect(kept(doc)).toContain('Sheet1!B2: Travel');
  }, 20000);

  it('also keeps it when the tab was hidden before, which is not said twice', async () => {
    const doc = await half('Travel');
    doc.h.room.holdAcks();
    act(() => doc.tab.setVisible(false));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    // As the browser's deps do, the session hears of the page through this event.
    const heard = () => doc.tab.setVisible(false);
    document.addEventListener('visibilitychange', heard);
    try {
      hidePage();
      expect(kept(doc)).toContain('Sheet1!B2: Travel');
    } finally {
      document.removeEventListener('visibilitychange', heard);
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
  }, 20000);

  it('keeps it too when the page goes away while it still counts as visible', async () => {
    const doc = await half('Travel');
    doc.h.room.holdAcks();
    hidePage();
    expect(kept(doc)).toContain('Sheet1!B2: Travel');
  }, 20000);

  it('keeps then a cell written just before, which the session had yet to store', async () => {
    const doc = await opened();
    doc.h.room.holdAcks();
    write(2, 2, 'Travel');
    hidePage();
    expect(kept(doc)).toContain('Sheet1!B2: Travel');
  }, 20000);

  it('writes it once, also when the screen goes afterwards', async () => {
    const doc = await half('Travel');
    const written = cellWrites(doc);
    hidePage();
    back();
    await gone();
    await settle(doc);
    expect(written()).toBe(1);
    expect(messages()).toEqual([]);
  }, 20000);

  it('leaves a cell that cannot be written open, for a page that comes back', async () => {
    const doc = await half('=1+1');
    hidePage();
    await settle(doc);
    expect(input().value).toBe('=1+1');
    expect(within(root()).getByRole('alert').textContent).toBe('Formulas cannot be edited now');
    expect(storedCell(doc, 2, 2)).toBeUndefined();
    expect(messages()).toEqual([]);
  }, 20000);

  it('writes nothing once the right is lost, and keeps the offer on the screen', async () => {
    const doc = await half('Travel');
    await lowerRight(doc);
    hidePage();
    await settle(doc);
    expect(within(offered()!).getByText('Travel')).toBeTruthy();
    expect(storedCell(doc, 2, 2)).toBeUndefined();
    expect(messages()).toEqual([]);
  }, 20000);
});

describe('a half-filled field when the screen goes', () => {
  it('keeps a new sheet name to copy, and does not rename', async () => {
    const doc = await opened();
    fireEvent.doubleClick(within(root()).getByRole('tab', { name: 'Sheet1' }));
    fireEvent.change(within(root()).getByRole('textbox', { name: 'Sheet name' }), { target: { value: 'Spending' } });
    const written = cellWrites(doc);
    back();
    await gone();
    await waitFor(() => expect(messages().join()).toContain('The new name was not saved: the screen was closed.'));
    expect(messages().join()).toContain('Spending');
    await settle(doc);
    expect(written()).toBe(0);
  }, 20000);

  it('keeps a new row height to copy', async () => {
    const doc = await opened();
    fireEvent.contextMenu(input().parentElement as HTMLElement, { clientX: 10, clientY: at(1, 1).clientY });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Resize row…' }));
    fireEvent.change(await screen.findByRole('spinbutton', { name: 'Height in pixels' }), { target: { value: '200' } });
    back();
    await gone();
    await waitFor(() => expect(messages().join()).toContain('The new size was not saved: the screen was closed.'));
    expect(messages().join()).toContain('200');
    await settle(doc);
  }, 20000);
});

describe('somebody else at this browser', () => {
  it('is not shown what was typed before', async () => {
    const doc = await half('=1+1');
    act(() => switchToUser!(JORDAN_ID));
    await settle(doc, 180);
    expect(messages().join()).not.toContain('=1+1');
  }, 20000);
});
