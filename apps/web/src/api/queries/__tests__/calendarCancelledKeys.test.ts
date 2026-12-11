import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { listEvents, removeEventFromCalendar, type EventResponse } from '../../clients/calendar';
import type { Transport, TransportRequest } from '../../http';
import { calKeys } from '../calendarKeys';

const FROM = '2026-12-06T00:00:00.000Z';
const TO = '2026-12-13T00:00:00.000Z';

function event(id: string, cancelledAt: string | null): EventResponse {
  return {
    id,
    title: id,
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
    organizerId: 'user-1',
    organizerDisplayName: 'Ada Lovelace',
    roomId: null,
    teamId: null,
    attendees: [],
    kind: 'event',
    showAs: 'busy',
    visibility: 'default',
    conference: null,
    agendaDocId: null,
    rrule: null,
    seriesId: null,
    recurrenceInstanceStart: null,
    reminderMinutes: null,
    cancelledAt,
    cancelledById: cancelledAt ? 'user-1' : null,
    cancelledByDisplayName: cancelledAt ? 'Ada Lovelace' : null,
    createdAt: FROM,
    updatedAt: FROM,
  };
}

/** A transport that answers the events list like the server: cancelled rows only with the flag. */
function fakeTransport(calls: TransportRequest[]): Transport {
  return {
    request: async <T>(req: TransportRequest): Promise<T> => {
      calls.push(req);
      if (req.path.startsWith('/v1/calendar/events?')) {
        const includeCancelled = req.path.includes('includeCancelled=true');
        const data = includeCancelled
          ? [event('live-1', null), event('gone-1', FROM)]
          : [event('live-1', null)];
        return { data, nextCursor: null } as T;
      }
      return undefined as T;
    },
  };
}

describe('cancelled events query key and client', () => {
  it('sends includeCancelled only when asked, so live-only consumers keep the default list', async () => {
    const calls: TransportRequest[] = [];
    const transport = fakeTransport(calls);

    const live = await listEvents(transport, { fromAt: FROM, toAt: TO });
    expect(live.map((e) => e.id)).toEqual(['live-1']);
    expect(calls[0].path).not.toContain('includeCancelled');

    const inclusive = await listEvents(transport, { fromAt: FROM, toAt: TO, includeCancelled: true });
    expect(inclusive.map((e) => e.id)).toEqual(['live-1', 'gone-1']);
    expect(calls[1].path).toContain('includeCancelled=true');
  });

  it('gives a live-only and a cancelled-inclusive consumer on the same window different data', async () => {
    const calls: TransportRequest[] = [];
    const transport = fakeTransport(calls);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const liveKey = calKeys.events(0, FROM, TO, false);
    const inclusiveKey = calKeys.events(0, FROM, TO, true);
    expect(liveKey).not.toEqual(inclusiveKey);
    expect(liveKey.slice(0, calKeys.eventsAll(0).length)).toEqual(calKeys.eventsAll(0));
    expect(inclusiveKey.slice(0, calKeys.eventsAll(0).length)).toEqual(calKeys.eventsAll(0));

    const live = await client.fetchQuery({
      queryKey: liveKey,
      queryFn: ({ signal }) => listEvents(transport, { fromAt: FROM, toAt: TO }, signal),
    });
    const inclusive = await client.fetchQuery({
      queryKey: inclusiveKey,
      queryFn: ({ signal }) => listEvents(transport, { fromAt: FROM, toAt: TO, includeCancelled: true }, signal),
    });
    expect(live.map((e) => e.id)).toEqual(['live-1']);
    expect(inclusive.map((e) => e.id)).toEqual(['live-1', 'gone-1']);

    await client.invalidateQueries({ queryKey: calKeys.eventsAll(0) });
    expect(client.getQueryState(liveKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(inclusiveKey)?.isInvalidated).toBe(true);
  });

  it('posts remove-from-calendar for one event', async () => {
    const calls: TransportRequest[] = [];
    await removeEventFromCalendar(fakeTransport(calls), 'ev 1');
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].path).toBe('/v1/calendar/events/ev%201/remove-from-calendar');
  });
});
