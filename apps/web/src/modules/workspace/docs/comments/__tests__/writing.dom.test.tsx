// Writing comments: who may start one, what a failed send keeps, and what is offered to whom.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as Y from 'yjs';
import { ApiError } from '../../../../../api/errors';
import { addParagraph } from '../../../../../lib/docSync/__tests__/support/docs';
import {
  ALEX_ID,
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
  selectWords,
  textbox,
  thread,
  withCommentsPart,
  type CommentScreen,
} from './support';

beforeEach(withCommentsPart);
afterEach(cleanUp);

const bubble = () => screen.queryByRole('button', { name: 'Comment on the selection' }) as HTMLButtonElement | null;
const composer = () => screen.queryByRole('dialog', { name: 'New comment' });
const posts = (doc: CommentScreen, ending: string) =>
  doc.requests.filter((request) => request.startsWith('POST') && request.endsWith(ending)).length;
const field = (name: string) => screen.getByRole('textbox', { name }) as HTMLTextAreaElement;
/** Typing a long text key by key takes too long. */
const fill = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const press = () => fireEvent.keyDown(textbox(), { code: 'KeyM', key: 'm', ctrlKey: true, altKey: true });

const unreachable = () => Promise.reject(new ApiError({ status: 503, code: 'unavailable', message: 'down' }));

async function listedThread(doc: CommentScreen, words: string, body: string, userId = JORDAN_ID) {
  const id = await thread(words, body, userId);
  await hint(doc, id);
  await waitFor(() => expect(listed()).toContain(body), { timeout: 4000 });
  return id;
}

async function choose(words: string) {
  await userEvent.click(within(panel()!).getByRole('button', { name: `Show “${words}” in the text` }));
}

const card = () => within(panel()!.querySelector<HTMLElement>('article[aria-current="true"]')!);

describe('a new comment', () => {
  it('starts from the button on a selection and shows up with its quote and underline', async () => {
    const doc = await openCommented();
    expect(bubble() === null).toBe(true);
    selectWords('November');
    await userEvent.click(await screen.findByRole('button', { name: 'Comment on the selection' }));
    await userEvent.type(field('Comment'), '  Is that date final?  ');
    await userEvent.click(within(composer()!).getByRole('button', { name: 'Comment' }));
    await waitFor(() => expect(listed()).toEqual(['Is that date final?']));
    expect(composer() === null).toBe(true);
    await waitFor(() => expect(marked()).toEqual(['November']));
    expect(within(panel()!).getByRole('button', { name: 'Show “November” in the text' })).toBeTruthy();
    expect(doc.keys.at(-1)).toBeTruthy();
    expect(document.activeElement === textbox()).toBe(true);
  }, 20000);

  it('starts from the keys for a commenter, whose text is read-only, and never for a viewer', async () => {
    const doc = await openCommented({ before: (h) => h.room.setRole(ALEX_ID, 'commenter') });
    expect(textbox().getAttribute('contenteditable')).toBe('false');
    selectWords('booked');
    expect(bubble() === null).toBe(false);
    press();
    expect(composer() === null).toBe(false);
    await userEvent.click(within(composer()!).getByRole('button', { name: 'Cancel' }));
    // A commenter's socket stays when the role is lowered, and is told the new one.
    act(() => doc.h.room.setRole(ALEX_ID, 'viewer'));
    await doc.settle();
    expect(panel() === null).toBe(true);
    selectWords('booked');
    press();
    expect(composer() === null).toBe(true);
    expect(bubble() === null).toBe(true);
  }, 20000);

  it('comes to a viewer who is raised to commenter while reading', async () => {
    const doc = await openCommented({ before: (h) => h.room.setRole(ALEX_ID, 'viewer') });
    selectWords('booked');
    expect(bubble() === null).toBe(true);
    act(() => doc.h.room.setRole(ALEX_ID, 'commenter'));
    await doc.settle();
    expect(await screen.findByRole('button', { name: 'Comment on the selection' })).toBeTruthy();
  }, 20000);

  it('stays as typed, with the keys in it, when a commenter becomes an editor', async () => {
    const doc = await openCommented({ before: (h) => h.room.setRole(ALEX_ID, 'commenter') });
    selectWords('booked');
    press();
    await userEvent.type(field('Comment'), 'Which hall');
    const box = field('Comment');
    act(() => doc.h.room.setRole(ALEX_ID, 'editor'));
    await doc.settle();
    expect(textbox().getAttribute('contenteditable')).toBe('true');
    expect(field('Comment') === box).toBe(true);
    expect(box.value).toBe('Which hall');
    expect(document.activeElement === box).toBe(true);
  }, 20000);

  it('is off for a selection that holds nothing', async () => {
    await openCommented({ lines: ['Launch', '', '', 'Venue'] });
    selectWords('Launch');
    expect(bubble()!.disabled).toBe(false);
    act(() => void editor().commands.setTextSelection({ from: 9, to: 11 }));
    await waitFor(() => expect(bubble()!.disabled).toBe(true));
    press();
    expect(composer() === null).toBe(true);
  }, 20000);

  it('keeps the text when the send fails, and tries again with the same key', async () => {
    let down = true;
    const doc = await openCommented({
      answer: (req, pass) => (down && req.method === 'POST' ? unreachable() : pass()),
    });
    selectWords('booked');
    press();
    await userEvent.type(field('Comment'), 'Which hall?');
    await userEvent.click(within(composer()!).getByRole('button', { name: 'Comment' }));
    expect((await within(composer()!).findByRole('alert')).textContent).toContain('could not be sent');
    expect(field('Comment').value).toBe('Which hall?');
    down = false;
    await userEvent.click(within(composer()!).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listed()).toEqual(['Which hall?']));
    const [first, second] = doc.keys.slice(-2);
    expect(first).toBeTruthy();
    expect(second).toBe(first!);
  }, 20000);

  it('counts near the end and takes at most 4000 characters', async () => {
    const doc = await openCommented();
    selectWords('booked');
    press();
    const send = () => within(composer()!).getByRole('button', { name: 'Comment' }) as HTMLButtonElement;
    fill('Comment', '   ');
    expect(send().disabled).toBe(true);
    fill('Comment', 'a'.repeat(100));
    expect(composer()!.textContent).not.toContain('/4000');
    fill('Comment', ` ${'🚀'.repeat(4000)} `);
    expect(composer()!.textContent).toContain('4000/4000');
    expect(send().disabled).toBe(false);
    fill('Comment', 'a'.repeat(4001));
    expect(composer()!.textContent).toContain('4001/4000');
    expect(send().disabled).toBe(true);
    fireEvent.keyDown(field('Comment'), { key: 'Enter', ctrlKey: true });
    await doc.settle();
    expect(posts(doc, '/comment-threads')).toBe(0);
  }, 20000);

  it('has an underline that chooses no thread while it is written', async () => {
    const doc = await openCommented();
    await listedThread(doc, 'Venue', 'Which hall?');
    const click = (words: string) => {
      const pos = positionOf(words) + 1;
      const { view } = editor();
      act(() => void view.someProp('handleClick', (handle) => handle(view, pos, new MouseEvent('click'))));
    };
    selectWords('November');
    press();
    await waitFor(() => expect(marked()).toContain('November'));
    click('November');
    await doc.settle();
    expect(doc.requests.filter((request) => request.includes('/comment-threads/new'))).toEqual([]);
    expect(panel()!.querySelector('article[aria-current="true"]') === null).toBe(true);
    click('Venue');
    await waitFor(() => expect(card().getByText('Which hall?')).toBeTruthy());
  }, 20000);

  it('keeps its text when the sheet on a phone closes, until it is cancelled', async () => {
    const view = (window as unknown as { happyDOM: { setViewport(size: { width: number }): void } }).happyDOM;
    const width = window.innerWidth;
    view.setViewport({ width: 390 });
    try {
      await openCommented();
      const open = async () => {
        selectWords('November');
        await userEvent.click(await screen.findByRole('button', { name: 'Comment on the selection' }));
        return field('Comment');
      };
      const gone = () => waitFor(() => expect(screen.queryByRole('textbox', { name: 'Comment' }) === null).toBe(true));
      await userEvent.type(await open(), 'Half a thought');
      await userEvent.keyboard('{Escape}');
      await gone();
      expect((await open()).value).toBe('Half a thought');
      await userEvent.click(within(composer()!).getByRole('button', { name: 'Cancel' }));
      await gone();
      expect((await open()).value).toBe('');
    } finally {
      view.setViewport({ width });
    }
  }, 20000);

  it('keeps its text over a restore and asks for the selection again', async () => {
    const doc = await openCommented();
    selectWords('November');
    press();
    await userEvent.type(field('Comment'), 'Is that date final?');
    const restored = new Y.Doc();
    addParagraph(restored, 'Launch is in October');
    act(() => doc.h.room.restore(Y.encodeStateAsUpdate(restored)));
    await doc.advance(60_000);
    await waitFor(() => expect(composer()!.textContent).toContain('Select the text again'));
    expect(field('Comment').value).toBe('Is that date final?');
    const send = () => within(composer()!).getByRole('button', { name: 'Comment' }) as HTMLButtonElement;
    expect(send().disabled).toBe(true);
    selectWords('October');
    await userEvent.click(within(composer()!).getByRole('button', { name: 'Use the selected text' }));
    await userEvent.click(send());
    await waitFor(() => expect(marked()).toEqual(['October']), { timeout: 4000 });
    expect(listed()).toEqual(['Is that date final?']);
  }, 20000);
});

describe('a thread', () => {
  it('takes a reply, an edit, a resolve, a reopen and both deletes', async () => {
    const doc = await openCommented();
    await listedThread(doc, 'November', 'Is that date final?');
    await choose('November');
    await userEvent.type(card().getByRole('textbox', { name: 'Reply' }), 'Yes, the 12th');
    await userEvent.click(card().getByRole('button', { name: 'Reply' }));
    await card().findByText('Yes, the 12th');
    expect((card().getByRole('textbox', { name: 'Reply' }) as HTMLTextAreaElement).value).toBe('');

    // Alex wrote the reply and may edit it; the question is Jordan's.
    expect(card().getAllByRole('button', { name: 'Edit comment' }).length).toBe(1);
    await userEvent.click(card().getByRole('button', { name: 'Edit comment' }));
    await userEvent.type(card().getByRole('textbox', { name: 'Edit comment' }), ' of November');
    await userEvent.click(card().getByRole('button', { name: 'Save' }));
    await card().findByText('Yes, the 12th of November');
    expect(panel()!.textContent).toContain('(edited)');

    await userEvent.click(card().getByRole('button', { name: 'Resolve' }));
    await waitFor(() => expect(marked()).toEqual([]));
    await userEvent.click(within(panel()!).getByRole('tab', { name: 'Resolved' }));
    await waitFor(() => expect(listed()).toEqual(['Is that date final?']));
    await choose('November');
    await userEvent.click(card().getByRole('button', { name: 'Reopen' }));
    await userEvent.click(within(panel()!).getByRole('tab', { name: 'Open' }));
    await waitFor(() => expect(marked()).toEqual(['November']));

    await choose('November');
    await userEvent.click((await card().findAllByRole('button', { name: 'Delete comment' }))[1]);
    expect(card().getByText('Delete this comment?')).toBeTruthy();
    await userEvent.click(card().getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(panel()!.textContent).not.toContain('Yes, the 12th'));
    await userEvent.click(card().getByRole('button', { name: 'Delete comment' }));
    expect(card().getByText('Delete this comment and its replies?')).toBeTruthy();
    await userEvent.click(card().getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(listed()).toEqual([]));
    expect(marked()).toEqual([]);
  }, 20000);

  it('offers only what the server allows', async () => {
    const refuse = (body: unknown) =>
      JSON.parse(JSON.stringify(body), (key, value) =>
        key === 'canResolve' || key === 'canDelete' || key === 'canEdit' ? false : value,
      ) as unknown;
    let strict = false;
    const doc = await openCommented({ answer: async (_req, pass) => (strict ? refuse(await pass()) : pass()) });
    await listedThread(doc, 'November', 'Mine', ALEX_ID);
    await choose('November');
    for (const name of ['Resolve', 'Delete comment', 'Edit comment']) {
      expect(card().getByRole('button', { name })).toBeTruthy();
    }
    strict = true;
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(card().queryByRole('button', { name: 'Resolve' }) === null).toBe(true), {
      timeout: 4000,
    });
    expect(card().queryByRole('button', { name: 'Delete comment' }) === null).toBe(true);
    expect(card().queryByRole('button', { name: 'Edit comment' }) === null).toBe(true);
    expect(card().getByRole('textbox', { name: 'Reply' })).toBeTruthy();
  }, 20000);

  it('keeps a reply being typed while the thread is read again, and after it is deleted', async () => {
    const doc = await openCommented();
    const id = await listedThread(doc, 'November', 'Is that date final?');
    await choose('November');
    await userEvent.type(card().getByRole('textbox', { name: 'Reply' }), 'Half a sent');
    await asPerson(JORDAN_ID, `/comment-threads/${id}/comments`, 'POST', { body: 'Any news?' });
    await hint(doc, id, 'updated');
    await card().findByText('Any news?', {}, { timeout: 4000 });
    expect((card().getByRole('textbox', { name: 'Reply' }) as HTMLTextAreaElement).value).toBe('Half a sent');
    const detail = await asPerson<{ rootComment: { id: string } }>(JORDAN_ID, `/comment-threads/${id}`, 'GET');
    await asPerson(JORDAN_ID, `/comments/${detail.rootComment.id}`, 'DELETE');
    await hint(doc, id, 'deleted');
    await waitFor(() => expect(panel()!.textContent).toContain('This comment was deleted'), { timeout: 4000 });
    expect((card().getByRole('textbox', { name: 'Reply' }) as HTMLTextAreaElement).value).toBe('Half a sent');
    expect(card().queryByRole('button', { name: 'Reply' }) === null).toBe(true);
    await userEvent.click(card().getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(listed()).toEqual([]));
  }, 20000);

  it('keeps a failed reply over a closed card and sends it again with the same key', async () => {
    let down = true;
    const doc = await openCommented({
      answer: (req, pass) => (down && req.method === 'POST' ? unreachable() : pass()),
    });
    await listedThread(doc, 'November', 'Is that date final?');
    await choose('November');
    await userEvent.type(card().getByRole('textbox', { name: 'Reply' }), 'Yes');
    await userEvent.click(card().getByRole('button', { name: 'Reply' }));
    await card().findByRole('button', { name: 'Try again' });
    await userEvent.click(within(panel()!).getByRole('tab', { name: 'Resolved' }));
    await userEvent.click(within(panel()!).getByRole('tab', { name: 'Open' }));
    down = false;
    await userEvent.click(await card().findByRole('button', { name: 'Try again' }));
    await card().findByText('Yes', { selector: '[data-comment-body]' });
    expect(doc.keys.at(-1)).toBe(doc.keys.at(-2)!);
  }, 20000);

  it('counts a reply as sent though the thread cannot be read again', async () => {
    let replied = false;
    const doc = await openCommented({
      answer: async (req, pass) => {
        if (replied && req.method === 'GET' && req.path.includes('/comment-threads/')) return unreachable();
        const answer = await pass();
        replied ||= req.method === 'POST' && req.path.endsWith('/comments');
        return answer;
      },
    });
    await listedThread(doc, 'November', 'Is that date final?');
    await choose('November');
    await userEvent.type(card().getByRole('textbox', { name: 'Reply' }), 'Yes');
    await userEvent.click(card().getByRole('button', { name: 'Reply' }));
    await waitFor(() => expect((card().getByRole('textbox', { name: 'Reply' }) as HTMLTextAreaElement).value).toBe(''));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
    expect(card().queryByRole('alert') === null).toBe(true);
    expect(posts(doc, '/comments')).toBe(1);
  }, 20000);

  it('says that a comment was deleted when a change finds it gone', async () => {
    const doc = await openCommented();
    const id = await listedThread(doc, 'November', 'Is that date final?');
    await choose('November');
    const detail = await asPerson<{ rootComment: { id: string } }>(JORDAN_ID, `/comment-threads/${id}`, 'GET');
    await asPerson(JORDAN_ID, `/comments/${detail.rootComment.id}`, 'DELETE');
    await userEvent.click(card().getByRole('button', { name: 'Resolve' }));
    expect((await within(panel()!).findByRole('alert')).textContent).toBe('This comment was deleted.');
    await waitFor(() => expect(listed()).toEqual([]));
  }, 20000);
});
