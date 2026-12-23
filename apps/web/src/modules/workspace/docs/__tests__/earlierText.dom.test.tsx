// A document with text of an earlier page says so above the text, and only ever shows or drops it.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PmNode } from '../../../../lib/docCodec';
import { addParagraph, linesOf } from '../../../../lib/docSync/__tests__/support/docs';
import { createDocSessions } from '../../../../lib/docSync/sessions';
import { createUnsentTextStore } from '../../../../lib/docSync/unsentText';
import {
  ALEX_ID,
  openWorkspaceAsset,
  PERSONAL_SCRATCHPAD_ID,
  resetDemo,
} from '../../drive/__tests__/demoDriveHarness';
import { LAUNCH_ID, openScreen, type Screen, type ScreenOptions, TITLE } from './screenHarness';

const clipboard: string[] = [];
const realClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

afterEach(() => {
  if (realClipboard) Object.defineProperty(navigator, 'clipboard', realClipboard);
  else delete (navigator as unknown as Record<string, unknown>).clipboard;
  sessionStorage.clear();
  resetDemo();
});

const FIRST = Date.parse('2026-12-20T09:30:00.000Z');
const SECOND = Date.parse('2026-12-21T16:05:00.000Z');
const when = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const paragraph = (text: string): PmNode => ({ type: 'paragraph', content: [{ type: 'text', text }] });

function leftBehind(page: string, savedAt: number, blocks: unknown[], assetId = LAUNCH_ID) {
  createUnsentTextStore(sessionStorage, page).save({
    userId: ALEX_ID,
    assetId,
    title: TITLE,
    blocks: blocks as PmNode[],
    savedAt,
  });
}

const stored = () => createUnsentTextStore(sessionStorage).list(ALEX_ID);
const root = () => document.querySelector('[data-doc-screen]') as HTMLElement;
const editor = () => root().querySelector<HTMLElement>('.ProseMirror')!;
const banner = () =>
  within(root())
    .queryAllByRole('alert', { hidden: true })
    .find((alert) => alert.textContent!.endsWith('was not saved.'))?.parentElement ?? null;
const press = (within_: HTMLElement, name: string) => userEvent.click(within(within_).getByRole('button', { name }));
const recovery = () => screen.queryByRole('dialog', { name: 'Unsaved text' });
const confirm = () => screen.queryByRole('dialog', { name: 'Discard unsaved text?' });

async function opened(options: ScreenOptions = {}): Promise<Screen> {
  const doc = openScreen(options);
  await screen.findByRole('button', { name: 'Editor options' });
  await waitFor(() => expect(doc.loads()).toBeGreaterThan(0));
  await doc.settle();
  return doc;
}

describe('the banner of an earlier page', () => {
  it('stands above the text, shows it with Copy text, and keeps it', async () => {
    leftBehind('one', FIRST, [paragraph('Book the room')]);
    const doc = await opened();
    const bar = banner()!;
    expect(bar.textContent).toContain(`Text from ${when(FIRST)} was not saved.`);
    expect(Boolean(bar.compareDocumentPosition(editor()) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    await press(bar, 'Show');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void clipboard.push(text) },
    });
    const dialog = recovery()!;
    expect(within(dialog).getByText('Book the room') !== null).toBe(true);
    await press(dialog, 'Copy text');
    await waitFor(() => expect(clipboard).toEqual(['Book the room']));
    await press(dialog, 'Done');
    await waitFor(() => expect(recovery() === null).toBe(true));
    expect(banner() !== null).toBe(true);
    expect(stored().length).toBe(1);

    // Never put into the document, and never sent.
    await doc.advance(1_000);
    expect(editor().textContent).not.toContain('Book the room');
    expect(linesOf(doc.h.room.doc).join()).not.toContain('Book the room');
    expect(doc.h.room.last().updates()).toEqual([]);
  });

  it('asks once before Discard, and deletes only the entry it names', async () => {
    leftBehind('one', FIRST, [paragraph('Book the room')]);
    leftBehind('two', SECOND, [paragraph('Order lunch')]);
    leftBehind('one', SECOND, [paragraph('Elsewhere')], PERSONAL_SCRATCHPAD_ID);
    await opened();
    expect(banner()!.textContent).toContain(when(SECOND));

    await press(banner()!, 'Discard');
    expect(confirm()!.textContent).toContain(when(SECOND));
    const cancel = within(confirm()!).getByRole('button', { name: 'Cancel' });
    await waitFor(() => expect(document.activeElement === cancel).toBe(true));
    await press(confirm()!, 'Cancel');
    await waitFor(() => expect(confirm() === null).toBe(true));
    expect(stored().length).toBe(3);

    await press(banner()!, 'Discard');
    await press(confirm()!, 'Discard');
    await waitFor(() => expect(banner()!.textContent).toContain(when(FIRST)));
    expect(stored().map((entry) => entry.blocks[0].content![0].text).sort()).toEqual(['Book the room', 'Elsewhere']);

    await press(banner()!, 'Discard');
    await press(confirm()!, 'Discard');
    await waitFor(() => expect(banner() === null).toBe(true));
    expect(stored().length).toBe(1);
    // The buttons are gone with the banner, so focus goes back to the text.
    await waitFor(() => expect(document.activeElement === editor()).toBe(true));
  });

  it('is one for several entries, and Show has them all, newest first, with their times', async () => {
    leftBehind('one', FIRST, [paragraph('Book the room')]);
    leftBehind('two', SECOND, [paragraph('Order lunch')]);
    await opened();
    expect(within(root()).getAllByRole('button', { name: 'Show' }).length).toBe(1);
    await press(banner()!, 'Show');
    const shown = recovery()!.textContent!;
    expect(shown).toContain(when(FIRST));
    expect(shown.indexOf(when(SECOND))).toBeGreaterThan(-1);
    expect(shown.indexOf('Order lunch')).toBeLessThan(shown.indexOf('Book the room'));
  });

  it('skips what is broken and draws the rest as text', async () => {
    const odd = [
      null,
      7,
      { type: 'script', content: [] },
      { type: 'paragraph', content: 'no list' },
      { type: 'heading', attrs: { level: 0.5 }, content: [{ type: 'text', text: 'Agenda' }] },
      { type: 'paragraph', text: { not: 'a string' }, content: [{ type: 'text', text: { nor: 'this' } }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: '<img src=x onerror=alert(1)>', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] },
          { type: 'text', text: 'plain', marks: 'none' },
        ],
      },
      { type: 'taskList', content: [{ type: 'taskItem', content: [{ type: 'paragraph', text: {} }] }] },
      { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', attrs: { colwidth: [{ toString: 1, valueOf: 1 }] } }] }] },
      { type: 'image', attrs: { src: '/v1/blobs/../../auth/logout' } },
    ];
    let deep: unknown = paragraph('too deep');
    for (let i = 0; i < 500; i += 1) deep = { type: 'blockquote', content: [deep] };
    leftBehind('one', SECOND, [...odd, deep]);
    leftBehind('two', 1e300, [paragraph('no such time')]);
    leftBehind('three', FIRST, [null, { type: 'unknown' }]);
    sessionStorage.setItem('achilles.docSync.unsent:x:y:z', '{broken');
    await opened();
    expect(banner()!.textContent).toContain(when(SECOND));
    await press(banner()!, 'Show');
    const dialog = recovery()!;
    expect(dialog.textContent).toContain('Agenda');
    expect(dialog.textContent).toContain('<img src=x onerror=alert(1)>plain');
    expect(dialog.textContent).not.toContain('too deep');
    expect(dialog.textContent).not.toContain('no such time');
    expect(dialog.querySelector('a, img') === null).toBe(true);
    await press(dialog, 'Done');
    await press(banner()!, 'Discard');
    await press(confirm()!, 'Discard');
    // The other two hold nothing that can be shown.
    await waitFor(() => expect(banner() === null).toBe(true));
  });
});

describe('text this page is still saving', () => {
  it('is no banner, also after going to another document and back', async () => {
    let made: ReturnType<typeof createDocSessions> | undefined;
    const doc = openScreen({
      load: async () =>
        (made ??= createDocSessions({ ...doc.tab.deps, unsentText: createUnsentTextStore(sessionStorage) })),
    });
    await screen.findByRole('button', { name: 'Editor options' });
    await doc.settle();
    await waitFor(() => expect(made).toBeDefined());
    await doc.settle();
    act(() => doc.tab.setOnline(false));
    act(() => doc.h.room.drop());
    await doc.settle();
    const held = made!.open(ALEX_ID, LAUNCH_ID, TITLE);
    act(() => addParagraph(held.session.getSnapshot().doc!, 'typed offline'));
    held.release();
    await doc.advance(1_000);
    expect(stored().length).toBe(1);
    expect(banner() === null).toBe(true);

    act(() => openWorkspaceAsset!(PERSONAL_SCRATCHPAD_ID));
    await doc.settle();
    act(() => openWorkspaceAsset!(LAUNCH_ID));
    await screen.findByRole('button', { name: 'Editor options' });
    await doc.settle();
    await waitFor(() => expect(editor().textContent).toContain('typed offline'));
    expect(stored().length).toBe(1);
    expect(banner() === null).toBe(true);

    // The same screen does show the text of an earlier page.
    leftBehind('one', FIRST, [paragraph('Book the room')]);
    act(() => openWorkspaceAsset!(PERSONAL_SCRATCHPAD_ID));
    await doc.settle();
    act(() => openWorkspaceAsset!(LAUNCH_ID));
    await screen.findByRole('button', { name: 'Editor options' });
    await waitFor(() => expect(banner() !== null).toBe(true));
    made!.destroyAll();
  });
});
