import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { expectAbsent } from '../../../test/expectAbsent';
import type { ChatMessage } from '../mentionBuzzTypes';
import { SystemMessageRow } from '../SystemMessageRow';

const CALLER = '0193b2c4-0000-7000-8000-00000000a001';
const CALLEE = '0193b2c4-0000-7000-8000-00000000b002';

afterEach(() => {
  cleanup();
});

function systemMessage(system: Record<string, unknown> | null, body = ''): ChatMessage {
  return {
    id: 'm-sys-1',
    kind: 'system',
    body,
    system,
    senderId: '0193b2c4-0000-7000-8000-00000000a001',
    createdAt: '2026-12-08T09:04:12.000Z',
  } as unknown as ChatMessage;
}

describe('SystemMessageRow', () => {
  it('shows an answered call with its duration and a phone icon', () => {
    const { container } = render(
      <SystemMessageRow
        message={systemMessage({ type: 'call_ended', actorId: 'a', userIds: [], mediaKind: 'audio', durationSeconds: 724 })}
        selfUserId={CALLEE}
      />
    );
    expect(screen.getByTestId('call-system-message').textContent).toBe('Call ended · 12:04');
    expect(container.querySelector('svg.lucide-phone')).not.toBeNull();
    expectAbsent(container.querySelector('svg.lucide-video'));
  });

  it('shows a video call with the video icon', () => {
    const { container } = render(
      <SystemMessageRow
        message={systemMessage({ type: 'call_ended', actorId: 'a', userIds: [], mediaKind: 'video', durationSeconds: 60 })}
        selfUserId={CALLEE}
      />
    );
    expect(screen.getByTestId('call-system-message').textContent).toBe('Call ended · 1:00');
    expect(container.querySelector('svg.lucide-video')).not.toBeNull();
  });

  it('shows a missed video call as "No answer" to the caller and "You missed" to the callee', () => {
    const message = systemMessage(
      { type: 'call_missed', actorId: CALLER, userIds: [], mediaKind: 'video' },
      'Missed video call from Jordan Lee.'
    );
    const { unmount } = render(<SystemMessageRow message={message} selfUserId={CALLER} />);
    expect(screen.getByTestId('call-system-message').textContent).toBe('No answer to your video call');
    unmount();

    render(<SystemMessageRow message={message} selfUserId={CALLEE} />);
    expect(screen.getByTestId('call-system-message').textContent).toBe('You missed a video call');
  });

  it('shows a declined audio call as "declined" to the caller and "You declined" to the callee', () => {
    const message = systemMessage({ type: 'call_declined', actorId: CALLER, userIds: [], mediaKind: 'audio' });
    const { unmount } = render(<SystemMessageRow message={message} selfUserId={CALLER} />);
    expect(screen.getByTestId('call-system-message').textContent).toBe('Audio call declined');
    unmount();

    render(<SystemMessageRow message={message} selfUserId={CALLEE} />);
    expect(screen.getByTestId('call-system-message').textContent).toBe('You declined an audio call');
  });

  it('keeps the plain body for other system messages', () => {
    render(
      <SystemMessageRow
        message={systemMessage({ type: 'member_left', actorId: 'a', userIds: [] }, 'Jordan Lee left.')}
        selfUserId={CALLEE}
      />
    );
    expectAbsent(screen.queryByTestId('call-system-message'));
    expect(screen.getByTestId('system-message-row').textContent).toBe('Jordan Lee left.');
  });
});
