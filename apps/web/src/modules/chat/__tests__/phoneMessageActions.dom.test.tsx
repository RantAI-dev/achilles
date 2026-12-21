// Touch has no hover, so holding a message opens its actions and pulling it right replies.
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expectAbsent } from '../../../test/expectAbsent';
import { RoomArchivedProvider } from '../ArchivedRoom';
import { MessageContextMenu, type MessageMenuActions } from '../MessageContextMenu';
import type { ChatMessage } from '../mentionBuzzTypes';
import { asPhone } from './asPhone';

const message = { id: 'm1', body: 'Numbers are in the deck' } as ChatMessage;
// A real first finger is primary; the gestures ignore any other pointer.
const touch = { pointerId: 1, pointerType: 'touch', isPrimary: true, bubbles: true };
let restore = () => {};

beforeEach(() => {
  restore = asPhone();
});
afterEach(() => {
  cleanup();
  restore();
});

function mount(actions: MessageMenuActions, archived = false) {
  render(
    <RoomArchivedProvider archived={archived}>
      <MessageContextMenu message={message} {...actions}>
        <div data-testid="message-bubble">
          <a href="#doc">{message.body}</a>
        </div>
      </MessageContextMenu>
    </RoomArchivedProvider>
  );
  return screen.getByTestId('message-bubble');
}

async function hold(bubble: HTMLElement) {
  fireEvent.pointerDown(bubble, { ...touch, clientX: 120, clientY: 200 });
  await act(() => new Promise((r) => setTimeout(r, 420)));
  fireEvent.pointerUp(bubble, { ...touch, clientX: 120, clientY: 200 });
  // The release itself must not pick what opened under the finger.
  await act(() => new Promise((r) => setTimeout(r, 90)));
}

function pull(bubble: HTMLElement, from: number, by: number) {
  fireEvent.pointerDown(bubble, { ...touch, clientX: from, clientY: 200 });
  fireEvent.pointerMove(bubble, { ...touch, clientX: from + 12, clientY: 200 });
  fireEvent.pointerMove(bubble, { ...touch, clientX: from + by, clientY: 202 });
  fireEvent.pointerUp(bubble, { ...touch, clientX: from + by, clientY: 202 });
}

describe('a message on a phone', () => {
  it('opens its actions when held, and reacts from there', async () => {
    const onReact = mock(() => {});
    const bubble = mount({ onReply: () => {}, onReact, onTogglePin: () => {}, onBuzz: () => {} });
    await hold(bubble);
    for (const name of ['Reply', 'Copy text', 'Pin message', 'Buzz']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('button', { name: '👍' }));
    expect(onReact).toHaveBeenCalledWith('👍');
    // Compared as a boolean: printing a live element on a retry takes gigabytes.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Copy text' }) === null).toBe(true));
  });

  it('offers only Copy in an archived room', async () => {
    const bubble = mount({ onReply: () => {}, onReact: () => {}, onTogglePin: () => {} }, true);
    await hold(bubble);
    expect(screen.getByRole('button', { name: 'Copy text' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Reply' }));
    expectAbsent(screen.queryByRole('group', { name: 'Reactions' }));
  });

  it('replies when pulled far enough, and not from the screen edge or on a short pull', () => {
    const onReply = mock(() => {});
    const bubble = mount({ onReply });
    pull(bubble, 120, 40);
    pull(bubble, 10, 120);
    expect(onReply).not.toHaveBeenCalled();
    pull(bubble, 120, 90);
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(bubble.style.translate).toBe('');
  });

  it('opens from the keyboard and from a screen reader', async () => {
    const onReply = mock(() => {});
    mount({ onReply });
    fireEvent.click(screen.getByRole('button', { name: 'Message actions' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reply' }));
    expect(onReply).toHaveBeenCalledTimes(1);
  });

  it('opens on a right click, for a mouse in a narrow window', async () => {
    const bubble = mount({ onReply: () => {} });
    fireEvent.pointerDown(bubble, { pointerId: 1, pointerType: 'mouse', button: 2, bubbles: true });
    fireEvent.contextMenu(bubble);
    expect((await screen.findByRole('button', { name: 'Copy text' })) !== null).toBe(true);
  });

  it('can be held again when the first lift never reached the message', async () => {
    const onReply = mock(() => {});
    const bubble = mount({ onReply });
    fireEvent.pointerDown(bubble, { ...touch, clientX: 120, clientY: 200 });
    await act(() => new Promise((r) => setTimeout(r, 420)));
    pull(bubble, 120, 90);
    expect(onReply).toHaveBeenCalledTimes(1);
  });
});
