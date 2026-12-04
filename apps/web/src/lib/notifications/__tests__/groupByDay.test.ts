import { describe, expect, it } from 'bun:test';
import type { NotificationView } from '../../../components/notifications/types';
import { groupByDay } from '../groupByDay';

function makeNotification(
  id: string,
  occurredAt: Date,
  overrides: Partial<NotificationView> = {}
): NotificationView {
  const iso = occurredAt.toISOString();
  return {
    id,
    recipientId: 'user-1',
    kind: 'chat_mention',
    source: 'chat',
    actorId: 'actor-1',
    target: { type: 'channel', id: 'ch-1', parentId: null },
    preview: 'Hello',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: iso,
    createdAt: iso,
    ...overrides,
  };
}

describe('groupByDay', () => {
  it('groups by local calendar day with Today, Yesterday, short date, and prior-year labels', () => {
    const now = new Date(2026, 11, 4, 15, 0, 0); // Fri, 4 Dec 2026 15:00 local

    const todayLate = makeNotification('n-today-2', new Date(2026, 11, 4, 14, 30, 0));
    const todayEarly = makeNotification('n-today-1', new Date(2026, 11, 4, 8, 0, 0));
    const yesterday = makeNotification('n-yest', new Date(2026, 11, 3, 21, 0, 0));
    const sameYearOlder = makeNotification('n-dec1', new Date(2026, 11, 1, 10, 0, 0));
    const priorYear = makeNotification('n-2025', new Date(2025, 11, 1, 9, 0, 0));

    const groups = groupByDay(
      [priorYear, todayEarly, sameYearOlder, yesterday, todayLate],
      now
    );

    expect(groups.map((g) => ({ key: g.key, label: g.label }))).toEqual([
      { key: '2026-12-04', label: 'Today' },
      { key: '2026-12-03', label: 'Yesterday' },
      { key: '2026-12-01', label: 'Tue, 1 Dec' },
      { key: '2025-12-01', label: 'Mon, 1 Dec, 2025' },
    ]);

    expect(groups[0].items.map((n) => n.id)).toEqual(['n-today-2', 'n-today-1']);
  });

  it('breaks equal occurredAt ties by id descending', () => {
    const now = new Date(2026, 11, 4, 15, 0, 0);
    const sameTime = new Date(2026, 11, 4, 11, 0, 0);

    const a = makeNotification('notif-a', sameTime);
    const c = makeNotification('notif-c', sameTime);
    const b = makeNotification('notif-b', sameTime);

    const groups = groupByDay([a, c, b], now);
    expect(groups).toHaveLength(1);
    expect(groups[0].items.map((n) => n.id)).toEqual(['notif-c', 'notif-b', 'notif-a']);
  });

  it('returns an empty array for empty input', () => {
    expect(groupByDay([], new Date(2026, 11, 4, 12, 0, 0))).toEqual([]);
  });

  it('puts rows with invalid occurredAt and createdAt in one trailing "Unknown date" group', () => {
    const now = new Date(2026, 11, 4, 15, 0, 0);
    const valid = makeNotification('n-valid', new Date(2026, 11, 3, 10, 0, 0));
    const badA = makeNotification('n-bad-a', new Date(2026, 11, 3, 10, 0, 0), {
      occurredAt: 'not-a-date',
      createdAt: 'not-a-date',
    });
    const badB = makeNotification('n-bad-b', new Date(2026, 11, 3, 10, 0, 0), {
      occurredAt: 'not-a-date',
      createdAt: 'not-a-date',
    });

    const groups = groupByDay([badA, valid, badB], now);

    expect(groups.map((g) => ({ key: g.key, label: g.label }))).toEqual([
      { key: '2026-12-03', label: 'Yesterday' },
      { key: 'unknown', label: 'Unknown date' },
    ]);
    expect(groups[1].items.map((n) => n.id)).toEqual(['n-bad-b', 'n-bad-a']);
  });
});
