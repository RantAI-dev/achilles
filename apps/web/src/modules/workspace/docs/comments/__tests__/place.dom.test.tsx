// Opening a comment from its notification.
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { act, screen, waitFor, within } from '@testing-library/react';
import { openNotificationTarget } from '../../../../../lib/notifications/targetNav';
import { navigateToEntity } from '../../../drive/__tests__/demoDriveHarness';
import { setDocEditorOn } from '../../liveEditor';
import {
  ALEX_ID,
  asPerson,
  cleanUp,
  editor,
  JORDAN_ID,
  LAUNCH_ID,
  openCommented,
  panel,
  positionOf,
  textbox,
  thread,
  withCommentsPart,
} from './support';

beforeEach(withCommentsPart);
afterEach(cleanUp);

const rootOf = async (threadId: string) =>
  (await asPerson<{ rootComment: { id: string } }>(JORDAN_ID, `/comment-threads/${threadId}`, 'GET')).rootComment.id;

function openFromNotification(commentId: string): void {
  act(() => {
    openNotificationTarget(
      {
        isRestricted: false,
        kind: 'docs_comment_mention',
        target: { type: 'doc_comment', id: commentId, parentId: LAUNCH_ID },
      },
      (module, id) => navigateToEntity!(module, id),
    );
  });
}

const leave = () => act(() => navigateToEntity!('home'));
const current = () => panel()?.querySelector('article[aria-current="true"] [data-comment-body]')?.textContent;
const spyScroll = () => spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
const scrolledTo = (spy: ReturnType<typeof spyScroll>, words: string) =>
  spy.mock.contexts.some((node) => (node as Element).textContent === words);

describe('a notification of a comment', () => {
  it('opens the document, chooses the thread and scrolls to its text', async () => {
    await openCommented();
    const id = await thread('booked', 'Which hall, @Alex Morgan?');
    const commentId = await rootOf(id);
    leave();
    await waitFor(() => expect(textbox() === null).toBe(true));
    const scroll = spyScroll();
    try {
      openFromNotification(commentId);
      await waitFor(() => expect(current()).toBe('Which hall, @Alex Morgan?'), { timeout: 5000 });
      await waitFor(() => expect(scrolledTo(scroll, 'booked')).toBe(true));
    } finally {
      scroll.mockRestore();
    }
  }, 20000);

  it('works on the document that is already open, and turns to a resolved thread', async () => {
    await openCommented();
    const id = await thread('November', 'Is that date final?');
    await asPerson(JORDAN_ID, `/comment-threads/${id}`, 'PATCH', { isResolved: true });
    openFromNotification(await rootOf(id));
    await waitFor(() => expect(current()).toBe('Is that date final?'), { timeout: 5000 });
    expect(within(panel()!).getByRole('tab', { name: 'Resolved' }).getAttribute('aria-selected')).toBe('true');
  }, 20000);

  it('opens a detached thread in the list', async () => {
    const doc = await openCommented();
    const id = await thread('November', 'Is that date final?');
    const from = positionOf('November');
    act(() => void editor().commands.deleteRange({ from, to: from + 'November'.length }));
    await doc.settle();
    openFromNotification(await rootOf(id));
    await waitFor(() => expect(current()).toBe('Is that date final?'), { timeout: 5000 });
    expect(panel()!.querySelector('article')!.textContent).toContain('The text was changed or removed');
  }, 20000);

  it('says that a deleted one was deleted', async () => {
    await openCommented();
    const id = await thread('booked', 'Which hall?');
    const commentId = await rootOf(id);
    await asPerson(JORDAN_ID, `/comments/${commentId}`, 'DELETE');
    openFromNotification(commentId);
    expect((await screen.findByRole('alert', {}, { timeout: 5000 })).textContent).toBe('This comment was deleted.');
  }, 20000);

  it('opens the thread by itself on a narrow screen, and says there that one is gone', async () => {
    const view = (window as unknown as { happyDOM: { setViewport(size: { width: number }): void } }).happyDOM;
    const width = window.innerWidth;
    view.setViewport({ width: 800 });
    try {
      await openCommented();
      const id = await thread('booked', 'Which hall?');
      openFromNotification(await rootOf(id));
      expect(await screen.findByText('Which hall?', {}, { timeout: 5000 })).toBeTruthy();
      act(() => screen.getByRole('button', { name: 'Close dialog' }).click());
      await waitFor(() => expect(screen.queryByText('Which hall?') === null).toBe(true));
      openFromNotification('00000000-0000-4000-8000-000000000000');
      expect((await screen.findByRole('alert', {}, { timeout: 5000 })).textContent).toContain('This comment was deleted.');
    } finally {
      view.setViewport({ width });
    }
  }, 20000);

  it('asks nothing for a viewer', async () => {
    const doc = await openCommented({ before: (h) => h.room.setRole(ALEX_ID, 'viewer') });
    openFromNotification('00000000-0000-4000-8000-000000000000');
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 200)));
    expect(doc.requests.some((request) => request.includes('/comments/'))).toBe(false);
    expect(screen.queryByRole('alert') === null).toBe(true);
  }, 20000);

  it('leaves the old screen as it is for a browser that did not choose the new one', async () => {
    await openCommented();
    const id = await thread('booked', 'Which hall?');
    const commentId = await rootOf(id);
    leave();
    act(() => setDocEditorOn(false));
    openFromNotification(commentId);
    await screen.findByRole('button', { name: 'AI Writing Assist' }, { timeout: 5000 });
    expect(panel() === null).toBe(true);
    expect(screen.queryByRole('alert') === null).toBe(true);
  }, 20000);
});
