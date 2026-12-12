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
    expect(homeMeetingsTodayCount([], [{ id: 'mtg-live' }])).toBe(1);
  });

  it('counts every live meeting with nothing scheduled today', () => {
    expect(homeMeetingsTodayCount([], [{ id: 'mtg-a' }, { id: 'mtg-b' }])).toBe(2);
  });

  it('does not double-count a scheduled meeting that has gone live', () => {
    expect(homeMeetingsTodayCount([event({ meetingId: 'mtg-live' })], [{ id: 'mtg-live' }])).toBe(1);
  });

  it('counts each live meeting once when today events carry both', () => {
    const today = [event({ meetingId: 'mtg-a' }), event({ id: 'ev-2', meetingId: 'mtg-b' })];
    expect(homeMeetingsTodayCount(today, [{ id: 'mtg-a' }, { id: 'mtg-b' }])).toBe(2);
  });

  it('adds every live meeting no counted event carries', () => {
    expect(homeMeetingsTodayCount([event()], [{ id: 'mtg-a' }, { id: 'mtg-b' }])).toBe(3);
    expect(
      homeMeetingsTodayCount([event({ meetingId: 'mtg-a' })], [{ id: 'mtg-a' }, { id: 'mtg-b' }])
    ).toBe(2);
  });

  it('dedupes a repeated live meeting id', () => {
    expect(homeMeetingsTodayCount([], [{ id: 'mtg-a' }, { id: 'mtg-a' }])).toBe(1);
  });

  it('ignores cancelled events, matching the header it feeds', () => {
    expect(homeMeetingsTodayCount([event({ cancelledAt: '2026-12-07T09:00:00.000Z' })], null)).toBe(0);
    // A cancelled event is not counted as scheduled, so its live meeting counts once, via the live list.
    expect(
      homeMeetingsTodayCount([event({ cancelledAt: '2026-12-07T09:00:00.000Z', meetingId: 'mtg-a' })], [
        { id: 'mtg-a' },
      ])
    ).toBe(1);
  });

  it('counts scheduled only when nothing is live', () => {
    expect(homeMeetingsTodayCount([event(), event({ id: 'ev-2' })], null)).toBe(2);
    expect(homeMeetingsTodayCount([], undefined)).toBe(0);
    expect(homeMeetingsTodayCount([], [])).toBe(0);
  });
});
