// A change the person cancelled, answered with "that version is gone": they are told, and nothing
// on their screen is taken from under them.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { listFileVersions, setFileVersionPin } from '../../../../api/clients/fileVersions';
import {
  click,
  failure,
  focused,
  is,
  LIST,
  message,
  openPanel,
  PIN,
  press,
  RESTORE,
  row,
  rows,
  setViewport,
  threeVersions,
  type Script,
} from './fileHarness';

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
});

const GONE = 'That version is no longer there. This is the current list.';
const heading = () => screen.getByRole('heading', { level: 3 }).textContent;
const download = () => screen.getByRole('button', { name: 'Download' });
const button = (name: string) => screen.getByRole('button', { name });

/**
 * Holds the write, then answers that the version is gone, as every list read after it does: with
 * that version left out, or as `listed` says.
 */
function goneLate(method: string, ending: RegExp, versionId: string, listed?: Listed) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let gone = false;
  const script: Script = async (req, pass) => {
    if (is(req, method, ending)) {
      await gate;
      gone = true;
      throw failure(404);
    }
    const body = await pass();
    if (!gone || !is(req, 'GET', LIST)) return body;
    const page = body as Page;
    if (listed) return listed(page);
    return { ...page, data: page.data.filter((version) => version.id !== versionId) };
  };
  return { script, release: () => act(async () => release()) };
}

type Page = { data: { id: string }[] };
type Listed = (page: Page) => Page | Promise<Page>;

/** A restore of version 1 that was started and then cancelled; the answer is still to come. */
async function cancelledRestore(listed?: Listed) {
  const w = await threeVersions();
  const [, , first] = (await listFileVersions(w.alex.transport, w.file.id)).data;
  const write = goneLate('POST', RESTORE, first.id, listed);
  const seen = await openPanel(w.alex, w.file.id, write.script);
  await click(await row(1));
  await press('Restore this version');
  await click(button('Restore this version'));
  await click(button('Cancel'));
  return { seen, release: write.release };
}

/** Focus lands on the words for a version that is gone, and stays once its row is read away. */
async function focusOnMessage() {
  const found = await screen.findByText(GONE);
  await waitFor(async () => expect((await rows()).length).toBe(2));
  await waitFor(() => expect(focused() === found).toBe(true));
}

/** The answer is in and the list is read again: what was on the screen is still there. */
async function onlyTold(number: number, left: number) {
  const found = await screen.findByText(GONE);
  expect(found.getAttribute('role')).toBe('alert');
  await waitFor(async () => expect((await rows()).length).toBe(left));
  expect(message().textContent).toBe('');
  expect(heading()).toBe(`Version ${number}`);
  expect(focused() === download()).toBe(true);
}

describe('a version gone while its change was on the way', () => {
  for (const [way, cancel] of [
    ['Cancel', () => click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => userEvent.keyboard('{Escape}')],
  ] as const) {
    it(`is only told after a restore was left with ${way}`, async () => {
      const w = await threeVersions();
      const [, , first] = (await listFileVersions(w.alex.transport, w.file.id)).data;
      const write = goneLate('POST', RESTORE, first.id);
      const seen = await openPanel(w.alex, w.file.id, write.script);
      await click(await row(1));
      await press('Restore this version');
      await click(screen.getByRole('button', { name: 'Restore this version' }));
      screen.getByRole('button', { name: 'Cancel' }).focus();
      await cancel();
      download().focus();
      await write.release();
      await onlyTold(1, 2);
      // A later read, as on focus, says it no second time.
      await seen.reread();
      expect(focused() === download()).toBe(true);
      // Choosing another version lets the gone one go.
      await click(await row(2));
      expect(heading()).toBe('Version 2');
    });
  }

  it('is only told after unpinning was cancelled', async () => {
    const w = await threeVersions(40);
    const [, second] = (await listFileVersions(w.alex.transport, w.file.id)).data;
    await setFileVersionPin(w.alex.transport, w.file.id, second.id, true);
    w.store.nowMs = () => Date.now();
    const write = goneLate('PATCH', PIN, second.id);
    await openPanel(w.alex, w.file.id, write.script);
    await click(await row(2));
    await press('Stop keeping');
    await press('Stop keeping');
    await click(screen.getByRole('button', { name: 'Cancel' }));
    download().focus();
    await write.release();
    // The age rule already took the oldest one, so only the current version is left.
    await onlyTold(2, 1);
  });
});

describe('the preview of a version that was told gone', () => {
  it('offers no change to it and keeps saying it is gone', async () => {
    const { seen, release } = await cancelledRestore();
    download().focus();
    await release();
    await onlyTold(1, 2);
    const sent = seen.requests.length;

    for (const name of ['Restore this version', 'Keep forever']) {
      expect(button(name).getAttribute('aria-disabled')).toBe('true');
      await click(button(name));
    }
    expect(screen.queryByRole('button', { name: 'Cancel' }) === null).toBe(true);
    expect(seen.requests.length).toBe(sent);
    expect(screen.getByText(GONE).getAttribute('role')).toBe('alert');
  });
});

describe('focus on the row of a version that goes', () => {
  it('moves to the message, with the row chosen again beside the preview', async () => {
    const { release } = await cancelledRestore();
    await click(await row(1));
    await release();
    await focusOnMessage();
  });

  it('moves to the message, back on the list of a narrow window', async () => {
    setViewport('medium');
    const { release } = await cancelledRestore();
    await click(button('Back to list'));
    await waitFor(() => expect(focused().textContent!.startsWith('Version 1')).toBe(true));
    await release();
    await focusOnMessage();
  });
});

describe('Back from a version that was told gone', () => {
  /** Narrow, the cancelled restore answered "gone", and Back pressed. */
  async function backFromGone(listed?: Listed) {
    setViewport('medium');
    const { release } = await cancelledRestore(listed);
    download().focus();
    await release();
    await screen.findByText(GONE);
    await press('Back to list');
  }

  const onFirstRow = () =>
    waitFor(async () => {
      expect(focused() === (await rows())[0]).toBe(true);
      expect(document.activeElement === document.body).toBe(false);
    });

  it('lands on the first row, not on the page', async () => {
    await backFromGone();
    await waitFor(async () => expect((await rows()).length).toBe(2));
    await onFirstRow();
  });

  it('lands on the first row while the list is still read again', async () => {
    let answer = () => {};
    const gate = new Promise<void>((resolve) => (answer = resolve));
    await backFromGone(async (page) => {
      await gate;
      return { ...page, data: page.data.slice(0, 2) };
    });
    await onFirstRow();
    await act(async () => answer());
    await waitFor(async () => expect((await rows()).length).toBe(2));
    await onFirstRow();
  });

  it('lands on the message when no row is left', async () => {
    await backFromGone((page) => ({ ...page, data: [] }));
    const found = await screen.findByText(GONE);
    await waitFor(() => expect(focused() === found).toBe(true));
  });
});
