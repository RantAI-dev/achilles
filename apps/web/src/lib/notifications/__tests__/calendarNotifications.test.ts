// Calendar notification kinds (W3-4w): how a row reads and where it opens. The kinds, previews and
// targets are the server's (crates/achilles-server/src/notifications/calendar_source.rs). Written by
// the lead before the build; do not edit to make them pass.
import { afterEach, describe, expect, it, mock } from 'bun:test';
import type { ActorView, NotificationView } from '../../../components/notifications/types';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { describeNotification } from '../describe';
import { openNotificationTarget } from '../targetNav';

function note(overrides: Partial<NotificationView>): NotificationView {
  return {
    id: 'n-1',
    recipientId: 'u-alex',
    kind: 'calendar_rsvp',
    source: 'calendar',
    actorId: 'u-chris',
    target: { type: 'calendar_event', id: 'ev-weekly-sync', parentId: null },
    preview: 'Tentative: Weekly product sync',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: '2027-01-04T02:40:00.000Z',
    createdAt: '2027-01-04T02:40:00.000Z',
    ...overrides,
  };
}

const CHRIS: ActorView = { name: 'Chris Morgan', avatarUrl: null };

describe('describeNotification for calendar kinds', () => {
  it('an answer names who answered and keeps the server preview as the body', () => {
    expect(describeNotification(note({}), CHRIS)).toEqual({
      title: 'Chris Morgan responded to your event',
      body: 'Tentative: Weekly product sync',
    });
  });

  it('a proposed time names who proposed it', () => {
    expect(
      describeNotification(note({ kind: 'calendar_time_proposed', preview: 'New time proposed: Weekly product sync' }), CHRIS)
    ).toEqual({ title: 'Chris Morgan proposed a new time', body: 'New time proposed: Weekly product sync' });
  });

  it('a reminder has no actor and shows the event title as the body', () => {
    expect(
      describeNotification(note({ kind: 'calendar_reminder', actorId: null, preview: 'Weekly product sync' }), null)
    ).toEqual({ title: 'Upcoming event', body: 'Weekly product sync' });
  });
});

describe('openNotificationTarget for calendar_event', () => {
  afterEach(() => {
    useCalendarUiStore.setState({ focusEvent: null });
  });

  it('opens the Calendar focused on the event', () => {
    const nav = mock(() => {});
    expect(openNotificationTarget(note({}), nav)).toBe(true);
    expect(nav).toHaveBeenCalledWith('calendar');
    expect(useCalendarUiStore.getState().focusEvent).toEqual({ id: 'ev-weekly-sync', parentId: null });
  });

  it('keeps the series master of an exception row', () => {
    const nav = mock(() => {});
    const n = note({ kind: 'calendar_reminder', target: { type: 'calendar_event', id: 'ev-exception', parentId: 'ev-master' } });
    expect(openNotificationTarget(n, nav)).toBe(true);
    expect(useCalendarUiStore.getState().focusEvent).toEqual({ id: 'ev-exception', parentId: 'ev-master' });
  });

  it('a restricted calendar notification opens nothing', () => {
    const nav = mock(() => {});
    expect(openNotificationTarget(note({ isRestricted: true }), nav)).toBe(false);
    expect(nav).not.toHaveBeenCalled();
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
  });
});
