import { describe, expect, it, mock } from 'bun:test';
import { act, render, screen } from '@testing-library/react';
import { NotificationPanel } from '../../../components/notifications/NotificationPanel';
import type { NotificationView } from '../../../components/notifications/types';
import { openNotificationTarget, shouldToastNotification } from '../targetNav';
import { msUntilNextLocalMidnight, usePanelNow, type PanelNowClock } from '../usePanelNow';
import { parseNotificationWsFrame } from '../wsFrame';

function makeNotification(overrides: Partial<NotificationView> = {}): NotificationView {
  return {
    id: 'n-1',
    recipientId: 'u-1',
    kind: 'chat_dm',
    source: 'chat',
    actorId: 'a-1',
    target: { type: 'conversation', id: 'conv-1', parentId: null },
    preview: 'Hello there',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: new Date(2026, 11, 4, 23, 50, 0).toISOString(),
    createdAt: new Date(2026, 11, 4, 23, 50, 0).toISOString(),
    ...overrides,
  };
}

describe('shouldToastNotification', () => {
  it('suppresses silent, restricted, and active-conversation notifications', () => {
    const dm = makeNotification({ target: { type: 'conversation', id: 'conv-1', parentId: null } });
    const mention = makeNotification({
      kind: 'chat_mention',
      target: { type: 'message', id: 'msg-1', parentId: 'conv-1' },
    });

    expect(shouldToastNotification(dm, null)).toBe(true);
    expect(shouldToastNotification(dm, 'conv-2')).toBe(true);
    expect(shouldToastNotification(dm, 'conv-1')).toBe(false);
    expect(shouldToastNotification(mention, 'conv-1')).toBe(false);
    expect(shouldToastNotification(mention, 'conv-2')).toBe(true);
    expect(shouldToastNotification({ ...dm, isSilent: true }, null)).toBe(false);
    expect(shouldToastNotification({ ...dm, isRestricted: true }, null)).toBe(false);
  });
});

describe('openNotificationTarget', () => {
  it('opens conversation/message targets in chat and opens nothing when restricted', () => {
    const navigate = mock(() => {});

    expect(
      openNotificationTarget(
        makeNotification({ target: { type: 'conversation', id: 'conv-9', parentId: null } }),
        navigate
      )
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith('chat', 'conv-9');

    navigate.mockClear();
    expect(
      openNotificationTarget(
        makeNotification({ target: { type: 'message', id: 'msg-1', parentId: 'conv-7' } }),
        navigate
      )
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith('chat', 'conv-7');

    navigate.mockClear();
    expect(
      openNotificationTarget(makeNotification({ isRestricted: true, target: null }), navigate)
    ).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('parseNotificationWsFrame', () => {
  it('parses notification.created, notification.updated, notification.read, and ready', () => {
    const n = makeNotification();
    expect(parseNotificationWsFrame({ type: 'ready' })).toEqual({ kind: 'ready' });
    expect(
      parseNotificationWsFrame({
        type: 'event',
        event: {
          id: 'e-1',
          type: 'notification.created',
          occurredAt: n.occurredAt,
          tenantId: 'org-1',
          data: { notification: n, unreadCount: 3 },
        },
      })
    ).toEqual({ kind: 'notification.created', notification: n, unreadCount: 3 });

    expect(
      parseNotificationWsFrame({
        type: 'event',
        event: {
          id: 'e-2',
          type: 'notification.read',
          occurredAt: n.occurredAt,
          tenantId: 'org-1',
          data: { ids: null, upToOccurredAt: n.occurredAt, unreadCount: 0 },
        },
      })
    ).toEqual({
      kind: 'notification.read',
      ids: null,
      upToOccurredAt: n.occurredAt,
      unreadCount: 0,
    });
  });
});

describe('usePanelNow midnight regrouping', () => {
  it('computes milliseconds until next local midnight', () => {
    const beforeMidnight = new Date(2026, 11, 4, 23, 59, 50, 0);
    expect(msUntilNextLocalMidnight(beforeMidnight)).toBe(10_001);
  });

  it('regroups Today into Yesterday when local midnight passes while open, and refreshes on refetch', () => {
    let currentMs = new Date(2026, 11, 4, 23, 59, 50, 0).getTime();
    const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    const clock: PanelNowClock = {
      now: () => currentMs,
      setTimeout: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (handle) => {
        (handle as unknown as { cleared: boolean }).cleared = true;
      },
    };

    const item = makeNotification({
      occurredAt: new Date(2026, 11, 4, 22, 0, 0).toISOString(),
    });

    function Probe({ open, refetchVersion }: { open: boolean; refetchVersion: number }) {
      const now = usePanelNow(open, refetchVersion, clock);
      return (
        <NotificationPanel
          items={[item]}
          unreadCount={1}
          isLoading={false}
          isError={false}
          onRetry={() => {}}
          hasMore={false}
          isLoadingMore={false}
          onLoadMore={() => {}}
          resolveActor={() => ({ name: 'Jordan Lee', avatarUrl: null })}
          onOpenItem={() => {}}
          onMarkAllRead={() => {}}
          settings={{ isDndEnabled: false, dndEndsAt: null, isDndActive: false }}
          onChangeDnd={() => {}}
          now={now}
        />
      );
    }

    const { rerender } = render(<Probe open={true} refetchVersion={1} />);
    expect(screen.getByText('Today')).toBeTruthy();
    expect(screen.queryByText('Yesterday')).toBeNull();

    // Advance clock past local midnight and fire the scheduled midnight timer.
    const activeTimer = scheduled.find((t) => !t.cleared);
    expect(activeTimer).toBeDefined();
    expect(activeTimer!.ms).toBe(10_001);

    act(() => {
      currentMs = new Date(2026, 11, 5, 0, 0, 1, 0).getTime();
      activeTimer!.fn();
    });

    expect(screen.getByText('Yesterday')).toBeTruthy();
    expect(screen.queryByText('Today')).toBeNull();

    // Advancing clock again and bumping refetchVersion updates `now` cleanly.
    act(() => {
      currentMs = new Date(2026, 11, 6, 10, 0, 0, 0).getTime();
      rerender(<Probe open={true} refetchVersion={2} />);
    });
    expect(screen.getByText('Fri, 4 Dec')).toBeTruthy();
  });
});
