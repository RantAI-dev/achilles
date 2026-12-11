import { describe, expect, it } from 'bun:test';
import { homeMeetingsTodayCount } from '../homeMeetingCount';
import type { ScheduleEvent } from '../useHomeSchedule';

function event(over: Partial<ScheduleEvent> = {}): ScheduleEvent {
  return {
    id: 'ev-1',
    title: 'Sync',
    range: '10:00–11:00',
    dateLabel: 'Mon 7 Dec',
    date: '2026-12-07',
    detail: 'Ada',
    color: 'blue',
    startAt: '2026-12-07T10:00:00.000Z',
    endAt: '2026-12-07T11:00:00.000Z',
    isAllDay: false,
    startTime: '10:00',
    meetingId: null,
    cancelledAt: null,
    cancelledById: null,
    cancelledByDisplayName: null,
    ...over,
  };
}

describe('homeMeetingsTodayCount', () => {
  it('counts a live meeting with nothing scheduled today', () => {
    expect(homeMeetingsTodayCount([], { id: 'mtg-live' })).toBe(1);
  });

  it('does not double-count a scheduled meeting that has gone live', () => {
    expect(homeMeetingsTodayCount([event({ meetingId: 'mtg-live' })], { id: 'mtg-live' })).toBe(1);
  });

  it('adds a live instant meeting to the scheduled ones', () => {
    expect(homeMeetingsTodayCount([event()], { id: 'mtg-live' })).toBe(2);
  });

  it('ignores cancelled events, matching the header it feeds', () => {
    expect(homeMeetingsTodayCount([event({ cancelledAt: '2026-12-07T09:00:00.000Z' })], null)).toBe(0);
  });

  it('counts scheduled only when nothing is live', () => {
    expect(homeMeetingsTodayCount([event(), event({ id: 'ev-2' })], null)).toBe(2);
    expect(homeMeetingsTodayCount([], undefined)).toBe(0);
  });
});
