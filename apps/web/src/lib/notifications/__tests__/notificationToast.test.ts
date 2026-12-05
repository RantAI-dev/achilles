import { beforeEach, describe, expect, it, mock } from 'bun:test';
import type { NotificationView } from '../../../components/notifications/types';
import { NOTIFICATION_TOAST_DURATION_MS, showNotificationToast } from '../notificationToast';

const customMock = mock(() => 'toast-id');
const toastMock = { custom: customMock, dismiss: mock(() => {}) } as unknown as typeof import('sonner').toast;

function makeNotification(overrides: Partial<NotificationView> = {}): NotificationView {
  return {
    id: 'notif-42',
    recipientId: 'user-1',
    kind: 'chat_mention',
    source: 'chat',
    actorId: 'actor-1',
    target: { type: 'conversation', id: 'conv-9', parentId: null },
    preview: 'Please review the proposal',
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

describe('showNotificationToast', () => {
  beforeEach(() => {
    customMock.mockClear();
  });

  it('does not call the toast for a silent notification', () => {
    showNotificationToast(
      makeNotification({ isSilent: true }),
      { name: 'Alice', avatarUrl: null },
      () => {},
      { notify: toastMock }
    );
    expect(customMock).not.toHaveBeenCalled();
  });

  it('does not call the toast for a restricted notification', () => {
    showNotificationToast(
      makeNotification({ isRestricted: true }),
      { name: 'Alice', avatarUrl: null },
      () => {},
      { notify: toastMock }
    );
    expect(customMock).not.toHaveBeenCalled();
  });

  it('renders a chat toast keyed by conversation with the 6s duration and no Open action', () => {
    const onOpen = mock(() => {});
    showNotificationToast(
      makeNotification({
        id: 'notif-99',
        kind: 'chat_dm',
        target: { type: 'conversation', id: 'conv-9', parentId: null },
        preview: 'Ready to ship',
      }),
      { name: 'Bob', avatarUrl: null },
      onOpen,
      { notify: toastMock }
    );

    expect(customMock).toHaveBeenCalledTimes(1);
    const [render, options] = customMock.mock.calls[0] as unknown as [
      (id: string) => { props: Record<string, unknown> },
      { id: string; duration?: number },
    ];
    expect(options.id).toBe('conv-9');
    expect(options.duration).toBe(NOTIFICATION_TOAST_DURATION_MS);
    expect(options.duration).toBe(6000);
    expect((options as { action?: unknown }).action).toBeUndefined();

    const body = render('toast-id');
    expect(body.props.name).toBe('Bob');
    expect(body.props.snippet).toBe('Ready to ship');
    expect(body.props.count).toBe(1);
    expect(body.props.channelLabel).toBeNull();
  });

  it('keys non-chat toasts by notification id with the same 6s duration', () => {
    showNotificationToast(
      makeNotification({ kind: 'task_assigned', target: { type: 'item', id: 'task-1', parentId: null } }),
      { name: 'Bob', avatarUrl: null },
      () => {},
      { notify: toastMock }
    );

    expect(customMock).toHaveBeenCalledTimes(1);
    const [, options] = customMock.mock.calls[0] as unknown as [
      unknown,
      { id: string; duration?: number },
    ];
    expect(options.id).toBe('notif-42');
    expect(options.duration).toBe(6000);
  });

  it('shows the channel label and the server count once more than one message arrived', () => {
    showNotificationToast(
      makeNotification({ kind: 'chat_dm', count: 3, preview: 'Latest of three' }),
      { name: 'Bob', avatarUrl: null },
      () => {},
      { notify: toastMock, resolveConversationLabel: () => '#Design' }
    );

    const [render] = customMock.mock.calls[0] as unknown as [
      (id: string) => { props: Record<string, unknown> },
      unknown,
    ];
    const body = render('toast-id');
    expect(body.props.name).toBe('Bob');
    expect(body.props.channelLabel).toBe('#Design');
    expect(body.props.count).toBe(3);
    expect(body.props.snippet).toBe('Latest of three');
  });

  it('falls back to Someone when the actor is missing', () => {
    showNotificationToast(
      makeNotification({ kind: 'chat_dm', actorId: null }),
      null,
      () => {},
      { notify: toastMock }
    );

    const [render] = customMock.mock.calls[0] as unknown as [
      (id: string) => { props: Record<string, unknown> },
      unknown,
    ];
    expect(render('toast-id').props.name).toBe('Someone');
  });

  it('titles a thread reply like the list, keyed by the thread root', () => {
    showNotificationToast(
      makeNotification({
        id: 'reply-row-1',
        kind: 'chat_thread_reply',
        count: 1,
        target: { type: 'message', id: 'root-1', parentId: 'conv-9' },
        preview: 'an answer',
      }),
      { name: 'Bob', avatarUrl: null },
      () => {},
      { notify: toastMock }
    );

    expect(customMock).toHaveBeenCalledTimes(1);
    const [render, options] = customMock.mock.calls[0] as unknown as [
      (id: string) => { props: Record<string, unknown> },
      { id: string; duration?: number },
    ];
    expect(options.id).toBe('thread:root-1');
    const body = render('toast-id');
    expect(body.props.name).toBe('Bob replied in a thread');
    expect(body.props.snippet).toBe('an answer');
    expect(body.props.count).toBe(1);
  });

  it('titles stacked thread replies by count, not by name', () => {
    showNotificationToast(
      makeNotification({
        id: 'reply-row-1',
        kind: 'chat_thread_reply',
        count: 3,
        target: { type: 'message', id: 'root-1', parentId: 'conv-9' },
        preview: 'latest answer',
      }),
      { name: 'Bob', avatarUrl: null },
      () => {},
      { notify: toastMock }
    );

    const [render] = customMock.mock.calls[0] as unknown as [
      (id: string) => { props: Record<string, unknown> },
      unknown,
    ];
    const body = render('toast-id');
    expect(body.props.name).toBe('3 new replies in a thread');
    expect(body.props.snippet).toBe('latest answer');
    expect(body.props.count).toBe(1);
  });

  it('titles a reaction toast and keys it by the notification id', () => {
    showNotificationToast(
      makeNotification({
        id: 'reaction-row-1',
        kind: 'chat_reaction',
        target: { type: 'message', id: 'msg-5', parentId: 'conv-9' },
        preview: '👍 Ship it',
      }),
      { name: 'Bob', avatarUrl: null },
      () => {},
      { notify: toastMock }
    );

    expect(customMock).toHaveBeenCalledTimes(1);
    const [render, options] = customMock.mock.calls[0] as unknown as [
      (id: string) => { props: Record<string, unknown> },
      { id: string },
    ];
    expect(options.id).toBe('reaction-row-1');
    const body = render('toast-id');
    expect(body.props.name).toBe('Bob reacted to your message');
    expect(body.props.snippet).toBe('👍 Ship it');
    expect(body.props.count).toBe(1);
  });
});
