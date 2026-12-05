import { describe, expect, it } from 'bun:test';
import type { ActorView, NotificationView } from '../../../components/notifications/types';
import { showDesktopNotification } from '../desktopNotify';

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
    kind: 'chat_dm',
    source: 'chat',
    actorId: 'a-1',
    target: { type: 'conversation', id: 'conv-1', parentId: null },
    preview: 'Meet at 10?',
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

describe('showDesktopNotification', () => {
  it('keeps the conversation-message alert for chat_dm: actor title, count in the body', () => {
    const shown = showDesktopNotification(
      makeNotification({ kind: 'chat_dm', count: 3, preview: 'Latest of three' }),
      ALICE,
      () => {},
      { NotificationCtor: CTOR }
    );
    expect(shown).not.toBeNull();
    expect(shown?.title).toBe('Alice Chen');
    expect(shown?.options.body).toBe('3 new messages · Latest of three');
  });

  it('renders chat_thread_reply as the actor with the preview, or the reply count', () => {
    const single = showDesktopNotification(
      makeNotification({
        kind: 'chat_thread_reply',
        count: 1,
        target: { type: 'message', id: 'root-1', parentId: 'conv-1' },
        preview: 'an answer',
      }),
      ALICE,
      () => {},
      { NotificationCtor: CTOR }
    );
    expect(single?.title).toBe('Alice Chen');
    expect(single?.options.body).toBe('an answer');

    const stacked = showDesktopNotification(
      makeNotification({
        kind: 'chat_thread_reply',
        count: 3,
        target: { type: 'message', id: 'root-1', parentId: 'conv-1' },
        preview: 'latest answer',
      }),
      ALICE,
      () => {},
      { NotificationCtor: CTOR }
    );
    expect(stacked?.title).toBe('Alice Chen');
    expect(stacked?.options.body).toBe('3 new replies · latest answer');
  });

  it('renders chat_reaction with the reacted-to title and the preview body', () => {
    const shown = showDesktopNotification(
      makeNotification({
        kind: 'chat_reaction',
        target: { type: 'message', id: 'msg-1', parentId: 'conv-1' },
        preview: '👍 Ship it',
      }),
      ALICE,
      () => {},
      { NotificationCtor: CTOR }
    );
    expect(shown?.title).toBe('Alice Chen reacted to your message');
    expect(shown?.options.body).toBe('👍 Ship it');
  });

  it('tags the OS notification with recipientId first, then the stack key', () => {
    const dm = showDesktopNotification(
      makeNotification({ kind: 'chat_dm', recipientId: 'user-7' }),
      ALICE,
      () => {},
      { NotificationCtor: CTOR }
    );
    expect(dm?.options.tag).toBe('user-7:conv-1');

    const thread = showDesktopNotification(
      makeNotification({
        kind: 'chat_thread_reply',
        recipientId: 'user-7',
        target: { type: 'message', id: 'root-9', parentId: 'conv-1' },
      }),
      ALICE,
      () => {},
      { NotificationCtor: CTOR }
    );
    expect(thread?.options.tag).toBe('user-7:thread:root-9');

    const reaction = showDesktopNotification(
      makeNotification({
        id: 'reaction-row-1',
        kind: 'chat_reaction',
        recipientId: 'user-7',
        target: { type: 'message', id: 'msg-1', parentId: 'conv-1' },
      }),
      ALICE,
      () => {},
      { NotificationCtor: CTOR }
    );
    expect(reaction?.options.tag).toBe('user-7:reaction-row-1');
  });
});
