import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ChatMessage } from '../../../chat/mentionBuzzTypes';
import { RoomArchivedProvider } from '../../../chat/ArchivedRoom';
import { MessageContextMenu } from '../../../chat/MessageContextMenu';
import { asPhone } from '../../../chat/__tests__/asPhone';

const message = {
  id: 'm1',
  body: 'Launch checklist is ready',
  attachments: [],
  reactions: [],
  createdAt: '2026-12-04T09:00:00.000Z',
} as ChatMessage;
const touch = { pointerId: 1, pointerType: 'touch', isPrimary: true, bubbles: true };
let restore = () => {};

beforeEach(() => {
  restore = asPhone();
});
afterEach(() => {
  cleanup();
  restore();
});

function mount(actions: Parameters<typeof MessageContextMenu>[0]['onCreateWork'] extends never ? never : {
  onCreateWork?: () => void;
  onLinkExistingWork?: () => void;
}) {
  render(
    <RoomArchivedProvider archived={false}>
      <MessageContextMenu
        message={message}
        onReply={() => {}}
        onCreateWork={actions.onCreateWork}
        onLinkExistingWork={actions.onLinkExistingWork}
      >
        <div data-testid="message-bubble">{message.body}</div>
      </MessageContextMenu>
    </RoomArchivedProvider>
  );
  return screen.getByTestId('message-bubble');
}

async function hold(bubble: HTMLElement) {
  fireEvent.pointerDown(bubble, { ...touch, clientX: 120, clientY: 200 });
  await act(() => new Promise((resolve) => setTimeout(resolve, 420)));
  fireEvent.pointerUp(bubble, { ...touch, clientX: 120, clientY: 200 });
  await act(() => new Promise((resolve) => setTimeout(resolve, 90)));
}

describe('Chat message Work actions on phone and keyboard', () => {
  it('shows Create work and Link existing work in the phone hold menu and runs them', async () => {
    const onCreateWork = mock(() => {});
    const onLinkExistingWork = mock(() => {});
    const bubble = mount({ onCreateWork, onLinkExistingWork });
    await hold(bubble);
    expect(screen.getByRole('button', { name: 'Create work' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Link existing work' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create work' }));
    expect(onCreateWork).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expectAbsent(screen.queryByRole('button', { name: 'Create work' }));
    await hold(bubble);
    fireEvent.click(screen.getByRole('button', { name: 'Link existing work' }));
    expect(onLinkExistingWork).toHaveBeenCalledTimes(1);
  });

  it('shows disabled Work menu rows with the server reason', async () => {
    render(
      <RoomArchivedProvider archived={false}>
        <MessageContextMenu
          message={message}
          onCreateWork={undefined}
          onLinkExistingWork={undefined}
          workDisabledReason="Work is not available on this server yet."
        >
          <div data-testid="message-bubble">{message.body}</div>
        </MessageContextMenu>
      </RoomArchivedProvider>
    );
    const bubble = screen.getByTestId('message-bubble');
    await hold(bubble);
    const create = screen.getByRole('button', { name: 'Create work' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(screen.getByText('Work is not available on this server yet.')).toBeTruthy();
  });
});
