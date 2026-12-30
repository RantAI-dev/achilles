import { describe, expect, it } from 'bun:test';
import type { EventResponse } from '../../../api/clients/calendar';
import type { MeetingResponse } from '../../../api/clients/meetings';
import { groupMeetings, nextChangeAt, scheduleWindows } from '../state/meetingSchedule';

const TZ = 'Asia/Jakarta';
// Sunday 27 Dec 2026, 10:00 in Jakarta.
const NOW = Date.parse('2026-12-27T03:00:00.000Z');
const HOUR = 3_600_000;

function meeting(id: string, over: Partial<MeetingResponse> = {}): MeetingResponse {
  return {
    id,
    title: id,
    kind: 'scheduled',
    status: 'idle',
    endReason: null,
    scheduleState: null,
    expiresAt: null,
    calendarEventId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    ...over,
  } as MeetingResponse;
}

function event(id: string, meetingId: string, startMs: number, minutes = 30, over: Partial<EventResponse> = {}): EventResponse {
  return {
    id,
    seriesId: null,
    startAt: new Date(startMs).toISOString(),
    endAt: new Date(startMs + minutes * 60_000).toISOString(),
    isAllDay: false,
    cancelledAt: null,
    conference: { provider: 'achilles', meetingId },
    ...over,
  } as EventResponse;
}

const shape = (groups: ReturnType<typeof groupMeetings>) =>
  groups.map((g) => [g.label, g.items.map((i) => i.meeting.id)]);

describe('groupMeetings', () => {
  it('splits meetings into Now, each coming day, Rooms and Past, in that order', () => {
    const meetings = [
      meeting('past', { scheduleState: 'grace' }),
      meeting('room', { kind: 'instant' }),
      meeting('tomorrow'),
      meeting('later-today'),
      meeting('running'),
      meeting('live', { status: 'live' }),
      meeting('next-week'),
      meeting('friday'),
    ];
    const events = [
      event('e1', 'past', NOW - 26 * HOUR),
      event('e2', 'tomorrow', NOW + 24 * HOUR),
      event('e3', 'later-today', NOW + 3 * HOUR),
      event('e4', 'running', NOW - 10 * 60_000, 45),
      event('e5', 'next-week', NOW + 10 * 24 * HOUR),
      event('e6', 'friday', NOW + 5 * 24 * HOUR),
    ];
    expect(shape(groupMeetings(meetings, events, NOW, TZ))).toEqual([
      ['Now', ['live', 'running']],
      ['Today', ['later-today']],
      ['Tomorrow', ['tomorrow']],
      ['Friday', ['friday']],
      ['Wed, Jan 6', ['next-week']],
      ['Rooms', ['room']],
      ['Past', ['past']],
    ]);
  });

  it('shows the next occurrence of a series, and the latest one once the server calls it past', () => {
    // Series rows carry the series meeting, as the server copies the master's conference.
    const occurrences = [
      event('w1', 'weekly', NOW - 7 * 24 * HOUR, 30, { seriesId: 'master' }),
      event('w2', 'weekly', NOW + 24 * HOUR, 30, { seriesId: 'master' }),
    ];
    const [upcoming] = groupMeetings([meeting('weekly', { calendarEventId: 'master' })], occurrences, NOW, TZ);
    expect(upcoming.label).toBe('Tomorrow');
    expect(upcoming.items[0].event?.id).toBe('w2');

    const later = NOW + 2 * 24 * HOUR;
    const [ended] = groupMeetings([meeting('weekly', { calendarEventId: 'master', scheduleState: 'grace' })], occurrences, later, TZ);
    expect(ended.label).toBe('Past');
    expect(ended.items[0].event?.id).toBe('w2');
  });

  it('keeps a series the server still calls upcoming out of Past, without a date, when its next occurrence is outside the window', () => {
    const series = meeting('quarterly', { calendarEventId: 'master', scheduleState: 'upcoming' });
    const [group] = groupMeetings([series], [event('q1', 'quarterly', NOW - 5 * 24 * HOUR, 30, { seriesId: 'master' })], NOW, TZ);
    expect(group.label).toBe('Rooms');
    expect(group.items[0].event).toBeUndefined();
  });

  it('does not count a series row that left the meeting, with no conference or another provider', () => {
    const series = meeting('weekly', { calendarEventId: 'master' });
    for (const conference of [null, { provider: 'zoom', joinUrl: 'https://zoom.example/j/1' }]) {
      const running = event('w1', 'x', NOW - 10 * 60_000, 60, { seriesId: 'master', conference });
      expect(shape(groupMeetings([series], [running], NOW, TZ))).toEqual([['Rooms', ['weekly']]]);
    }
  });

  it('names the next start or end as the moment the groups change, and regroups there', () => {
    const meetings = [meeting('standup'), meeting('review')];
    const events = [event('e1', 'standup', NOW - 10 * 60_000, 30), event('e2', 'review', NOW + HOUR, 60)];
    const first = nextChangeAt(meetings, events, NOW);
    expect(first).toBe(NOW + 20 * 60_000);
    expect(shape(groupMeetings(meetings, events, NOW, TZ))[0]).toEqual(['Now', ['standup']]);
    expect(nextChangeAt(meetings, events, first!)).toBe(NOW + HOUR);
    expect(shape(groupMeetings(meetings, events, NOW + HOUR, TZ))[0]).toEqual(['Now', ['review']]);
    expect(nextChangeAt(meetings, events, NOW + 2 * HOUR)).toBeNull();
  });

  it('puts a closed meeting in Past even while its slot is running, and skips cancelled events', () => {
    const groups = groupMeetings(
      [meeting('ended', { status: 'ended', endReason: 'host_ended' }), meeting('cancelled')],
      [
        event('e1', 'ended', NOW - 10 * 60_000, 60),
        event('e2', 'cancelled', NOW + HOUR, 30, { cancelledAt: '2026-12-26T00:00:00.000Z' }),
      ],
      NOW,
      TZ
    );
    expect(shape(groups)).toEqual([
      ['Rooms', ['cancelled']],
      ['Past', ['ended']],
    ]);
  });

  it('lists the most recent past meeting first', () => {
    const groups = groupMeetings(
      [meeting('old', { scheduleState: 'grace' }), meeting('recent', { scheduleState: 'grace' })],
      [event('e1', 'old', NOW - 5 * 24 * HOUR), event('e2', 'recent', NOW - 2 * HOUR)],
      NOW,
      TZ
    );
    expect(shape(groups)).toEqual([['Past', ['recent', 'old']]]);
  });
});

describe('scheduleWindows', () => {
  const DAY = 24 * HOUR;
  const LIMIT = 93 * DAY;

  it('reaches 78 days ahead and 35 days back, each query inside the 93-day limit', () => {
    const { ahead, back } = scheduleWindows('2026-12-28', 'UTC');
    const today = Date.parse('2026-12-28T00:00:00.000Z');
    expect(Date.parse(ahead.toAt) - today).toBe(78 * DAY);
    expect(today - Date.parse(back.fromAt)).toBe(35 * DAY);
    expect(back.toAt).toBe(ahead.fromAt);
    for (const w of [ahead, back]) expect(Date.parse(w.toAt) - Date.parse(w.fromAt) <= LIMIT).toBe(true);
  });
});
