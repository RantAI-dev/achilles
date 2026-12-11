import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';
import type { CalendarEventRecord } from '../calendarStore';
import { resolveTimedSlot } from '../calendarTime';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;
const ORG_ID = orgFixture.id;

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

async function login(fetch: Fetch, email: string): Promise<string> {
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'anything' }),
  });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((l) => l.startsWith('achilles_session='));
  expect(line).toBeDefined();
  return line!.split(';')[0];
}

function get(fetch: Fetch, cookie: string, path: string): Promise<Response> {
  return fetch(path, { method: 'GET', headers: { cookie } });
}

function post(fetch: Fetch, cookie: string, path: string, body: unknown): Promise<Response> {
  return fetch(path, {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function createEvent(fetch: Fetch, cookie: string, body: Record<string, unknown>): Promise<Response> {
  return post(fetch, cookie, '/v1/calendar/events', body);
}

type EventBody = {
  id: string;
  title: string;
  startAt: string;
  endAt: string;
  startOn: string | null;
  endOn: string | null;
};

async function listEvents(fetch: Fetch, cookie: string, fromAt: string, toAt: string): Promise<EventBody[]> {
  const res = await get(fetch, cookie, `/v1/calendar/events?fromAt=${fromAt}&toAt=${toAt}&limit=200`);
  expect(res.status).toBe(200);
  const page = (await res.json()) as { data: EventBody[] };
  return page.data.filter((e) => e.title.startsWith('Probe'));
}

describe('calendar demo parity with the Rust server', () => {
  test('all-day events project in the caller zone, not the organizer zone', async () => {
    const store = new DemoStore();
    const profile = store.directory.getProfile(ORG_ID, JORDAN.id);
    store.directory.setProfile(ORG_ID, JORDAN.id, { ...profile, timeZone: 'America/New_York' });
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alexCookie = await login(fetch, ALEX.email);
    const jordanCookie = await login(fetch, JORDAN.email);

    const created = await createEvent(fetch, alexCookie, {
      title: 'Probe all-day caller zone',
      attendeeIds: [JORDAN.id],
      isAllDay: true,
      startOn: '2026-12-14',
      endOn: '2026-12-14',
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as EventBody;
    // Organizer (Asia/Jakarta) sees the day starting at 17:00Z on 2026-12-13.
    expect(createdBody.startAt).toBe('2026-12-13T17:00:00.000Z');
    expect(createdBody.endAt).toBe('2026-12-14T17:00:00.000Z');

    const listed = await listEvents(fetch, jordanCookie, '2026-12-13T00:00:00.000Z', '2026-12-16T00:00:00.000Z');
    expect(listed).toHaveLength(1);
    expect(listed[0].startAt).toBe('2026-12-14T05:00:00.000Z');
    expect(listed[0].endAt).toBe('2026-12-15T05:00:00.000Z');

    const single = await get(fetch, jordanCookie, `/v1/calendar/events/${createdBody.id}`);
    expect(single.status).toBe(200);
    const singleBody = (await single.json()) as EventBody;
    expect(singleBody.startAt).toBe('2026-12-14T05:00:00.000Z');
    expect(singleBody.endAt).toBe('2026-12-15T05:00:00.000Z');
  });

  test('events list orders timed before all-day by sort_at (start_on at midnight UTC)', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alexCookie = await login(fetch, ALEX.email);

    const timed = await createEvent(fetch, alexCookie, {
      title: 'Probe timed sort key',
      isAllDay: false,
      startLocal: '2026-12-14T03:00:00',
      timeZone: 'Asia/Jakarta',
      durationMinutes: 60,
    });
    expect(timed.status).toBe(201);
    const timedBody = (await timed.json()) as EventBody;
    expect(timedBody.startAt).toBe('2026-12-13T20:00:00.000Z');

    const allDay = await createEvent(fetch, alexCookie, {
      title: 'Probe all-day sort key',
      isAllDay: true,
      startOn: '2026-12-14',
      endOn: '2026-12-14',
    });
    expect(allDay.status).toBe(201);

    const listed = await listEvents(fetch, alexCookie, '2026-12-13T00:00:00.000Z', '2026-12-15T00:00:00.000Z');
    expect(listed).toHaveLength(2);
    expect(listed[0].title).toBe('Probe timed sort key');
    expect(listed[1].title).toBe('Probe all-day sort key');
  });

  test('free/busy rows sort by (startAt, endAt, showAs)', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const jordanCookie = await login(fetch, JORDAN.email);
    const now = store.nowIso();
    const long = resolveTimedSlot('2026-12-15T09:00:00', 'Asia/Jakarta', 120)!;
    const short = resolveTimedSlot('2026-12-15T09:00:00', 'Asia/Jakarta', 30)!;
    const base = {
      orgId: ORG_ID,
      organizerId: ALEX.id,
      layer: 'personal' as const,
      teamId: null,
      kind: 'event' as const,
      showAs: 'busy' as const,
      visibility: 'default' as const,
      description: '',
      location: '',
      color: 'blue' as const,
      roomId: null,
      conference: null,
      agendaDocId: null,
      isAllDay: false,
      startLocal: '2026-12-15T09:00:00',
      timeZone: 'Asia/Jakarta',
      durationMinutes: 0,
      startOn: null,
      endOn: null,
      attendees: [{ userId: ALEX.id, rsvp: 'accepted' as const }],
      cancelledAt: null,
      cancelledBy: null,
      createdAt: now,
      updatedAt: now,
    };
    // Id order disagrees with endAt order, so an id tie-break cannot pass by luck.
    const longId = '11111111-1111-4111-8111-111111111111';
    const shortId = '22222222-2222-4222-8222-222222222222';
    const longRecord: CalendarEventRecord = {
      ...base,
      id: longId,
      durationMinutes: 120,
      startAt: long.startAt,
      endAt: long.endAt,
      startAtMs: long.startAtMs,
      endAtMs: long.endAtMs,
    };
    const shortRecord: CalendarEventRecord = {
      ...base,
      id: shortId,
      durationMinutes: 30,
      startAt: short.startAt,
      endAt: short.endAt,
      startAtMs: short.startAtMs,
      endAtMs: short.endAtMs,
    };
    store.calendar.events.set(longId, longRecord);
    store.calendar.events.set(shortId, shortRecord);

    const res = await post(fetch, jordanCookie, '/v1/calendar/free-busy', {
      userIds: [ALEX.id],
      fromAt: '2026-12-15T00:00:00.000Z',
      toAt: '2026-12-16T00:00:00.000Z',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        userId: string;
        busy: { startAt: string; endAt: string }[];
      }[];
    };
    const busy = body.data[0]?.busy ?? [];
    const probeBusy = busy.filter((b) => b.startAt === long.startAt);
    expect(probeBusy).toHaveLength(2);
    expect(probeBusy[0].endAt).toBe(short.endAt);
    expect(probeBusy[1].endAt).toBe(long.endAt);
  });

  test('new calendar ids are UUID v7 and list equal-start events in creation order', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alexCookie = await login(fetch, ALEX.email);
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await createEvent(fetch, alexCookie, {
        title: `Probe creation order ${i + 1}`,
        isAllDay: false,
        startLocal: '2026-12-16T09:00:00',
        timeZone: 'Asia/Jakarta',
        durationMinutes: 30 + i,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as EventBody;
      ids.push(body.id);
    }
    for (const id of ids) {
      expect(id[14]).toBe('7');
    }
    expect([...ids].sort()).toEqual(ids);

    const listed = await listEvents(fetch, alexCookie, '2026-12-16T00:00:00.000Z', '2026-12-16T03:00:00.000Z');
    expect(listed).toHaveLength(3);
    expect(listed.map((e) => e.id)).toEqual(ids);
  });

  test('room timeline orders equal-start bookings in creation order', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alexCookie = await login(fetch, ALEX.email);
    const rooms = [...store.calendar.rooms.values()].slice(0, 3);
    expect(rooms).toHaveLength(3);
    const titles: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await createEvent(fetch, alexCookie, {
        title: `Probe room timeline ${i + 1}`,
        roomId: rooms[i].id,
        isAllDay: false,
        startLocal: '2026-12-17T09:00:00',
        timeZone: 'Asia/Jakarta',
        durationMinutes: 30,
      });
      expect(res.status).toBe(201);
      titles.push(`Probe room timeline ${i + 1}`);
    }
    const res = await get(
      fetch,
      alexCookie,
      '/v1/calendar/rooms/timeline?fromAt=2026-12-17T00:00:00.000Z&toAt=2026-12-17T04:00:00.000Z&limit=200'
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { title: string | null }[] };
    const probe = body.data.filter((b) => titles.includes(b.title ?? ''));
    expect(probe.map((b) => b.title)).toEqual(titles);
  });

  test('a moved room hold sorts after an older hold at the same start, as a new server row does', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alexCookie = await login(fetch, ALEX.email);
    const [roomOne, roomTwo] = [...store.calendar.rooms.values()];
    const slot = { isAllDay: false, timeZone: 'Asia/Jakarta', durationMinutes: 30 };
    const moved = (await (
      await createEvent(fetch, alexCookie, { title: 'Vendor sync', roomId: roomOne.id, startLocal: '2026-12-18T09:00:00', ...slot })
    ).json()) as EventBody;
    await createEvent(fetch, alexCookie, { title: 'Design review', roomId: roomTwo.id, startLocal: '2026-12-18T10:00:00', ...slot });
    const patched = await fetch(`/v1/calendar/events/${moved.id}`, {
      method: 'PATCH',
      headers: { cookie: alexCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ startLocal: '2026-12-18T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 30 }),
    });
    expect(patched.status).toBe(200);
    const res = await get(fetch, alexCookie, '/v1/calendar/rooms/timeline?fromAt=2026-12-18T02:30:00.000Z&toAt=2026-12-18T04:00:00.000Z&limit=200');
    const body = (await res.json()) as { data: { title: string | null }[] };
    expect(body.data.map((b) => b.title)).toEqual(['Design review', 'Vendor sync']);
  });
});
