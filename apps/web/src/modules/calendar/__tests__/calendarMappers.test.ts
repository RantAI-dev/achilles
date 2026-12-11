import { describe, expect, it } from 'bun:test';
import type {
  EventResponse,
  FreeBusyUserEntryResponse,
  RoomTimelineEntryResponse,
} from '../../../api/clients/calendar';
import { getMonthGridDates, getWeekDates } from '../../../lib/schedule';
import {
  buildStartLocal,
  buildViewWindow,
  eventOccursOnDate,
  formatInstantRange,
  mapEventResponseToView,
  mapFreeBusyToBusyBlocks,
  mapRoomTimelineToBookings,
} from '../calendarMappers';
import { buildEventRequestPayload } from '../useEventFormChecks';

function makeEventResponse(overrides: Partial<EventResponse> = {}): EventResponse {
  return {
    id: 'ev-1',
    title: 'Design Review',
    description: 'Review mocks',
    location: 'Room A',
    layer: 'team',
    color: 'blue',
    isAllDay: false,
    startAt: '2026-12-07T02:00:00.000Z',
    endAt: '2026-12-07T03:30:00.000Z',
    startLocal: '2026-12-07T09:00:00',
    timeZone: 'Asia/Jakarta',
    durationMinutes: 90,
    startOn: null,
    endOn: null,
    organizerId: 'user-1',
    organizerDisplayName: 'Ada Lovelace',
    roomId: 'room-1',
    teamId: 'team-1',
    attendees: [
      { userId: 'user-1', displayName: 'Ada Lovelace', rsvp: 'accepted' },
      { userId: 'user-2', displayName: 'Grace Hopper', rsvp: 'tentative' },
    ],
    kind: 'event',
    showAs: 'busy',
    visibility: 'default',
    conference: { provider: 'achilles', meetingId: 'mtg-42' },
    agendaDocId: 'doc-9',
    rrule: null,
    seriesId: null,
    recurrenceInstanceStart: null,
    reminderMinutes: 15,
    cancelledAt: null,
    cancelledById: null,
    cancelledByDisplayName: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('mapEventResponseToView', () => {
  it('projects timed events into the viewer timezone and preserves metadata', () => {
    // 02:00Z -> 09:00 in Asia/Jakarta (UTC+7)
    const mapped = mapEventResponseToView(makeEventResponse(), 'Asia/Jakarta');
    expect(mapped.date).toBe('2026-12-07');
    expect(mapped.startHour).toBe(9);
    expect(mapped.durationHours).toBe(1.5);
    expect(mapped.startLocal).toBe('2026-12-07T09:00:00');
    expect(mapped.timeZone).toBe('Asia/Jakarta');
    expect(mapped.durationMinutes).toBe(90);
    expect(mapped.attendees.map((a) => a.rsvp)).toEqual(['accepted', 'tentative']);
    expect(mapped.kind).toBe('event');
    expect(mapped.showAs).toBe('busy');
    expect(mapped.conference).toEqual({ provider: 'achilles', meetingId: 'mtg-42' });
    expect(mapped.agendaDocId).toBe('doc-9');
    expect(mapped.rrule).toBeNull();
    expect(mapped.seriesId).toBeNull();
    expect(mapped.recurrenceInstanceStart).toBeNull();
    expect(mapped.reminderMinutes).toBe(15);

    const recurring = mapEventResponseToView(
      makeEventResponse({
        rrule: 'FREQ=WEEKLY;BYDAY=MO',
        seriesId: 'series-1',
        recurrenceInstanceStart: '2026-12-07T02:00:00.000Z',
      }),
      'Asia/Jakarta'
    );
    expect(recurring.rrule).toBe('FREQ=WEEKLY;BYDAY=MO');
    expect(recurring.seriesId).toBe('series-1');
    expect(recurring.recurrenceInstanceStart).toBe('2026-12-07T02:00:00.000Z');

    // Same instant in UTC -> 02:00
    const mappedUtc = mapEventResponseToView(makeEventResponse(), 'UTC');
    expect(mappedUtc.startHour).toBe(2);
  });

  it('uses startOn..endOn inclusive for all-day events', () => {
    const allDay = makeEventResponse({
      isAllDay: true,
      startOn: '2026-12-10',
      endOn: '2026-12-12',
      startLocal: null,
      timeZone: null,
      durationMinutes: null,
      kind: 'ooo',
      showAs: 'ooo',
    });
    const mapped = mapEventResponseToView(allDay, 'America/Los_Angeles');
    expect(mapped.isAllDay).toBe(true);
    expect(mapped.date).toBe('2026-12-10');
    expect(mapped.endDate).toBe('2026-12-12');
    expect(eventOccursOnDate(mapped, '2026-12-09')).toBe(false);
    expect(eventOccursOnDate(mapped, '2026-12-10')).toBe(true);
    expect(eventOccursOnDate(mapped, '2026-12-11')).toBe(true);
    expect(eventOccursOnDate(mapped, '2026-12-12')).toBe(true);
    expect(eventOccursOnDate(mapped, '2026-12-13')).toBe(false);
  });

  it('carries cancelledAt, cancelledById and cancelledByDisplayName on timed and all-day events', () => {
    const cancelled = {
      cancelledAt: '2026-12-06T12:00:00.000Z',
      cancelledById: 'user-1',
      cancelledByDisplayName: 'Ada Lovelace',
    };
    const timed = mapEventResponseToView(makeEventResponse(cancelled), 'UTC');
    expect(timed.cancelledAt).toBe(cancelled.cancelledAt);
    expect(timed.cancelledById).toBe('user-1');
    expect(timed.cancelledByDisplayName).toBe('Ada Lovelace');

    const allDay = mapEventResponseToView(
      makeEventResponse({
        ...cancelled,
        isAllDay: true,
        startOn: '2026-12-10',
        endOn: '2026-12-10',
        startLocal: null,
        timeZone: null,
        durationMinutes: null,
      }),
      'UTC'
    );
    expect(allDay.cancelledAt).toBe(cancelled.cancelledAt);
    expect(allDay.cancelledById).toBe('user-1');
    expect(allDay.cancelledByDisplayName).toBe('Ada Lovelace');

    const live = mapEventResponseToView(makeEventResponse(), 'UTC');
    expect(live.cancelledAt).toBeNull();
    expect(live.cancelledById).toBeNull();
    expect(live.cancelledByDisplayName).toBeNull();
  });
});

describe('reminderMinutes', () => {
  it('carries reminderMinutes into the view model and keeps it out of a PATCH body', () => {
    const mapped = mapEventResponseToView(
      makeEventResponse({ reminderMinutes: 30 }),
      'Asia/Jakarta'
    );
    expect(mapped.reminderMinutes).toBe(30);

    const noReminder = mapEventResponseToView(
      makeEventResponse({ reminderMinutes: null }),
      'Asia/Jakarta'
    );
    expect(noReminder.reminderMinutes).toBeNull();

    // A PATCH built from the view model must not send reminderMinutes.
    const body = buildEventRequestPayload({
      title: 'Sync',
      layer: 'personal',
      location: '',
      attendeeIds: [],
      teamId: null,
      roomId: null,
      isAllDay: false,
      eventDate: '2026-12-07',
      endDate: '2026-12-07',
      startLocal: '2026-12-07T14:00:00',
      ianaTimeZone: 'UTC',
      durationMinutes: 60,
    });
    expect('reminderMinutes' in body).toBe(false);
  });
});

describe('mapFreeBusyToBusyBlocks', () => {
  it('omits hidden entries and deduplicates rows matching a visible event', () => {
    const existing = [
      mapEventResponseToView(
        makeEventResponse({
          startAt: '2026-12-07T02:00:00.000Z',
          endAt: '2026-12-07T03:00:00.000Z',
          organizerId: 'user-1',
          attendees: [{ userId: 'user-2', displayName: 'Grace Hopper', rsvp: 'accepted' }],
        }),
        'Asia/Jakarta'
      ),
    ];

    const entries: FreeBusyUserEntryResponse[] = [
      {
        userId: 'user-2',
        visibility: 'free_busy',
        busy: [
          // Same start/end as existing event where user-2 is an attendee -> deduplicated
          {
            startAt: '2026-12-07T02:00:00.000Z',
            endAt: '2026-12-07T03:00:00.000Z',
            showAs: 'busy',
            ownerId: 'user-2',
            ownerDisplayName: 'Grace Hopper',
          },
          // Different slot -> kept
          {
            startAt: '2026-12-07T04:00:00.000Z',
            endAt: '2026-12-07T05:00:00.000Z',
            showAs: 'busy',
            ownerId: 'user-2',
            ownerDisplayName: 'Grace Hopper',
          },
        ],
      },
      {
        userId: 'user-3',
        visibility: 'hidden',
        busy: [
          {
            startAt: '2026-12-07T06:00:00.000Z',
            endAt: '2026-12-07T07:00:00.000Z',
            showAs: 'busy',
            ownerId: 'user-3',
            ownerDisplayName: 'Hidden Person',
          },
        ],
      },
    ];

    const blocks = mapFreeBusyToBusyBlocks(entries, existing, 'Asia/Jakarta');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].ownerDisplayName).toBe('Grace Hopper');
    expect(blocks[0].startHour).toBe(11);
    expect(blocks[0].durationHours).toBe(1);
  });

  it('does not deduplicate a free/busy row against a cancelled copy of the event', () => {
    const cancelledExisting = [
      mapEventResponseToView(
        makeEventResponse({
          startAt: '2026-12-07T02:00:00.000Z',
          endAt: '2026-12-07T03:00:00.000Z',
          organizerId: 'user-1',
          attendees: [{ userId: 'user-2', displayName: 'Grace Hopper', rsvp: 'accepted' }],
          cancelledAt: '2026-12-06T12:00:00.000Z',
          cancelledById: 'user-1',
          cancelledByDisplayName: 'Ada Lovelace',
        }),
        'Asia/Jakarta'
      ),
    ];
    const entries: FreeBusyUserEntryResponse[] = [
      {
        userId: 'user-2',
        visibility: 'free_busy',
        busy: [
          {
            startAt: '2026-12-07T02:00:00.000Z',
            endAt: '2026-12-07T03:00:00.000Z',
            showAs: 'busy',
            ownerId: 'user-2',
            ownerDisplayName: 'Grace Hopper',
          },
        ],
      },
    ];

    const blocks = mapFreeBusyToBusyBlocks(entries, cancelledExisting, 'Asia/Jakarta');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].ownerDisplayName).toBe('Grace Hopper');
  });
});

describe('mapRoomTimelineToBookings', () => {
  it('projects room timeline entries and keeps null title/eventId', () => {
    const entries: RoomTimelineEntryResponse[] = [
      {
        roomId: 'room-1',
        eventId: null,
        title: null,
        bookedById: 'user-9',
        bookedByDisplayName: 'Bob',
        startAt: '2026-12-07T03:00:00.000Z',
        endAt: '2026-12-07T04:00:00.000Z',
      },
    ];
    const bookings = mapRoomTimelineToBookings(entries, 'Asia/Jakarta');
    expect(bookings[0].title).toBeNull();
    expect(bookings[0].eventId).toBeNull();
    expect(bookings[0].bookedByDisplayName).toBe('Bob');
    expect(bookings[0].startHour).toBe(10);
    expect(bookings[0].durationHours).toBe(1);
  });
});

describe('buildViewWindow and helpers', () => {
  it('pads Day, Week and Month windows by ±1 day and stays under 93 days', () => {
    const week = getWeekDates('2026-12-07', 1);
    const month = getMonthGridDates(2026, 11, 1);

    const dayWin = buildViewWindow('day', '2026-12-07', week, month, 'UTC');
    expect(dayWin.fromAt).toBe('2026-12-06T00:00:00.000Z');
    expect(dayWin.toAt).toBe('2026-12-09T00:00:00.000Z');

    const weekWin = buildViewWindow('week', '2026-12-07', week, month, 'UTC');
    expect(weekWin.fromAt).toBe('2026-12-06T00:00:00.000Z');
    expect(weekWin.toAt).toBe('2026-12-15T00:00:00.000Z');

    const monthWin = buildViewWindow('month', '2026-12-07', week, month, 'UTC');
    const days = (Date.parse(monthWin.toAt) - Date.parse(monthWin.fromAt)) / 86_400_000;
    expect(days).toBeLessThanOrEqual(93);
    expect(days).toBeGreaterThanOrEqual(37);
  });

  it('formats wall-clock startLocal and instant range', () => {
    expect(buildStartLocal('2026-12-07', 10.5)).toBe('2026-12-07T10:30:00');
    expect(
      formatInstantRange('2026-12-07T02:00:00.000Z', '2026-12-07T03:30:00.000Z', 'Asia/Jakarta')
    ).toBe('09:00–10:30');
  });
});
