import { describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { act, render, screen } from '@testing-library/react';
import { NotificationPanel } from '../../../components/notifications/NotificationPanel';
import type { NotificationView } from '../../../components/notifications/types';
import { msUntilNextLocalMidnight, usePanelNow, type PanelNowClock } from '../usePanelNow';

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
    expectAbsent(screen.queryByText('Yesterday'));

    // Advance clock past local midnight and fire the scheduled midnight timer.
    const activeTimer = scheduled.find((t) => !t.cleared);
    expect(activeTimer).toBeDefined();
    expect(activeTimer!.ms).toBe(10_001);

    act(() => {
      currentMs = new Date(2026, 11, 5, 0, 0, 1, 0).getTime();
      activeTimer!.fn();
    });

    expect(screen.getByText('Yesterday')).toBeTruthy();
    expectAbsent(screen.queryByText('Today'));

    // Advancing clock again and bumping refetchVersion updates `now` cleanly.
    act(() => {
      currentMs = new Date(2026, 11, 6, 10, 0, 0, 0).getTime();
      rerender(<Probe open={true} refetchVersion={2} />);
    });
    expect(screen.getByText('Fri, 4 Dec')).toBeTruthy();
  });
});
