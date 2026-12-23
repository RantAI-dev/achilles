// The threads of a document: who sees them, the underline, the list and what keeps them current.
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import {
  ALEX_ID,
  anchorOf,
  asPerson,
  cleanUp,
  editor,
  hint,
  JORDAN_ID,
  listed,
  marked,
  openCommented,
  panel,
  positionOf,
  textbox,
  thread,
  withCommentsPart,
  type CommentScreen,
} from './support';

beforeEach(withCommentsPart);
afterEach(cleanUp);

/** The place beside the text, or the button that opens it on a narrow screen. */
const sideOfText = () =>
  document.querySelector('aside[aria-label="Side panel"], button[aria-label="Side panel"]') !== null;
const reads = (doc: CommentScreen, part: string) => doc.requests.filter((request) => request.includes(part)).length;
const threadReads = (doc: CommentScreen, id: string) =>
  doc.requests.filter((request) => request.startsWith('GET') && request.endsWith(`/comment-threads/${id}`)).length;

/** Puts two threads on the open document and tells the client. */
async function twoThreads(doc: CommentScreen) {
  const venue = await thread('booked', 'Which hall?');
  const month = await thread('November', 'Is that date final?');
  await hint(doc, venue);
  await hint(doc, month);
  await waitFor(() => expect(listed().length).toBe(2), { timeout: 4000 });
  return { venue, month };
}

function click(words: string) {
  const { view } = editor();
  act(() => {
    view.someProp('handleClick', (handle) => {
      handle(view, positionOf(words) + 1, new MouseEvent('click'));
    });
  });
}

const current = () => panel()!.querySelector('article[aria-current="true"] [data-comment-body]')?.textContent;

describe('reading comments', () => {
  it('lists the open threads in the order of the text and underlines them, changing nothing', async () => {
    const doc = await openCommented();
    const before = Y.snapshot(doc.h.room.doc);
    const undo = () => yUndoPluginKey.getState(editor().state)!.undoManager.undoStack.length;
    const steps = undo();
    await twoThreads(doc);
    await waitFor(() => expect(marked()).toEqual(['November', 'booked']));
    expect(listed()).toEqual(['Is that date final?', 'Which hall?']);
    expect(panel()!.textContent).toContain('Jordan');
    await doc.settle();
    expect(Y.equalSnapshots(before, Y.snapshot(doc.h.room.doc))).toBe(true);
    expect(undo()).toBe(steps);
    expect(doc.tab.conn().updates().length).toBe(0);
  }, 20000);

  it('gives a viewer no panel and asks the routes nothing', async () => {
    const editing = await openCommented();
    await waitFor(() => expect(reads(editing, 'comment')).toBeGreaterThan(0));
    expect(panel() === null).toBe(false);
    expect(sideOfText()).toBe(true);
    act(() => editing.h.room.setRole(ALEX_ID, 'viewer'));
    await editing.settle();
    expect(panel() === null).toBe(true);
    expect(sideOfText()).toBe(false);
  }, 20000);

  it('asks nothing for someone who joins as a viewer', async () => {
    const doc = await openCommented({ before: (h) => h.room.setRole(ALEX_ID, 'viewer') });
    act(() => window.dispatchEvent(new Event('focus')));
    await act(() => new Promise((resolve) => setTimeout(resolve, 1300)));
    expect(panel() === null).toBe(true);
    expect(sideOfText()).toBe(false);
    expect(reads(doc, 'comment')).toBe(0);
    expect(reads(doc, 'mention')).toBe(0);
  }, 20000);

  it('keeps a detached thread in the list, last, with its quote', async () => {
    const doc = await openCommented();
    await twoThreads(doc);
    const from = positionOf('November');
    act(() => void editor().commands.deleteRange({ from, to: from + 'November'.length }));
    await waitFor(() => expect(listed()).toEqual(['Which hall?', 'Is that date final?']));
    const last = panel()!.querySelectorAll('article')[1];
    expect(last.textContent).toContain('The text was changed or removed');
    expect(last.textContent).toContain('November');
    expect(marked()).toEqual(['booked']);
  }, 20000);

  it('judges the quote after a restore, where the same items hold other text', async () => {
    const doc = await openCommented();
    await twoThreads(doc);
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc.h.room.doc));
    const first = (copy.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;
    first.insert('Launch is in Nov'.length, '-not-');
    act(() => doc.h.room.restore(Y.encodeStateAsUpdate(copy)));
    await doc.advance(60_000);
    await waitFor(() => expect(marked()).toEqual(['booked']), { timeout: 4000 });
    await waitFor(() => expect(listed()).toEqual(['Which hall?', 'Is that date final?']));
    expect(panel()!.querySelectorAll('article')[1].textContent).toContain('The text was changed or removed');
  }, 20000);

  it('selects a thread from its text, the innermost first, and scrolls to the text of a chosen one', async () => {
    const doc = await openCommented();
    const whole = await thread('is in November', 'The whole line');
    const month = await thread('November', 'The month');
    await hint(doc, whole);
    await hint(doc, month);
    await waitFor(() => expect(listed().length).toBe(2), { timeout: 4000 });
    await waitFor(() => expect(marked().length).toBeGreaterThan(1));
    click('November');
    expect(current()).toBe('The month');
    click('November');
    expect(current()).toBe('The whole line');
    click('Venue');
    expect(current()).toBeUndefined();
    const scrolled = spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    await userEvent.click(within(panel()!).getByRole('button', { name: 'Show “November” in the text' }));
    expect(current()).toBe('The month');
    expect(scrolled.mock.contexts.some((node) => (node as Element).textContent === 'November')).toBe(true);
    scrolled.mockRestore();
  }, 20000);

  it('shows replies with the chosen thread, and resolved threads apart without an underline', async () => {
    const doc = await openCommented();
    const month = await thread('November', 'Is that date final?');
    await asPerson(ALEX_ID, `/comment-threads/${month}/comments`, 'POST', { body: 'Yes, the 12th <b>sharp</b>' });
    const venue = await thread('booked', 'Which hall?');
    await asPerson(JORDAN_ID, `/comment-threads/${venue}`, 'PATCH', { isResolved: true });
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(listed()).toEqual(['Is that date final?']), { timeout: 4000 });
    await waitFor(() => expect(marked()).toEqual(['November']));
    await userEvent.click(within(panel()!).getByRole('button', { name: '1 reply' }));
    const reply = await within(panel()!).findByText('Yes, the 12th <b>sharp</b>');
    expect(reply.querySelector('b') === null).toBe(true);
    await userEvent.click(within(panel()!).getByRole('button', { name: 'Resolved' }));
    await waitFor(() => expect(listed()).toEqual(['Which hall?']));
    expect(marked()).toEqual(['November']);
  }, 20000);

  it('reads one thread once for many hints, and takes a deleted one away', async () => {
    const doc = await openCommented();
    const { venue } = await twoThreads(doc);
    const before = threadReads(doc, venue);
    act(() => {
      for (let i = 0; i < 6; i += 1) doc.h.room.comment(venue, 'updated');
    });
    await doc.settle();
    await act(() => new Promise((resolve) => setTimeout(resolve, 1500)));
    expect(threadReads(doc, venue)).toBe(before + 1);
    const detail = await asPerson<{ rootComment: { id: string } }>(JORDAN_ID, `/comment-threads/${venue}`, 'GET');
    await asPerson(JORDAN_ID, `/comments/${detail.rootComment.id}`, 'DELETE');
    await hint(doc, venue, 'deleted');
    await waitFor(() => expect(listed()).toEqual(['Is that date final?']), { timeout: 4000 });
    expect(marked()).toEqual(['November']);
  }, 20000);

  it('reads the list again when the socket joins again', async () => {
    const doc = await openCommented();
    await waitFor(() => expect(panel()!.textContent).toContain('No comments yet'));
    await thread('booked', 'Which hall?');
    act(() => doc.h.room.drop());
    await doc.advance(60_000);
    await waitFor(() => expect(listed()).toEqual(['Which hall?']), { timeout: 4000 });
  }, 20000);

  it('loads the open threads page by page', async () => {
    const draft = { words: 'booked' };
    const doc = await openCommented();
    const anchor = anchorOf(draft.words);
    for (let i = 0; i < 52; i += 1) {
      await asPerson(JORDAN_ID, '/comment-threads', 'POST', { ...anchor, body: `Note ${i}` });
    }
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(listed().length).toBe(52), { timeout: 6000 });
    expect(doc.requests.some((request) => request.includes('cursor='))).toBe(true);
  }, 20000);

  it('shows the thread of a chosen text in a sheet on a narrow screen', async () => {
    const view = (window as unknown as { happyDOM: { setViewport(size: { width: number }): void } }).happyDOM;
    const width = window.innerWidth;
    view.setViewport({ width: 390 });
    try {
      const doc = await openCommented();
      await thread('November', 'Is that date final?');
      act(() => window.dispatchEvent(new Event('focus')));
      await waitFor(() => expect(marked()).toEqual(['November']), { timeout: 4000 });
      expect(screen.queryByText('Is that date final?') === null).toBe(true);
      click('November');
      expect(await screen.findByText('Is that date final?')).toBeTruthy();
      expect(doc.requests.length).toBeGreaterThan(0);
    } finally {
      view.setViewport({ width });
    }
  }, 20000);

  it('gives the focus back to the text when the side panel closes', async () => {
    const view = (window as unknown as { happyDOM: { setViewport(size: { width: number }): void } }).happyDOM;
    const width = window.innerWidth;
    view.setViewport({ width: 800 });
    try {
      await openCommented();
      await userEvent.click(screen.getByRole('button', { name: 'Side panel' }));
      await waitFor(() => expect(panel() === null).toBe(false));
      await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
      await waitFor(() => expect(panel() === null).toBe(true));
      await waitFor(() => expect(document.activeElement === textbox()).toBe(true));
    } finally {
      view.setViewport({ width });
    }
  }, 20000);
});
