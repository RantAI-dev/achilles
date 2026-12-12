import { describe, expect, it } from 'bun:test';
import { homeMeetingsTodayCount, type HomeMeetingRow } from '../homeMeetingCount';
import type { ScheduleEvent } from '../useHomeSchedule';

const TODAY = '2026-12-07';
const TZ = 'UTC';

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

function liveMeeting(id: string, over: Partial<HomeMeetingRow> = {}): HomeMeetingRow {
  return {
    id,
    kind: 'instant',
    status: 'live',
    startedAt: '2026-12-07T09:00:00.000Z',
    endedAt: null,
    calendarEventId: null,
    ...over,
  };
}

describe('homeMeetingsTodayCount', () => {
  it('counts a live meeting with nothing scheduled today', () => {
    expect(homeMeetingsTodayCount([], [liveMeeting('mtg-live')], TODAY, TZ)).toBe(1);
  });

  it('counts every live meeting with nothing scheduled today', () => {
    expect(homeMeetingsTodayCount([], [liveMeeting('mtg-a'), liveMeeting('mtg-b')], TODAY, TZ)).toBe(2);
  });

  it('does not double-count a scheduled meeting that has gone live', () => {
    expect(
      homeMeetingsTodayCount(
        [event({ meetingId: 'mtg-live' })],
        [liveMeeting('mtg-live', { kind: 'scheduled', calendarEventId: 'ev-1' })],
        TODAY,
        TZ
      )
    ).toBe(1);
  });

  it('counts each live meeting once when today events carry both', () => {
    const today = [event({ meetingId: 'mtg-a' }), event({ id: 'ev-2', meetingId: 'mtg-b' })];
    expect(
      homeMeetingsTodayCount(
        today,
        [
          liveMeeting('mtg-a', { kind: 'scheduled', calendarEventId: 'ev-1' }),
          liveMeeting('mtg-b', { kind: 'scheduled', calendarEventId: 'ev-2' }),
        ],
        TODAY,
        TZ
      )
    ).toBe(2);
  });

  it('adds every live meeting no counted event carries', () => {
    expect(homeMeetingsTodayCount([event()], [liveMeeting('mtg-a'), liveMeeting('mtg-b')], TODAY, TZ)).toBe(3);
    expect(
      homeMeetingsTodayCount(
        [event({ meetingId: 'mtg-a' })],
        [liveMeeting('mtg-a', { kind: 'scheduled', calendarEventId: 'ev-1' }), liveMeeting('mtg-b')],
        TODAY,
        TZ
      )
    ).toBe(2);
  });

  it('dedupes a repeated live meeting id', () => {
    expect(homeMeetingsTodayCount([], [liveMeeting('mtg-a'), liveMeeting('mtg-a')], TODAY, TZ)).toBe(1);
  });

  it('ignores cancelled events, matching the header it feeds', () => {
    expect(homeMeetingsTodayCount([event({ cancelledAt: '2026-12-07T09:00:00.000Z' })], null, TODAY, TZ)).toBe(0);
    // A cancelled event is not counted as scheduled, so its live meeting counts once, via the live list.
    expect(
      homeMeetingsTodayCount(
        [event({ cancelledAt: '2026-12-07T09:00:00.000Z', meetingId: 'mtg-a' })],
        [liveMeeting('mtg-a', { kind: 'scheduled', calendarEventId: 'ev-1' })],
        TODAY,
        TZ
      )
    ).toBe(1);
  });

  it('counts an event that lost its link and its still-live meeting as two until the ended status arrives', () => {
    // The link removal is committed but its notice has not ended the meeting yet:
    // the event counts as scheduled and the live meeting counts on top of it.
    const unlinked = [event({ meetingId: null })];
    const stillLive = [liveMeeting('mtg-a', { kind: 'scheduled', calendarEventId: 'ev-1' })];
    expect(homeMeetingsTodayCount(unlinked, stillLive, TODAY, TZ)).toBe(2);
    // Once the ended status reaches the list, only the event counts.
    const ended = [liveMeeting('mtg-a', { kind: 'scheduled', calendarEventId: 'ev-1', status: 'ended', endedAt: '2026-12-07T10:30:00.000Z' })];
    expect(homeMeetingsTodayCount(unlinked, ended, TODAY, TZ)).toBe(1);
  });

  it('counts scheduled only when nothing is live', () => {
    expect(homeMeetingsTodayCount([event(), event({ id: 'ev-2' })], null, TODAY, TZ)).toBe(2);
    expect(homeMeetingsTodayCount([], undefined, TODAY, TZ)).toBe(0);
    expect(homeMeetingsTodayCount([], [], TODAY, TZ)).toBe(0);
  });
});
