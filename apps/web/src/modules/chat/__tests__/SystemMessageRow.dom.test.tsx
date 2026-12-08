import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import type { ChatMessage } from '../mentionBuzzTypes';
import { SystemMessageRow } from '../SystemMessageRow';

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
      />
    );
    expect(screen.getByTestId('call-system-message').textContent).toBe('Call ended · 12:04');
    expect(container.querySelector('svg.lucide-phone')).not.toBeNull();
    expect(container.querySelector('svg.lucide-video')).toBeNull();
  });

  it('shows a video call with the video icon', () => {
    const { container } = render(
      <SystemMessageRow
        message={systemMessage({ type: 'call_ended', actorId: 'a', userIds: [], mediaKind: 'video', durationSeconds: 60 })}
      />
    );
    expect(screen.getByTestId('call-system-message').textContent).toBe('Call ended · 1:00');
    expect(container.querySelector('svg.lucide-video')).not.toBeNull();
  });

  it('shows a missed video call from the payload, not from the server body', () => {
    render(
      <SystemMessageRow
        message={systemMessage(
          { type: 'call_missed', actorId: 'a', userIds: [], mediaKind: 'video' },
          'Missed video call from Jordan Lee.'
        )}
      />
    );
    expect(screen.getByTestId('call-system-message').textContent).toBe('Missed video call');
  });

  it('keeps the plain body for other system messages', () => {
    render(
      <SystemMessageRow
        message={systemMessage({ type: 'member_left', actorId: 'a', userIds: [] }, 'Jordan Lee left.')}
      />
    );
    expect(screen.queryByTestId('call-system-message')).toBeNull();
    expect(screen.getByTestId('system-message-row').textContent).toBe('Jordan Lee left.');
  });
});
