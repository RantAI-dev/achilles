// Leaving while a large change is still being written, with a typed cell that waits for it.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { openWorkspaceAsset, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { LAUNCH_ID, type Screen } from '../../../docs/__tests__/screenHarness';
import { data } from '../../paste/__tests__/support';
import { ALEX_ID, click, input, key, opened, root, settle, stored, storedCell, type, useSheetBrowser } from './sheetHarness';

useSheetBrowser(beforeAll, afterAll);
afterEach(() => resetDemo());

const ROWS = 900;
const COLS = 10;
const TABLE = Array.from({ length: ROWS }, (_, row) => Array.from({ length: COLS }, (_, col) => row * COLS + col).join('\t')).join('\n');

const messages = () => Array.from(document.querySelectorAll('[data-sonner-toast]'), (toast) => toast.textContent ?? '');
const notices = () => root().querySelector('section[aria-label="Notices"]')?.textContent ?? '';
const written = (doc: Screen) => stored(doc, (model) => model.raw.sheets.get(model.raw.order[0])!.cells.size);
const gone = () => waitFor(() => expect(root() === null).toBe(true));

/** Whether the browser would ask before the tab closes or reloads. */
function asks(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

/** Nothing here may wait after the paste, or the write would go on. */
function paste(): void {
  click(1, 1);
  fireEvent.paste(input(), { clipboardData: data({ 'text/plain': TABLE }) });
}

function typeMeanwhile(): void {
  click(1, COLS + 2);
  type('later');
  key('Enter');
}

const LEAVING = [
  ['the person goes back', () => act(() => (window.history.pushState(null, '', '/tasks'), void window.dispatchEvent(new PopStateEvent('popstate'))))],
  ['another file is opened', () => act(() => openWorkspaceAsset!(LAUNCH_ID))],
] as const;

describe.each(LEAVING)('when %s while a large paste is written', (_how, leave) => {
  it('says that only a part was written, and hands back the text that waited', async () => {
    const doc = await opened();
    paste();
    typeMeanwhile();
    leave();
    await gone();
    await waitFor(() => expect(messages().join()).toContain('Only a part was done: the screen was closed.'));
    expect(messages().join()).toContain('Your edit was not saved: the screen was closed.later');
    await settle(doc, 180);
    expect(written(doc)).toBeLessThan(ROWS * COLS);
    expect(storedCell(doc, 1, COLS + 2)).toBeUndefined();
  }, 30000);

  it('says it also when nothing was typed, with nothing to copy', async () => {
    await opened();
    paste();
    leave();
    await gone();
    await waitFor(() => expect(messages()).toEqual(['Only a part was done: the screen was closed.']));
    expect(screen.queryByRole('button', { name: 'Copy text' }) === null).toBe(true);
  }, 30000);
});

describe('the tab closed or reloaded', () => {
  it('asks only while a large paste is written', async () => {
    const doc = await opened();
    expect(asks()).toBe(false);
    paste();
    typeMeanwhile();
    expect(asks()).toBe(true);
    await waitFor(() => expect(asks()).toBe(false), { timeout: 20000 });
    // The session sends a large change at its own pace.
    await act(() => doc.h.advance(60_000));
    await settle(doc, 180);
    expect(written(doc)).toBe(ROWS * COLS);
    // The text that waited is still in its cell, and can be written now.
    expect(input().value).toBe('later');
    expect(asks()).toBe(false);
  }, 30000);

  it('stops asking once the screen is gone', async () => {
    await opened();
    paste();
    act(() => openWorkspaceAsset!(LAUNCH_ID));
    await gone();
    expect(asks()).toBe(false);
  }, 30000);
});

describe('the right to edit lost while a large paste is written', () => {
  it('says both on the screen, and asks no more', async () => {
    const doc = await opened();
    paste();
    typeMeanwhile();
    act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
    await settle(doc, 180);
    expect(notices()).toContain('Your edit was not saved: you can no longer edit.later');
    expect(notices()).toContain('Only a part was done: you can no longer edit.');
    expect(asks()).toBe(false);
  }, 30000);
});
