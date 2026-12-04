import { afterEach, describe, expect, it, mock } from 'bun:test';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NotificationCenter } from '../NotificationCenter';
import type { NotificationView } from '../types';

const originalMatchMedia = window.matchMedia;

function setMatchMedia(matches: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: query === '(max-width: 640px)' ? matches : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function makeNotification(id = 'n-1'): NotificationView {
  const iso = new Date(2026, 11, 4, 11, 30, 0).toISOString();
  return {
    id,
    recipientId: 'u-1',
    kind: 'chat_mention',
    source: 'chat',
    actorId: 'a-1',
    target: { type: 'channel', id: 'ch-1', parentId: null },
    preview: 'Check the release notes',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: iso,
    createdAt: iso,
  };
}

describe('NotificationCenter', () => {
  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  it('opens the popover on desktop without marking items read', async () => {
    setMatchMedia(false);
    const user = userEvent.setup();
    const onMarkAllRead = mock(() => {});
    const onOpenItem = mock(() => {});

    render(
      <NotificationCenter
        items={[makeNotification()]}
        unreadCount={1}
        isLoading={false}
        isError={false}
        onRetry={() => {}}
        hasMore={false}
        isLoadingMore={false}
        onLoadMore={() => {}}
        resolveActor={() => ({ name: 'Bob', avatarUrl: null })}
        onOpenItem={onOpenItem}
        onMarkAllRead={onMarkAllRead}
        settings={{ isDndEnabled: false, dndEndsAt: null, isDndActive: false }}
        onChangeDnd={() => {}}
        now={new Date(2026, 11, 4, 12, 0, 0)}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Notifications, 1 unread' }));

    expect(await screen.findByRole('heading', { name: 'Notifications' })).toBeTruthy();
    expect(screen.getByText('Bob mentioned you')).toBeTruthy();
    expect(onMarkAllRead).not.toHaveBeenCalled();
    expect(onOpenItem).not.toHaveBeenCalled();
  });

  it('uses a bottom drawer on narrow viewports', async () => {
    setMatchMedia(true);
    const user = userEvent.setup();

    render(
      <NotificationCenter
        items={[]}
        unreadCount={0}
        isLoading={false}
        isError={false}
        onRetry={() => {}}
        hasMore={false}
        isLoadingMore={false}
        onLoadMore={() => {}}
        resolveActor={() => null}
        onOpenItem={() => {}}
        onMarkAllRead={() => {}}
        settings={null}
        onChangeDnd={() => {}}
        now={new Date(2026, 11, 4, 12, 0, 0)}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Notifications' }));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toBeTruthy();
    expect(screen.getByText("You're all caught up.")).toBeTruthy();
  });
});
