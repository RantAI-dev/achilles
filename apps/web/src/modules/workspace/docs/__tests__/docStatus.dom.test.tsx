// What the screen says about the open document, over the real session and the fake room.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Editor } from '@tiptap/core';
import * as Y from 'yjs';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { liveStatusText } from '../../../../components/live-status/LiveStatusLine';
import { addParagraph } from '../../../../lib/docSync/__tests__/support/docs';
import { TAG } from '../../../../lib/docSync/__tests__/support/wire';
import type { DocPhase, DocSnapshot } from '../../../../lib/docSync/types';
import { ALEX_ID, resetDemo } from '../../drive/__tests__/demoDriveHarness';
import { LAUNCH_ID, openScreen, type Screen, type Script } from './screenHarness';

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

const root = () => document.querySelector('[data-doc-screen]') as HTMLElement;
// hidden: an open dialog takes the screen behind it out of the accessibility tree.
const status = () => within(root()).getByRole('status', { hidden: true }).textContent;
const notice = () => within(root()).queryByRole('alert', { hidden: true })?.textContent ?? null;
const button = (name: string) => screen.queryByRole('button', { name });

/** The screen with its session joined or waiting, as far as the room allows. */
async function opened(options: Parameters<typeof openScreen>[0] = {}): Promise<Screen> {
  const doc = openScreen(options);
  await screen.findByRole('button', { name: 'Editor options' });
  await waitFor(() => expect(doc.loads()).toBeGreaterThan(0));
  await doc.settle();
  return doc;
}

/** The open session itself, to type where there is no editor yet. */
async function type(doc: Screen, words: string): Promise<void> {
  const held = doc.sessions.open(ALEX_ID, LAUNCH_ID, 'held');
  act(() => addParagraph(held.session.getSnapshot().doc!, words));
  held.release();
}

describe('the status line', () => {
  it('never says Saved unless everything is acknowledged on a live socket', () => {
    const phases: DocPhase[] = ['loading', 'joining', 'draining', 'live', 'reconnecting', 'paused', 'readOnly', 'stopped'];
    for (const phase of phases) {
      for (const online of [true, false]) {
        for (const unsent of [0, 2]) {
          for (const role of [null, 'viewer', 'commenter', 'editor'] as const) {
            for (const long of [true, false]) {
              const snapshot = { phase, online, unsent, role } as DocSnapshot;
              const saved = liveStatusText(snapshot, 'document', long) === 'Saved';
              const may = phase === 'live' && online && unsent === 0 && (role === null || role === 'editor');
              expect(saved).toBe(may);
            }
          }
        }
      }
    }
  });

  it('goes from connecting to saved, and says saving while a change waits', async () => {
    const doc = await opened({ before: (h) => h.room.holdSync() });
    expect(status()).toBe('Connecting…');
    act(() => doc.h.room.releaseSync());
    await doc.settle();
    expect(status()).toBe('Saved');
    doc.h.room.holdAcks();
    await type(doc, 'Budget review on Friday');
    expect(status()).toBe('Saving…');
    act(() => doc.h.room.releaseAcks());
    await doc.settle();
    expect(status()).toBe('Saved');
  }, 20000);

  it('warns of a cut only after two seconds', async () => {
    const doc = await opened();
    act(() => doc.h.room.drop());
    await act(() => doc.h.step());
    expect(status()).toBe('Connecting…');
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
    expect(notice()).toBe(null);
  }, 20000);
});

describe('a role that changes while the document is open', () => {
  /** The file's read answers with the right the test says, and counts its reads. */
  function fileRights() {
    const held = { role: 'viewer' as 'viewer' | 'editor', reads: 0 };
    const script: Script = async (req, pass) => {
      if (req.method !== 'GET' || !req.path.endsWith(`/assets/${LAUNCH_ID}`)) return pass();
      held.reads += 1;
      const asset = (await pass()) as AssetResponse;
      return { ...asset, access: { ...asset.access, role: held.role } };
    };
    return { held, script };
  }

  it('reads the file again once for the header, and keeps the editor', async () => {
    const { held, script } = fileRights();
    const doc = await opened({ script, before: (h) => h.room.setRole(ALEX_ID, 'viewer') });
    await screen.findByText('Read-only', { exact: true });
    const text = root().querySelector('.ProseMirror');
    const reads = held.reads;
    held.role = 'editor';
    act(() => doc.h.room.setRole(ALEX_ID, 'editor'));
    await doc.settle();
    await waitFor(() => expect(screen.queryByText('Read-only', { exact: true }) === null).toBe(true));
    expect(held.reads).toBe(reads + 1);
    expect(root().querySelector('.ProseMirror') === text).toBe(true);

    // A new join with the same role asks nothing.
    act(() => doc.h.room.drop());
    await doc.advance(60_000);
    expect(status()).toBe('Saved');
    expect(held.reads).toBe(reads + 1);
  }, 20000);

  it('tells a reader whose copy stopped updating to reload', async () => {
    const doc = await opened();
    act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
    await doc.settle();
    for (let more = 0; more < 3; more += 1) {
      act(() => doc.h.room.end(doc.h.room.last(), 4403));
      await doc.settle();
    }
    expect(notice()).toBe(
      'You can no longer edit this document, and this copy no longer updates. Reload the page to see the latest version.',
    );
  }, 20000);
});

const restored = () => {
  const doc = new Y.Doc();
  addParagraph(doc, 'The dates we agreed');
  return Y.encodeStateAsUpdate(doc);
};

describe('a notice', () => {
  it('after a refused change offers the text and Continue editing', async () => {
    takeClipboard();
    const doc = await opened();
    doc.h.room.nextUpdate({ refuse: 4400 });
    await type(doc, 'Venue is booked');
    await doc.settle();
    expect(notice()).toBe('Your last change could not be saved.');
    expect(status()).toBe('Read-only');

    const dialog = screen.getByRole('dialog', { name: 'Unsaved text' });
    expect(within(dialog).getByText('Venue is booked')).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'Unsaved text' })).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Copy text' }));
    expect(clipboard).toEqual(['Venue is booked']);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));

    await userEvent.click(screen.getByRole('button', { name: 'Continue editing' }));
    await doc.settle();
    expect(status()).toBe('Saved');
    expect(notice()).toBe(null);
  }, 20000);

  it('after a change that was too complex says why, gives the words back and sends nothing by itself', async () => {
    takeClipboard();
    const doc = await opened();
    const text = () => root().querySelector<HTMLElement>('.ProseMirror')!;
    const updates = () => doc.h.room.connections.flatMap((conn) => conn.framesOf(TAG.update)).length;
    const { editor } = text() as unknown as { editor: Editor };
    doc.h.room.nextUpdate({ refuse: 4413 });
    act(() => void editor.commands.insertContentAt(0, { type: 'paragraph', content: [{ type: 'text', text: 'Venue is booked' }] }));
    await doc.settle();
    expect(updates()).toBe(1);

    expect(notice()).toBe('Your last change was too complex to save. This is the last saved version.');
    expect(status()).toBe('Read-only');
    expect(text().textContent).toContain('Shared plan');
    expect(text().textContent).not.toContain('Venue is booked');
    expect(text().getAttribute('contenteditable')).toBe('false');
    const dialog = screen.getByRole('dialog', { name: 'Unsaved text' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Copy text' }));
    expect(clipboard).toEqual(['Venue is booked']);

    const sockets = doc.tab.sockets.length;
    await doc.advance(10 * 60_000);
    expect(doc.tab.sockets.length).toBe(sockets);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Continue editing' }));
    await doc.settle();
    expect(status()).toBe('Saved');
    expect(updates()).toBe(1);
    expect(text().textContent).not.toContain('Venue is booked');
  }, 20000);

  it('says when the person can no longer edit, and offers no way back in', async () => {
    const doc = await opened();
    act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
    await doc.settle();
    expect(notice()).toBe('You can no longer edit this document.');
    expect(button('Continue editing') === null).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(notice()).toBe(null);
  }, 20000);

  it('says the document is gone and keeps the unsaved text', async () => {
    const doc = await opened();
    doc.h.room.holdAcks();
    doc.h.room.nextUpdate('dropBeforeCommit');
    await type(doc, 'Only here');
    act(() => doc.h.room.setRole(ALEX_ID, null));
    await doc.advance(60_000);
    expect(notice()).toBe('This document is no longer available.');
    expect(within(screen.getByRole('dialog', { name: 'Unsaved text' })).getByText('Only here')).toBeTruthy();
  }, 20000);

  it('asks to sign in when the session has ended, with a link there', async () => {
    const doc = await opened();
    doc.tab.alive = false;
    act(() => doc.h.room.endSession(ALEX_ID));
    await doc.settle();
    expect(notice()).toBe('Your session has ended. Sign in again to keep editing.');
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/login?next=%2Fworkspace');
    expect(button('Try again') !== null).toBe(true);
  }, 20000);

  it('offers another try when the connection was refused', async () => {
    const doc = await opened();
    act(() => doc.h.room.endSession(ALEX_ID));
    await doc.settle();
    expect(notice()).toBe('The connection was refused.');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await doc.settle();
    expect(status()).toBe('Saved');
    expect(notice()).toBe(null);
  }, 20000);

  it('says somebody restored an earlier version', async () => {
    const doc = await opened();
    act(() => doc.h.room.restore(restored()));
    await doc.advance(60_000);
    expect(notice()).toBe('This document was restored to an earlier version.');
  }, 20000);

  it('names the limit of documents open live', async () => {
    const doc = await opened({ before: (h) => void (h.room.limit = 'onAuth') });
    await doc.advance(3_000);
    expect(notice()).toBe(
      'Live editing is paused because 32 documents are open live. It starts again when you close one.',
    );
    expect(status()).toBe('Read-only');
  }, 20000);

  it('keeps the unsent text within reach while the document is paused', async () => {
    takeClipboard();
    const doc = await opened();
    doc.h.room.nextUpdate('dropBeforeCommit');
    doc.h.room.limit = 'onAuth';
    await type(doc, 'Waiting for a place');
    await doc.advance(100_000);
    expect(status()).toBe('Read-only');
    await userEvent.click(screen.getByRole('button', { name: 'Copy unsaved text' }));
    expect(clipboard).toEqual(['Waiting for a place']);
    expect(screen.getByText('Copied')).toBeTruthy();
  }, 20000);
});

describe('the sync client', () => {
  it('says so when it cannot be loaded, and loads on another try', async () => {
    let broken = true;
    const doc = openScreen({
      load: (sessions) => (broken ? Promise.reject(new Error('chunk')) : Promise.resolve(sessions)),
    });
    await screen.findByText('The editor could not be loaded');
    expect(button('Editor options') !== null).toBe(true);
    broken = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(doc.loads()).toBe(2));
    await doc.settle();
    expect(status()).toBe('Saved');
  }, 20000);

  it('lets the socket go when the screen goes away', async () => {
    const doc = await opened();
    expect(doc.h.room.live().length).toBe(1);
    await userEvent.click(screen.getByRole('button', { name: 'Editor options' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Use the old screen' }));
    await doc.advance(1_000);
    expect(doc.h.room.live().length).toBe(0);
  }, 20000);
});
