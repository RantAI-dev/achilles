// Naming people: the list in a comment and in the text, and when the server is told.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import { ApiError } from '../../../../../api/errors';
import type { TransportRequest } from '../../../../../api/http';
import { CHRIS_ID } from '../../../drive/__tests__/demoDriveHarness';
import { pasteText, type as typeKeys } from '../../editor/__tests__/helpers';
import {
  ALEX_ID,
  cleanUp,
  editor,
  JORDAN_ID,
  openCommented,
  panel,
  selectWords,
  textbox,
  withCommentsPart,
  type CommentScreen,
} from '../../comments/__tests__/support';
import { DOC_PARTS } from '../../docParts';
import type { DocPart } from '../../editor/parts';
import { mentionsPart } from '../mentionsPart';

beforeEach(() => {
  withCommentsPart();
  (DOC_PARTS as DocPart[]).push(mentionsPart);
});
afterEach(cleanUp);

const listbox = () => screen.queryByRole('listbox', { name: 'People to mention' });
const options = () =>
  within(listbox()!)
    .queryAllByRole('option')
    .map((option) => option.querySelector('[data-mention-name]')?.textContent ?? option.textContent);
const chosen = () => listbox()!.querySelector('[aria-selected="true"]')?.textContent;
const key = (name: string, init: Partial<KeyboardEventInit> = {}) =>
  act(() => void fireEvent.keyDown(textbox(), { key: name, ...init }));
const write = (value: string) => act(() => typeKeys(editor(), value));
const toEnd = () => act(() => void editor().commands.focus('end'));
const nodes = () => {
  const found: { id: string; label: string }[] = [];
  editor().state.doc.descendants((node) => {
    if (node.type.name === 'mention') found.push({ id: node.attrs.id, label: node.attrs.label });
  });
  return found;
};

interface Told extends CommentScreen {
  told: { userIds: string[]; key: string | undefined }[];
}

async function opened(
  options_: Parameters<typeof openCommented>[0] & { fail?: () => boolean } = {},
): Promise<Told> {
  const told: Told['told'] = [];
  const doc = await openCommented({
    ...options_,
    answer: (req: TransportRequest, pass) => {
      if (req.method === 'POST' && req.path.endsWith('/mentions')) {
        told.push({ userIds: (req.body as { userIds: string[] }).userIds, key: req.headers?.['Idempotency-Key'] });
        if (options_.fail?.()) {
          return Promise.reject(new ApiError({ status: 503, code: 'unavailable', message: 'down' }));
        }
      }
      return options_.answer ? options_.answer(req, pass) : pass();
    },
  });
  return { ...doc, told };
}

/** Types `@name` at the end of the text and takes the first person offered. */
async function mention(name: string, take = 'Enter') {
  toEnd();
  write(` @${name}`);
  await waitFor(() => expect(options()[0]).toContain(name));
  key(take);
}

const settleFor = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

describe('a mention in the text', () => {
  it('offers people without an address, keeps the focus, and puts in who is chosen', async () => {
    const doc = await opened();
    toEnd();
    write(' @');
    await waitFor(() => expect(options().length).toBeGreaterThan(1));
    expect(listbox()!.textContent).not.toContain('@rantai');
    expect(options().join()).not.toContain('Alex Morgan');
    expect(textbox().getAttribute('aria-activedescendant')).toBe(
      listbox()!.querySelector('[aria-selected="true"]')!.id,
    );
    const first = chosen();
    key('ArrowDown');
    expect(chosen()).not.toBe(first);
    key('ArrowUp');
    expect(chosen()).toBe(first);
    write('Jor');
    await waitFor(() => expect(options()).toEqual(['Jordan Lee']));
    key('Tab');
    expect(nodes()).toEqual([{ id: JORDAN_ID, label: 'Jordan Lee' }]);
    expect(listbox() === null).toBe(true);
    expect(textbox().getAttribute('aria-activedescendant')).toBeNull();
    await doc.settle();
    expect(doc.h.room.doc.getXmlFragment('default').toString()).toContain(JORDAN_ID);
  }, 20000);

  it('leaves the keys alone once closed with Escape', async () => {
    await opened();
    toEnd();
    write(' @Jor');
    await waitFor(() => expect(options()).toEqual(['Jordan Lee']));
    key('Escape');
    expect(listbox() === null).toBe(true);
    const blocks = editor().state.doc.childCount;
    key('Enter');
    expect(nodes()).toEqual([]);
    expect(editor().state.doc.childCount).toBe(blocks + 1);
  }, 20000);

  it('neither opens nor takes while an input method composes, and never in a code block', async () => {
    await opened();
    toEnd();
    write(' @Jor');
    await waitFor(() => expect(listbox() === null).toBe(false));
    act(() => void textbox().dispatchEvent(new CompositionEvent('compositionstart')));
    key('Enter', { isComposing: true });
    expect(nodes()).toEqual([]);
    act(() => void textbox().dispatchEvent(new CompositionEvent('compositionend')));
    act(() => void editor().chain().focus('end').setHardBreak().run());
    expect(listbox() === null).toBe(true);
    act(() => void textbox().dispatchEvent(new CompositionEvent('compositionstart')));
    write('@Chr');
    expect(listbox() === null).toBe(true);
    act(() => void textbox().dispatchEvent(new CompositionEvent('compositionend')));
    await waitFor(() => expect(listbox() === null).toBe(false));
    key('Escape');
    act(() => void editor().chain().focus('end').splitBlock().setCodeBlock().run());
    write('@Chr');
    await settleFor(100);
    expect(listbox() === null).toBe(true);
  }, 20000);

  it('tells the server only after the text is acknowledged', async () => {
    const doc = await opened();
    doc.h.room.holdAcks();
    await mention('Jordan');
    await doc.settle();
    await settleFor(100);
    expect(doc.told).toEqual([]);
    act(() => doc.h.room.releaseAcks());
    await doc.settle();
    await waitFor(() => expect(doc.told.length).toBe(1));
    expect(doc.told[0].userIds).toEqual([JORDAN_ID]);
    expect(doc.told[0].key).toBeTruthy();
    await mention('Chris');
    await doc.settle();
    await waitFor(() => expect(doc.told.length).toBe(2));
    expect(doc.told[1].userIds).toEqual([CHRIS_ID]);
    expect(doc.told[1].key).not.toBe(doc.told[0].key);
  }, 20000);

  it('sends two mentions of one wait together, and none that were taken out or undone', async () => {
    const doc = await opened();
    doc.h.room.holdAcks();
    await mention('Jordan');
    await mention('Chris');
    act(() => doc.h.room.releaseAcks());
    await doc.settle();
    await waitFor(() => expect(doc.told.length).toBe(1));
    expect(doc.told[0].userIds).toEqual([JORDAN_ID, CHRIS_ID]);

    doc.h.room.holdAcks();
    // Undo would else take back everything typed in the last half second.
    yUndoPluginKey.getState(editor().state)!.undoManager.stopCapturing();
    await mention('David');
    act(() => void editor().commands.undo());
    await mention('Jordan');
    const end = editor().state.doc.content.size - 1;
    act(() => void editor().commands.deleteRange({ from: end - 2, to: end }));
    expect(nodes().length).toBe(2);
    act(() => doc.h.room.releaseAcks());
    await doc.settle();
    await settleFor(100);
    expect(doc.told.length).toBe(1);
  }, 20000);

  it('tells once of a person whose mention was written anew by a split before it', async () => {
    const doc = await opened();
    await mention('Chris');
    await doc.settle();
    await waitFor(() => expect(doc.told.length).toBe(1));
    const lastMention = () => {
      let found = 0;
      editor().state.doc.descendants((node, pos) => {
        if (node.type.name === 'mention') found = pos;
      });
      return found;
    };
    doc.h.room.holdAcks();
    await mention('Jordan');
    // The earlier mention keeps the old paragraph, so this one is written into a new one.
    act(() => void editor().chain().setTextSelection(lastMention()).splitBlock().run());
    act(() => doc.h.room.releaseAcks());
    await doc.settle();
    await settleFor(100);
    expect(doc.told.map((sent) => sent.userIds)).toEqual([[CHRIS_ID], [JORDAN_ID]]);
  }, 20000);

  it('tells once of a person whose paragraph was put in a quote before the server had it', async () => {
    const doc = await opened();
    doc.h.room.holdAcks();
    await mention('Jordan');
    act(() => void editor().chain().setBlockquote().run());
    act(() => doc.h.room.releaseAcks());
    await doc.settle();
    await settleFor(100);
    expect(doc.told.map((sent) => sent.userIds)).toEqual([[JORDAN_ID]]);
  }, 20000);

  it('never tells of a pasted mention', async () => {
    // The app pastes plain text for now, which cannot hold a mention. A part that keeps what was
    // copied, as this one does, can.
    (DOC_PARTS as DocPart[]).push({
      name: 'rich-paste',
      extensions: () => [
        Extension.create({
          addProseMirrorPlugins: () => [
            new Plugin({
              props: {
                handlePaste(view, _event, slice) {
                  view.dispatch(view.state.tr.replaceSelection(slice).setMeta('paste', true));
                  return true;
                },
              },
            }),
          ],
        }),
      ],
    });
    const doc = await opened();
    doc.h.room.holdAcks();
    await mention('Jordan');
    const html = `<span data-type="mention" data-id="${CHRIS_ID}" data-label="Chris Walker">@Chris Walker</span>`;
    act(() => pasteText(editor(), '@Chris Walker', html));
    expect(nodes().map((node) => node.id)).toEqual([JORDAN_ID, CHRIS_ID]);
    act(() => doc.h.room.releaseAcks());
    await doc.settle();
    await settleFor(100);
    // The chosen one is told, so the pasted one had its chance in the same request.
    expect(doc.told.map((sent) => sent.userIds)).toEqual([[JORDAN_ID]]);
  }, 20000);

  it('tries again with the same key', async () => {
    let failures = 1;
    const doc = await opened({ fail: () => failures-- > 0 });
    await mention('Jordan');
    await doc.settle();
    await waitFor(() => expect(doc.told.length).toBe(2), { timeout: 5000 });
    expect(doc.told[1]).toEqual(doc.told[0]);
  }, 20000);

  it.each(['commenter', 'viewer'] as const)('offers nothing to a %s', async (role) => {
    const doc = await opened({ before: (h) => h.room.setRole(ALEX_ID, role) });
    toEnd();
    write(' @Jor');
    await settleFor(100);
    expect(listbox() === null).toBe(true);
    expect(doc.requests.some((request) => request.includes('mention-candidates'))).toBe(false);
  }, 20000);
});

describe('a mention in a comment', () => {
  const field = () => screen.getByRole('textbox', { name: 'Comment' }) as HTMLTextAreaElement;

  async function composing(options_: Parameters<typeof opened>[0] = {}) {
    const bodies: unknown[] = [];
    const doc = await opened({
      ...options_,
      answer: (req, pass) => {
        if (req.method === 'POST' && req.path.endsWith('/comment-threads')) bodies.push(req.body);
        return options_?.answer ? options_.answer(req, pass) : pass();
      },
    });
    selectWords('booked');
    await userEvent.click(await screen.findByRole('button', { name: 'Comment on the selection' }));
    return { ...doc, bodies };
  }

  it('puts the name in the text and its id in the request, for a commenter too', async () => {
    const doc = await composing({ before: (h) => h.room.setRole(ALEX_ID, 'commenter') });
    await userEvent.type(field(), 'Ask @Jor');
    await waitFor(() => expect(options()).toEqual(['Jordan Lee']));
    expect(field().getAttribute('aria-activedescendant')).toBe(listbox()!.querySelector('[role="option"]')!.id);
    await userEvent.keyboard('{Enter}');
    expect(field().value).toBe('Ask @Jordan Lee ');
    expect(listbox() === null).toBe(true);
    await userEvent.type(field(), 'today');
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(panel()!.textContent).toContain('Ask @Jordan Lee today'));
    expect(doc.bodies).toMatchObject([{ body: 'Ask @Jordan Lee today', mentionUserIds: [JORDAN_ID] }]);
    expect(doc.requests.some((r) => r.includes('mention-candidates?scope=comments'))).toBe(true);
  }, 20000);

  it('sends the same comment under the same key, whatever order its people were picked in', async () => {
    let down = true;
    const doc = await composing({
      answer: (req, pass) =>
        down && req.method === 'POST' ? Promise.reject(new ApiError({ status: 503, code: 'unavailable', message: 'down' })) : pass(),
    });
    const pick = async (typed: string, at?: number) => {
      const place = at === undefined ? {} : { initialSelectionStart: at, initialSelectionEnd: at };
      await userEvent.type(field(), typed, place);
      await waitFor(() => expect(options().length).toBe(1));
      await userEvent.keyboard('{Enter}');
    };
    const send = () => userEvent.keyboard('{Control>}{Enter}{/Control}');
    await pick('@Jor');
    await pick('@Chr');
    const body = field().value;
    await send();
    await screen.findByRole('button', { name: 'Try again' });
    // The same text again, with Jordan picked last.
    fireEvent.change(field(), { target: { value: body.replace('@Jordan Lee ', '') } });
    await pick('@Jor', 0);
    expect(field().value).toBe(body);
    down = false;
    await send();
    await waitFor(() => expect(doc.bodies.length).toBe(2));
    const sorted = [JORDAN_ID, CHRIS_ID].sort();
    expect(doc.bodies).toMatchObject([{ mentionUserIds: sorted }, { mentionUserIds: sorted }]);
    expect(doc.keys.at(-1)).toBe(doc.keys.at(-2)!);
  }, 20000);

  it('closes only the list on Escape and does not open it while composing', async () => {
    await composing();
    await userEvent.type(field(), '@Jor');
    await waitFor(() => expect(listbox() === null).toBe(false));
    await userEvent.keyboard('{Escape}');
    expect(listbox() === null).toBe(true);
    expect(field().value).toBe('@Jor');
    fireEvent.change(field(), { target: { value: '' } });
    fireEvent.compositionStart(field());
    fireEvent.change(field(), { target: { value: '@Ma' } });
    await settleFor(100);
    expect(listbox() === null).toBe(true);
    fireEvent.compositionEnd(field());
    await waitFor(() => expect(listbox() === null).toBe(false));
  }, 20000);

  it('follows the next page of people, also after an empty one', async () => {
    await composing({
      answer: async (req, pass) => {
        if (!req.path.includes('mention-candidates')) return pass();
        if (!req.path.includes('cursor=')) return { data: [], nextCursor: 'more' };
        return { data: [{ id: JORDAN_ID, displayName: 'Jordan Lee', isGuest: false }], nextCursor: null };
      },
    });
    await userEvent.type(field(), '@');
    await waitFor(() => expect(options()).toEqual(['Jordan Lee']));
    expect(listbox()!.querySelector('[role="option"] .user-avatar')).toBeTruthy();
  }, 20000);

  it('closes the mention list when sending clears the comment box', async () => {
    const doc = await composing();
    await userEvent.type(field(), 'Hello @Jor');
    await waitFor(() => expect(options()).toEqual(['Jordan Lee']));
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(doc.bodies.length).toBe(1));
    await waitFor(() => expect(listbox() === null).toBe(true));
  }, 20000);

  it('ignores Ctrl+Enter with keyCode 229 during IME composition', async () => {
    const doc = await composing();
    await userEvent.type(field(), 'Composing text');
    fireEvent.keyDown(field(), { key: 'Enter', ctrlKey: true, keyCode: 229 });
    await settleFor(60);
    expect(doc.bodies.length).toBe(0);
    expect(field().value).toBe('Composing text');
  }, 20000);
});
