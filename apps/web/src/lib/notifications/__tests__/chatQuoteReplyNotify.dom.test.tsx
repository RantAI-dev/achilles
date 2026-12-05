import { describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';
import type { ActorView, NotificationView } from '../../../components/notifications/types';
import { showDesktopNotification } from '../desktopNotify';
import { notificationStackKey } from '../notificationKeys';
import { showNotificationToast } from '../notificationToast';

class FakeNotification {
  closed = false;
  onclick: (() => void) | null = null;
  constructor(public title: string, public options: NotificationOptions) {}
  close(): void {
    this.closed = true;
  }
}

function makeNotification(overrides: Partial<NotificationView> = {}): NotificationView {
  return {
    id: 'n-1',
    recipientId: 'u-1',
    kind: 'chat_quote_reply',
    source: 'chat',
    actorId: 'a-1',
    target: { type: 'message', id: 'quote-1', parentId: 'conv-1' },
    preview: 'A quoted answer',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: '2026-12-04T08:30:00.000Z',
    createdAt: '2026-12-04T08:30:00.000Z',
    ...overrides,
  };
}

const ALICE: ActorView = { name: 'Alice Chen', avatarUrl: null };
const CTOR = FakeNotification as unknown as typeof Notification;

describe('chat_quote_reply notifications', () => {
  it('titles the OS alert "{name} replied to your message" with the preview as the body', () => {
    const shown = showDesktopNotification(makeNotification(), ALICE, () => {}, {
      NotificationCtor: CTOR,
    });
    expect(shown).not.toBeNull();
    expect(shown?.title).toBe('Alice Chen replied to your message');
    expect(shown?.options.body).toBe('A quoted answer');
  });

  it('falls back to Someone in the OS alert title when the actor is unknown', () => {
    const shown = showDesktopNotification(makeNotification(), null, () => {}, {
      NotificationCtor: CTOR,
    });
    expect(shown?.title).toBe('Someone replied to your message');
  });

  it('shows the replied-to-your-message title in the live toast, not the sender line', () => {
    const bodies: Array<(id: string) => React.ReactNode> = [];
    const spy = {
      custom: (fn: (id: string) => React.ReactNode) => {
        bodies.push(fn);
      },
    } as unknown as typeof import('sonner').toast;

    showNotificationToast(makeNotification(), ALICE, () => {}, { notify: spy });

    expect(bodies).toHaveLength(1);
    render(<>{bodies[0]('t1')}</>);
    expect(screen.getByTestId('notification-toast-name').textContent).toBe(
      'Alice Chen replied to your message'
    );
    expect(screen.getByTestId('notification-toast-snippet').textContent).toBe('A quoted answer');
  });

  it('keys the alert stack per conversation so quote replies replace per conversation', () => {
    expect(notificationStackKey(makeNotification())).toBe('conv-1');
    expect(
      notificationStackKey(
        makeNotification({ target: { type: 'message', id: 'quote-2', parentId: 'conv-2' } })
      )
    ).toBe('conv-2');
  });
});
