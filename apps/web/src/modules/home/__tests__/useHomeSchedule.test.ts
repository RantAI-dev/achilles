import { describe, expect, it } from 'bun:test';
import type { EventResponse } from '../../../api/clients/calendar';
import { buildHomeSchedule } from '../useHomeSchedule';
import { todayEventsOf } from '../todayEvents';

function ev(over: Partial<EventResponse>): EventResponse {
  return {
    id: 'ev-1',
    title: 'Sync',
    description: '',
    location: '',
    layer: 'personal',
    color: 'blue',
    isAllDay: false,
    startAt: '2026-12-07T10:00:00.000Z',
    endAt: '2026-12-07T11:00:00.000Z',
    startLocal: '2026-12-07T10:00:00',
    timeZone: 'UTC',
    durationMinutes: 60,
    startOn: null,
    endOn: null,
    organizerId: 'me',
    organizerDisplayName: 'Ada',
    roomId: null,
    teamId: null,
    attendees: [{ userId: 'me', displayName: 'Ada', rsvp: 'accepted' }],
    kind: 'event',
    showAs: 'busy',
    visibility: 'default',
    conference: { provider: 'achilles', meetingId: 'mtg-1' },
    agendaDocId: null,
    rrule: null,
    seriesId: null,
    recurrenceInstanceStart: null,
    reminderMinutes: null,
    cancelledAt: null,
    cancelledById: null,
    cancelledByDisplayName: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

const CANCELLED = {
  cancelledAt: '2026-12-06T12:00:00.000Z',
  cancelledById: 'me',
  cancelledByDisplayName: 'Ada',
};

describe('buildHomeSchedule', () => {
  it('keeps a cancelled event today with its cancelled fields and its meeting link', () => {
    const schedule = buildHomeSchedule([ev({ ...CANCELLED })], [], 'me', 'UTC', '2026-12-07');
    expect(schedule.today).toHaveLength(1);
    expect(schedule.today[0].cancelledAt).toBe(CANCELLED.cancelledAt);
    expect(schedule.today[0].cancelledByDisplayName).toBe('Ada');
    expect(schedule.today[0].meetingId).toBe('mtg-1');
  });

  it('skips a cancelled event for next and keeps the meeting of a live one', () => {
    const schedule = buildHomeSchedule(
      [],
      [
        ev({ id: 'gone', startAt: '2026-12-08T10:00:00.000Z', endAt: '2026-12-08T11:00:00.000Z', ...CANCELLED }),
        ev({ id: 'live', startAt: '2026-12-09T10:00:00.000Z', endAt: '2026-12-09T11:00:00.000Z' }),
      ],
      'me',
      'UTC',
      '2026-12-07'
    );
    expect(schedule.next?.id).toBe('live');
    expect(schedule.next?.meetingId).toBe('mtg-1');
    expect(schedule.upcoming.map((e) => e.id)).toEqual(['gone', 'live']);
    expect(schedule.upcoming[0].meetingId).toBe('mtg-1');
  });

  it('leaves next empty when every upcoming event is cancelled', () => {
    const schedule = buildHomeSchedule([], [ev({ ...CANCELLED })], 'me', 'UTC', '2026-12-07');
    expect(schedule.next).toBeNull();
  });
});

describe('todayEventsOf (the live-only Home rail list)', () => {
  it('drops cancelled events and keeps a live event with its meeting', () => {
    const events = [
      ev({ id: 'gone', startAt: '2026-12-07T09:00:00.000Z', endAt: '2026-12-07T10:00:00.000Z', ...CANCELLED }),
      ev({ id: 'live', startAt: '2026-12-07T10:00:00.000Z', endAt: '2026-12-07T11:00:00.000Z' }),
    ];
    const today = todayEventsOf(events, 'me', 'UTC');
    expect(today.map((e) => e.id)).toEqual(['live']);
    expect(today[0].meetingId).toBe('mtg-1');
    expect(today[0].startHour).toBe(10);
  });

  it('drops events the user is not invited to', () => {
    const events = [ev({ attendees: [{ userId: 'other', displayName: 'Bo', rsvp: 'accepted' }] })];
    expect(todayEventsOf(events, 'me', 'UTC')).toEqual([]);
  });
});
