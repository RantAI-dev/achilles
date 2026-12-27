import { describe, expect, it } from 'bun:test';
import type { EventResponse } from '../../../api/clients/calendar';
import type { MeetingResponse } from '../../../api/clients/meetings';
import { groupMeetings } from '../state/meetingSchedule';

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
      meeting('past'),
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

  it('shows the next occurrence of a series, and the latest one once all have ended', () => {
    const series = meeting('weekly', { calendarEventId: 'master' });
    const occurrences = [
      event('w1', 'x', NOW - 7 * 24 * HOUR, 30, { conference: null, seriesId: 'master' }),
      event('w2', 'x', NOW + 24 * HOUR, 30, { conference: null, seriesId: 'master' }),
    ];
    const [upcoming] = groupMeetings([series], occurrences, NOW, TZ);
    expect(upcoming.label).toBe('Tomorrow');
    expect(upcoming.items[0].event?.id).toBe('w2');

    const [ended] = groupMeetings([series], occurrences, NOW + 2 * 24 * HOUR, TZ);
    expect(ended.label).toBe('Past');
    expect(ended.items[0].event?.id).toBe('w2');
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
      [meeting('old'), meeting('recent')],
      [event('e1', 'old', NOW - 5 * 24 * HOUR), event('e2', 'recent', NOW - 2 * HOUR)],
      NOW,
      TZ
    );
    expect(shape(groups)).toEqual([['Past', ['recent', 'old']]]);
  });
});
