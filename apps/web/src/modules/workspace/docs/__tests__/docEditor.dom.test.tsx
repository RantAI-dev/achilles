// The text on the screen: it is the shared document, and only the server's role lets anyone write in it.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Editor } from '@tiptap/core';
import React from 'react';
import * as Y from 'yjs';
import { addParagraph, linesOf } from '../../../../lib/docSync/__tests__/support/docs';
import { ALEX_ID, resetDemo } from '../../drive/__tests__/demoDriveHarness';
import { DOC_PARTS } from '../docParts';
import type { DocPart } from '../editor/parts';
import { openScreen, type Screen } from './screenHarness';

const parts = DOC_PARTS as DocPart[];
const registered = [...parts];

afterEach(() => {
  // The list is shared by every file of the run, so it goes back to what it was.
  parts.splice(0, parts.length, ...registered);
  resetDemo();
});

const texts = () => [...document.querySelectorAll<HTMLElement>('[data-doc-screen] .ProseMirror')];
const text = () => texts()[0];
const editor = () => (text() as unknown as { editor: Editor }).editor;
const status = () =>
  within(document.querySelector<HTMLElement>('[data-doc-screen]')!).getByRole('status').textContent;
const typeAtEnd = (words: string) =>
  act(() => void editor().commands.insertContentAt(editor().state.doc.content.size - 1, words));

async function opened(options: Parameters<typeof openScreen>[0] = {}): Promise<Screen> {
  const doc = openScreen({ lines: ['Launch is in November'], ...options });
  await screen.findByRole('button', { name: 'Editor options' });
  await waitFor(() => expect(doc.loads()).toBeGreaterThan(0));
  await doc.settle();
  return doc;
}

describe('the text', () => {
  it('shows the document and sends what is typed', async () => {
    const doc = await opened();
    await screen.findByRole('textbox', { name: 'Document text' });
    expect(text().textContent).toBe('Launch is in November');
    expect(text().getAttribute('contenteditable')).toBe('true');
    doc.h.room.holdAcks();
    typeAtEnd(', on the 12th');
    expect(status()).toBe('Saving…');
    act(() => doc.h.room.releaseAcks());
    await doc.settle();
    expect(linesOf(doc.h.room.doc)).toEqual(['Launch is in November, on the 12th']);
    expect(status()).toBe('Saved');
    expect(texts().length).toBe(1);
  }, 20000);

  it("shows the other person's writing", async () => {
    const doc = await opened();
    act(() => doc.h.room.edit((fragment) => addParagraph(fragment.doc!, 'Sarah confirms the venue')));
    await doc.settle();
    expect(text().textContent).toContain('Sarah confirms the venue');
  }, 20000);

  it.each(['viewer', 'commenter'] as const)(
    'takes nothing from a %s, although this browser chose the screen',
    async (role) => {
      const doc = await opened({ before: (h) => h.room.setRole(ALEX_ID, role) });
      expect(text().getAttribute('contenteditable')).toBe('false');
      expect(text().getAttribute('aria-readonly')).toBe('true');
      expect(text().getAttribute('tabindex')).toBe('0');
      typeAtEnd(', on the 12th');
      await doc.settle();
      expect(text().textContent).toBe('Launch is in November');
      expect(linesOf(doc.h.room.doc)).toEqual(['Launch is in November']);
    },
    20000,
  );

  it('stops taking text the moment the role is lowered', async () => {
    const doc = await opened();
    act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
    await doc.settle();
    expect(text().getAttribute('contenteditable')).toBe('false');
    expect(text().textContent).toBe('Launch is in November');
  }, 20000);

  it('lets a viewer write the moment the role is raised, on the text already open', async () => {
    const doc = await opened({ before: (h) => h.room.setRole(ALEX_ID, 'viewer') });
    const held = text();
    const toolbar = () => screen.queryByRole('toolbar', { name: 'Text formatting' });
    expect(status()).toBe('View only');
    expect(toolbar() === null).toBe(true);
    held.focus();
    act(() => doc.h.room.setRole(ALEX_ID, 'editor'));
    await doc.settle();
    expect(status()).toBe('Saved');
    expect(toolbar() === null).toBe(false);
    expect(text() === held).toBe(true);
    expect(document.activeElement === held).toBe(true);
    expect(held.getAttribute('contenteditable')).toBe('true');
    typeAtEnd(', on the 12th');
    await doc.settle();
    expect(linesOf(doc.h.room.doc)).toEqual(['Launch is in November, on the 12th']);
  }, 20000);

  it('takes the text away when the document can no longer be read', async () => {
    const doc = await opened();
    act(() => doc.h.room.setRole(ALEX_ID, null));
    await doc.advance(60_000);
    expect(texts().length).toBe(0);
    expect(screen.getByRole('alert').textContent).toBe('This document is no longer available.');
  }, 20000);

  it('draws one editor for a restored document, with the restored text', async () => {
    const doc = await opened();
    const restored = new Y.Doc();
    addParagraph(restored, 'Launch is in October');
    act(() => doc.h.room.restore(Y.encodeStateAsUpdate(restored)));
    await doc.advance(60_000);
    expect(texts().length).toBe(1);
    expect(text().textContent).toBe('Launch is in October');
    expect(text().getAttribute('contenteditable')).toBe('true');
  }, 20000);

  it('gets the focus back when a notice above it is closed', async () => {
    const doc = await opened();
    act(() => doc.h.room.endSession(ALEX_ID));
    await doc.settle();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(document.activeElement === text()).toBe(true);
  }, 20000);
});

describe('a part of the editor', () => {
  it('fills the header, the space over the text and the side panel, and adds plugins', async () => {
    const seen: string[] = [];
    parts.push({
      name: 'presence',
      extensions: (context) => {
        seen.push(`${context.assetId} ${context.me.id}`);
        return [];
      },
      Header: ({ me }) => <span>Here now: {me.name}</span>,
      Overlay: ({ snapshot }) => <span>Over the {snapshot.phase} text</span>,
      Rail: () => <p>Comments on this document</p>,
    });
    await opened();
    expect(document.querySelector('[data-doc-screen]')!.textContent).toContain('Here now: ');
    expect(screen.getByText(/^Here now/).textContent).toBe('Here now: Alex Morgan');
    expect(screen.getByText('Over the live text')).toBeTruthy();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((entry) => entry.endsWith(ALEX_ID))).toBe(true);
  }, 20000);

  it.each([
    [1280, false],
    [390, true],
  ])('puts the side panel where a %s px screen has room for it', async (width, sheet) => {
    const view = (window as unknown as { happyDOM: { setViewport(size: { width: number }): void } }).happyDOM;
    const before = window.innerWidth;
    view.setViewport({ width });
    parts.push({ name: 'comments', Rail: () => <p>Comments on this document</p> });
    await opened();
    expect(screen.queryByText('Comments on this document') === null).toBe(sheet);
    if (sheet) {
      await userEvent.click(screen.getByRole('button', { name: 'Side panel' }));
      expect(await screen.findByText('Comments on this document')).toBeTruthy();
    } else {
      expect(screen.queryByRole('button', { name: 'Side panel' }) === null).toBe(true);
    }
    view.setViewport({ width: before });
  }, 20000);
});
