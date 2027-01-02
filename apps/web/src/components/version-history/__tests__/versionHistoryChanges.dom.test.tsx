// When the document changed underneath the panel (plan rules P10 to P13).
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../api/demoRuntime';
import {
  click,
  demoName,
  demoVersions,
  failure,
  focused,
  held,
  is,
  LAUNCH_ID,
  LIST,
  list,
  mountPanel,
  press,
  RESTORE,
  row,
  rows,
  setViewport,
  settle,
  STATE,
  VERSION,
  type Mounted,
  type Script,
} from './panelHarness';

const originalMatchMedia = window.matchMedia;
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(() => {
  document.head.appendChild(noMotion);
  setViewport('wide');
});
afterEach(() => {
  noMotion.remove();
  window.matchMedia = originalMatchMedia;
  demoRuntime!.fetch.reset();
});

const GONE = 'That version is no longer there. This is the current list.';
const DOCUMENT_GONE = 'This document is not available any more.';
const REFUSED = 'Only editors can see the version history.';
const CONFLICT = 'Someone else restored a version a moment ago. Check the list before you restore.';
const CHANGED = 'This document changed while restoring. Check the current list.';
const NOT_CHANGED = 'The document has not changed so far. Open the history again and look before you retry.';
const MAYBE_UNSAVED = 'This may not have been saved. Check the list before you try again.';
const NOT_LOADED = 'This version could not be loaded.';

const alert = async () => (await screen.findByRole('alert')).textContent;
const noAlert = () => expect(screen.queryByRole('alert') === null).toBe(true);
const listReads = (seen: Mounted) => seen.requests.filter((req) => is(req, 'GET', LIST)).length;
const current = async (text: string) => (await row(text)).getAttribute('aria-current');

/** Fails the first matching request without letting it reach the demo. */
function refuseOnce(method: string, ending: RegExp, status: number): Script {
  let done = false;
  return (req, pass) => {
    if (!done && is(req, method, ending)) {
      done = true;
      return Promise.reject(failure(status));
    }
    return pass();
  };
}

async function askRestore(version = 'Dates agreed'): Promise<void> {
  await click(await row(version));
  await press('Restore this version');
  await press('Restore this version');
}

async function rename(version = 'Dates agreed', name = 'Renamed'): Promise<void> {
  await click(await row(version));
  await press('Rename version');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: name } });
  await press('Save');
}

describe('a version that is gone', () => {
  const gone: [string, Script, () => Promise<void>][] = [
    ['preview', (req, pass) => (is(req, 'GET', STATE) ? Promise.reject(failure(404)) : pass()), async () => {}],
    ['rename', refuseOnce('PATCH', VERSION, 404), () => rename()],
    ['restore', refuseOnce('POST', RESTORE, 404), () => askRestore()],
  ];

  it.each(gone)('%s: clears the choice, says so and reads the list again', async (kind, script, act) => {
    setViewport('medium');
    const seen = mountPanel(LAUNCH_ID, script);
    await rows();
    const before = listReads(seen);
    if (kind === 'preview') await click(await row('Dates agreed'));
    await act();
    expect(await alert()).toBe(GONE);
    await waitFor(() => expect(listReads(seen)).toBeGreaterThan(before));
    expect(await current('Dates agreed')).toBe(null);
    expect(focused() === screen.getByRole('alert')).toBe(true);
  });

  it('says the document is not available when the list is gone too', async () => {
    let dead = false;
    const seen = mountPanel(LAUNCH_ID, (req, pass) => (dead ? Promise.reject(failure(404)) : pass()));
    await rows();
    await settle();
    dead = true;
    await click(await row('Dates agreed'));
    expect(await screen.findByText(DOCUMENT_GONE)).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Versions' }) === null).toBe(true);
    await press('Close');
    expect(seen.openChanges).toEqual([false]);
  });
});

describe('a late answer about a version no longer chosen', () => {
  const late: [string, string, RegExp, () => Promise<void>][] = [
    ['preview', 'GET', STATE, async () => click(await row('Dates agreed'))],
    ['rename', 'PATCH', VERSION, () => rename()],
    ['restore', 'POST', RESTORE, () => askRestore()],
  ];

  it.each(late)('%s: a 404 for row A after row B was chosen changes nothing', async (_kind, method, ending, act) => {
    const answer = held();
    // The newest row is chosen on opening, so its own preview read is not the slow one.
    const newest = (await demoVersions())[0].id;
    let slow = true;
    mountPanel(LAUNCH_ID, async (req, pass) => {
      if (slow && is(req, method, ending) && !req.path.includes(newest)) {
        slow = false;
        await answer.gate;
        throw failure(404);
      }
      return pass();
    });
    await rows();
    await act();
    await click(await row('Reviewed in leadership'));
    await answer.release();
    await settle();
    noAlert();
    expect(await current('Reviewed in leadership')).toBe('true');
    expect(screen.queryByRole('textbox') === null).toBe(true);
  });
});

describe('a person who is no longer an editor', () => {
  const refusals: [string, Script, () => Promise<void>][] = [
    ['list', (req, pass) => (is(req, 'GET', LIST) ? Promise.reject(failure(403)) : pass()), async () => {}],
    ['preview', (req, pass) => (is(req, 'GET', STATE) ? Promise.reject(failure(403)) : pass()), async () => {}],
    ['rename', refuseOnce('PATCH', VERSION, 403), () => rename()],
    ['restore', refuseOnce('POST', RESTORE, 403), () => askRestore()],
  ];

  it.each(refusals)('%s: says only editors can see the history, with Close', async (_kind, script, act) => {
    const seen = mountPanel(LAUNCH_ID, script);
    await act();
    expect(await screen.findByText(REFUSED)).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Versions' }) === null).toBe(true);
    await waitFor(() => expect(seen.refusals.length).toBe(1));
    await press('Close');
    expect(seen.openChanges).toEqual([false]);
  });
});

describe('Cancel while a restore is on its way', () => {
  it('gives focus to a button that can hold it, which asks for nothing until the answer', async () => {
    const answer = held();
    const seen = mountPanel(LAUNCH_ID, async (req, pass) => {
      if (is(req, 'POST', RESTORE)) await answer.gate;
      return pass();
    });
    await askRestore();
    await click(screen.getByRole('button', { name: 'Cancel' }));

    const restore = screen.getByRole('button', { name: 'Restore this version' });
    await waitFor(() => expect(focused() === restore).toBe(true));
    // A browser gives no focus to a `disabled` button, which this DOM does.
    expect(restore.hasAttribute('disabled')).toBe(false);
    expect(restore.getAttribute('aria-disabled')).toBe('true');
    await click(restore);
    expect(screen.queryByRole('button', { name: 'Cancel' }) === null).toBe(true);

    await answer.release();
    await settle();
    expect(seen.requests.filter((req) => is(req, 'POST', RESTORE)).length).toBe(1);
  });
});

describe('a restore that conflicts', () => {
  it('says someone else restored, reads the list again, closes the question and sends nothing more', async () => {
    const seen = mountPanel(LAUNCH_ID, refuseOnce('POST', RESTORE, 409));
    await rows();
    await click(await row('Dates agreed'));
    const before = listReads(seen);
    await press('Restore this version');
    await press('Restore this version');
    expect(await alert()).toBe(CONFLICT);
    await waitFor(() => expect(listReads(seen)).toBeGreaterThan(before));
    await settle();
    expect(screen.queryByText('The text people see now is kept as a version.') === null).toBe(true);
    expect(seen.requests.filter((req) => is(req, 'POST', RESTORE)).length).toBe(1);
    expect(focused() === screen.getByRole('alert')).toBe(true);
  });
});

describe('a restore that may have landed', () => {
  it.each([503, 0])('%i after it did: says the document changed', async (status) => {
    // The restore lands behind the answer: the script says so by the generation and the
    // current row the list then reads, instead of letting the request reach the demo door.
    let landed = false;
    mountPanel(LAUNCH_ID, async (req, pass) => {
      if (is(req, 'POST', RESTORE)) {
        landed = true;
        throw failure(status);
      }
      const done = await pass();
      if (landed && is(req, 'GET', LIST)) {
        const page = done as { data: { name: string | null; isCurrent: boolean }[]; generation: number };
        page.generation += 1;
        page.data = page.data.map((row) => ({ ...row, isCurrent: row.name?.startsWith('Dates agreed') ?? false }));
      }
      return done;
    });
    await rows();
    await askRestore();
    expect(await alert()).toBe(CHANGED);
    expect(focused() === screen.getByRole('alert')).toBe(true);
    await waitFor(async () => expect((await row('Dates agreed')).textContent).toContain('Current'));
  });

  it.each([503, 0])('%i before it did: says it has not changed so far, after reading the list', async (status) => {
    const seen = mountPanel(LAUNCH_ID, refuseOnce('POST', RESTORE, status));
    await rows();
    await click(await row('Dates agreed'));
    const before = listReads(seen);
    await press('Restore this version');
    await press('Restore this version');
    expect(await alert()).toBe(NOT_CHANGED);
    expect(listReads(seen)).toBeGreaterThan(before);
  });
});

describe('a name that may not have been saved', () => {
  it.each([503, 0])('%i on naming keeps the typed name and reads the list', async (status) => {
    const seen = mountPanel(LAUNCH_ID, refuseOnce('POST', LIST, status));
    await list();
    const before = listReads(seen);
    await press('Name current version');
    await userEvent.type(screen.getByRole('textbox'), 'Sent to sales');
    await press('Save');
    expect(await alert()).toBe(MAYBE_UNSAVED);
    await waitFor(() => expect(listReads(seen)).toBeGreaterThan(before));
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Sent to sales');
    await press('Save');
    await row('Sent to sales');
    noAlert();
  });
});

describe('a preview that does not load', () => {
  it('offers Try again after 503 or no network', async () => {
    setViewport('medium');
    await demoName('Kept for the test');
    mountPanel(LAUNCH_ID, refuseOnce('GET', STATE, 503));
    await click(await row('Dates agreed'));
    expect(await screen.findByText(NOT_LOADED)).toBeTruthy();
    await press('Try again');
    expect(await screen.findByTestId('preview')).toBeTruthy();
    expect(screen.queryByText(NOT_LOADED) === null).toBe(true);
  });
});
