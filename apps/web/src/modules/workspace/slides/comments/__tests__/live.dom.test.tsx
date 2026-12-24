// What others do with the comments while the deck is open, what a notification asks for, and what is
// kept of the words a person is typing.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { askForComment, useCommentRequest } from '../../../docs/comments/openPlace';
import {
  ALEX_ID,
  asPerson,
  cards,
  composer,
  field,
  hint,
  JORDAN_ID,
  listed,
  openCommented,
  panel,
  resetDemo,
  root,
  settle,
  shortcut,
  stored,
  thread,
} from './support';

const { matchMedia } = window;
afterEach(() => {
  window.matchMedia = matchMedia;
  resetDemo();
});

const click = async (element: Element) => {
  await act(async () => void fireEvent.click(element));
};
const press = (name: string) => click(screen.getByRole('button', { name }));
const tab = (name: string) => click(screen.getByRole('tab', { name }));
const reply = () => within(cards()[0]).getByRole<HTMLTextAreaElement>('textbox', { name: 'Reply' });
const type = (element: Element, value: string) => act(() => void fireEvent.change(element, { target: { value } }));
const narrow = () => {
  window.matchMedia = ((query: string) => ({ matches: query === '(width < 64rem)', addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
};

describe('the comments of others', () => {
  it('are seen as they are answered and resolved', async () => {
    const doc = await openCommented();
    const id = await thread(doc, 's1', null, 'First');
    await click(cards()[0].querySelector('[aria-label^="Show"]')!);
    await asPerson(JORDAN_ID, `/comment-threads/${id}/comments`, 'POST', { body: 'An answer' });
    await hint(doc, id, 'updated');
    await settle(doc);
    expect(cards()[0].textContent).toContain('An answer');
    await asPerson(JORDAN_ID, `/comment-threads/${id}`, 'PATCH', { isResolved: true });
    await hint(doc, id, 'updated');
    expect(listed()).toStrictEqual([]);
    await tab('Resolved');
    await settle(doc);
    expect(listed()).toStrictEqual(['First']);
  }, 30000);

  it('keep the words typed into one that is deleted meanwhile', async () => {
    const doc = await openCommented();
    const id = await thread(doc, 's1', null, 'Short lived');
    await click(cards()[0].querySelector('[aria-label^="Show"]')!);
    type(reply(), 'My answer');
    const root = (await asPerson<{ rootComment: { id: string } }>(ALEX_ID, `/comment-threads/${id}`, 'GET')).rootComment.id;
    await asPerson(JORDAN_ID, `/comments/${root}`, 'DELETE').catch(() => asPerson(ALEX_ID, `/comments/${root}`, 'DELETE'));
    await hint(doc, id, 'deleted');
    await settle(doc);
    expect(cards()[0].textContent).toContain('This comment was deleted. Your reply was not sent.');
    expect(reply().value).toBe('My answer');
  }, 30000);
});

describe('a comment asked for by a notification', () => {
  it('is opened at its thread, on its slide and object', async () => {
    narrow();
    const doc = await openCommented();
    const id = await thread(doc, doc.ids.second, doc.ids.far, 'Look here');
    const [found] = await asPerson<{ data: { id: string }[] }>(ALEX_ID, `/comment-threads/${id}/comments`, 'GET').then((page) => page.data);
    act(() => askForComment('9e7fbcf7-b955-5fbb-9cbe-11b93ffa78af', found.id));
    await settle(doc, 200);
    expect(cards()[0].getAttribute('aria-current')).toBe('true');
    expect(root()!.querySelector('[role="option"][aria-current="true"]')!.getAttribute('aria-label')).toContain('Slide 2');
    expect(root()!.querySelector(`button[data-id="${doc.ids.far}"]`)!.getAttribute('aria-pressed')).toBe('true');
    expect(useCommentRequest.getState().request).toBe(null);
  }, 30000);

  it('says that it was deleted, and is dropped for a viewer', async () => {
    const doc = await openCommented();
    act(() => askForComment('9e7fbcf7-b955-5fbb-9cbe-11b93ffa78af', '00000000-0000-4000-8000-000000000000'));
    await settle(doc, 200);
    expect(within(panel()!).getByRole('alert').textContent).toBe('This comment was deleted.');
  }, 30000);

  it('does not wait at a viewer', async () => {
    const doc = await openCommented({ before: (h) => h.room.setRole(ALEX_ID, 'viewer') });
    act(() => askForComment('9e7fbcf7-b955-5fbb-9cbe-11b93ffa78af', '00000000-0000-4000-8000-000000000000'));
    await settle(doc, 200);
    expect(useCommentRequest.getState().request).toBe(null);
  }, 30000);
});

describe('typed words', () => {
  it('live through a closed sheet, another slide and a restore', async () => {
    narrow();
    const doc = await openCommented();
    await thread(doc, 's1', null, 'First');
    await press('1 comment on Slide 1');
    await click(cards()[0].querySelector('[aria-label^="Show"]')!);
    type(reply(), 'Half a reply');
    await press('Close dialog');
    await settle(doc);
    shortcut();
    type(field(), 'Half a comment');
    await click(root()!.querySelectorAll('[role="option"]')[1]);
    // Away on another slide, and back with its own.
    expect(composer() === null).toBe(true);
    await act(async () => void doc.h.room.restore(doc.h.room.snapshot()));
    await act(() => doc.h.advance(5_000));
    await settle(doc);
    await click(root()!.querySelectorAll('[role="option"]')[0]);
    expect([composer()!.querySelector('[data-where]')!.textContent, field().value]).toStrictEqual(['Slide 1', 'Half a comment']);
    await press('Side panel');
    expect(reply().value).toBe('Half a reply');
    expect((await stored())[0].replyCount).toBe(0);
  }, 30000);
});
