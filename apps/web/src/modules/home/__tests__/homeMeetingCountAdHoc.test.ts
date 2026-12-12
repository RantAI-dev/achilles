import { describe, expect, it } from 'bun:test';
import { homeMeetingsTodayCount, type HomeMeetingRow } from '../homeMeetingCount';
import type { ScheduleEvent } from '../useHomeSchedule';

const TZ = 'Asia/Jakarta';
const TODAY = '2026-12-07';

function meeting(over: Partial<HomeMeetingRow> = {}): HomeMeetingRow {
  return {
    id: 'mtg-adhoc',
    kind: 'instant',
    status: 'ended',
    startedAt: '2026-12-07T03:00:00.000Z',
    endedAt: '2026-12-07T04:00:00.000Z',
    calendarEventId: null,
    ...over,
  };
}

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

describe('homeMeetingsTodayCount ad hoc meetings', () => {
  it('counts an ad hoc meeting that ended today, so it stays counted after it ends', () => {
    expect(homeMeetingsTodayCount([], [meeting()], TODAY, TZ)).toBe(1);
  });

  it('counts an ad hoc meeting that ended today alongside a scheduled event', () => {
    expect(homeMeetingsTodayCount([event()], [meeting()], TODAY, TZ)).toBe(2);
  });

  it('counts each ended ad hoc meeting once, even when its row repeats', () => {
    expect(homeMeetingsTodayCount([], [meeting(), meeting()], TODAY, TZ)).toBe(1);
  });

  it('does not count an ad hoc meeting that ran yesterday and ended yesterday', () => {
    expect(
      homeMeetingsTodayCount(
        [],
        [meeting({ startedAt: '2026-12-06T03:00:00.000Z', endedAt: '2026-12-06T04:00:00.000Z' })],
        TODAY,
        TZ
      )
    ).toBe(0);
  });

  it('counts an ad hoc meeting that started before midnight and ended today', () => {
    expect(
      homeMeetingsTodayCount(
        [],
        [meeting({ startedAt: '2026-12-06T16:30:00.000Z', endedAt: '2026-12-06T18:00:00.000Z' })],
        TODAY,
        TZ
      )
    ).toBe(1);
  });

  it('reads the run date in the given zone, not in UTC', () => {
    const row = meeting({ startedAt: '2026-12-07T17:30:00.000Z', endedAt: '2026-12-07T18:30:00.000Z' });
    expect(homeMeetingsTodayCount([], [row], '2026-12-08', TZ)).toBe(1);
    expect(homeMeetingsTodayCount([], [row], TODAY, TZ)).toBe(0);
  });

  it('counts a live ad hoc meeting that started yesterday and is still running', () => {
    expect(
      homeMeetingsTodayCount(
        [],
        [meeting({ status: 'live', startedAt: '2026-12-06T16:00:00.000Z', endedAt: null })],
        TODAY,
        TZ
      )
    ).toBe(1);
  });

  it('does not count calls or ad hoc meetings that never ran', () => {
    expect(homeMeetingsTodayCount([], [meeting({ kind: 'call' })], TODAY, TZ)).toBe(0);
    expect(
      homeMeetingsTodayCount([], [meeting({ status: 'idle', startedAt: null, endedAt: null })], TODAY, TZ)
    ).toBe(0);
    expect(homeMeetingsTodayCount([], [meeting({ startedAt: null })], TODAY, TZ)).toBe(0);
  });

  it('does not count a cancelled event meeting that never ran or has ended, but counts it while live', () => {
    const cancelled = [event({ cancelledAt: '2026-12-07T01:00:00.000Z', meetingId: 'mtg-sched' })];
    const scheduled = (over: Partial<HomeMeetingRow> = {}): HomeMeetingRow =>
      meeting({ id: 'mtg-sched', kind: 'scheduled', calendarEventId: 'ev-1', ...over });
    expect(
      homeMeetingsTodayCount(cancelled, [scheduled({ status: 'idle', startedAt: null, endedAt: null })], TODAY, TZ)
    ).toBe(0);
    expect(homeMeetingsTodayCount(cancelled, [scheduled()], TODAY, TZ)).toBe(0);
    expect(homeMeetingsTodayCount(cancelled, [scheduled({ status: 'live', endedAt: null })], TODAY, TZ)).toBe(1);
  });

  it('does not double-count an ended scheduled meeting its counted event already carries', () => {
    const today = [event({ meetingId: 'mtg-sched' })];
    const row = meeting({ id: 'mtg-sched', kind: 'scheduled', calendarEventId: 'ev-1' });
    expect(homeMeetingsTodayCount(today, [row], TODAY, TZ)).toBe(1);
  });
});
