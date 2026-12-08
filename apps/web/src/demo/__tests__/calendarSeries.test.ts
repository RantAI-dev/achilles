// Scope logic of recurring events on the demo transport: window expansion, `this`, `following` and `all`
// edits and cancels, and room holds per occurrence (docs/calendar-meetings.md "Calendar"). The server
// runs the same checks in tests/contract/calendar-recurrence.contract.test.ts.
import { describe, expect, test } from 'bun:test';
import calendarFixture from '../fixtures/calendar.json';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const TAYLOR = usersFixture.find((u) => u.email === 'taylor@northstar.test')!;
const ROOM_ID = calendarFixture.rooms[0].id;

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

/** Mondays 10:00 Jakarta from 2027-01-04: the occurrence keys of the weekly series used below. */
const K = [
  '2027-01-04T03:00:00.000Z',
  '2027-01-11T03:00:00.000Z',
  '2027-01-18T03:00:00.000Z',
  '2027-01-25T03:00:00.000Z',
  '2027-02-01T03:00:00.000Z',
  '2027-02-08T03:00:00.000Z',
];
const JAN = 'fromAt=2027-01-01T00:00:00.000Z&toAt=2027-03-01T00:00:00.000Z';

async function login(fetch: Fetch, email: string): Promise<string> {
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'anything' }),
  });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((l) => l.startsWith('achilles_session='));
  return line!.split(';')[0];
}

async function call(fetch: Fetch, cookie: string, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function timed(startLocal: string, durationMinutes = 60): Record<string, unknown> {
  return { isAllDay: false, startLocal, timeZone: 'Asia/Jakarta', durationMinutes };
}

async function createSeries(fetch: Fetch, cookie: string, body: Record<string, unknown>) {
  const res = await call(fetch, cookie, 'POST', '/v1/calendar/events', { title: 'Platform standup', ...body });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; rrule: string | null };
}

async function listSeries(fetch: Fetch, cookie: string, masterId: string) {
  const res = await call(fetch, cookie, 'GET', `/v1/calendar/events?${JAN}`);
  const body = (await res.json()) as { data: { id: string; startAt: string; seriesId: string | null; title: string; recurrenceInstanceStart: string | null }[] };
  return body.data.filter((e) => e.seriesId === masterId);
}

describe('recurring events on the demo transport', () => {
  test('a weekly series expands in the window, and a moved occurrence sits where it now is', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'COUNT=6;INTERVAL=1;FREQ=WEEKLY' });
    expect(master.rrule).toBe('FREQ=WEEKLY;COUNT=6');

    const before = await listSeries(fetch, cookie, master.id);
    expect(before.map((e) => e.startAt)).toEqual(K);
    expect(before.every((e) => e.recurrenceInstanceStart !== null)).toBe(true);

    const moved = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: K[1],
      startLocal: '2027-01-12T15:00:00',
    });
    expect(moved.status).toBe(200);
    const exception = (await moved.json()) as { id: string; seriesId: string; startAt: string };
    expect(exception.id).not.toBe(master.id);
    expect(exception.seriesId).toBe(master.id);
    expect(exception.startAt).toBe('2027-01-12T08:00:00.000Z');

    const after = await listSeries(fetch, cookie, master.id);
    expect(after.map((e) => [e.id, e.startAt])).toEqual([
      [master.id, K[0]],
      [exception.id, '2027-01-12T08:00:00.000Z'],
      [master.id, K[2]],
      [master.id, K[3]],
      [master.id, K[4]],
      [master.id, K[5]],
    ]);
  });

  test('cancelling one occurrence hides it, and a second cancel is a no-op', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    const url = `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${encodeURIComponent(K[3])}`;
    expect((await call(fetch, cookie, 'DELETE', url)).status).toBe(204);
    expect((await call(fetch, cookie, 'DELETE', url)).status).toBe(204);
    const starts = (await listSeries(fetch, cookie, master.id)).map((e) => e.startAt);
    expect(starts).toEqual([K[0], K[1], K[2], K[4], K[5]]);
  });

  test('following splits the series: the old one keeps the occurrences before, and an unbounded one ends at the occurrence before', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    const next = (await (
      await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
        editScope: 'following',
        instanceStart: K[3],
        title: 'Platform sync',
        startLocal: '2027-01-25T13:00:00',
      })
    ).json()) as { id: string; rrule: string; startAt: string; seriesId: string | null };
    expect(next.rrule).toBe('FREQ=WEEKLY;COUNT=3');
    expect(next.startAt).toBe('2027-01-25T06:00:00.000Z');
    expect(next.seriesId).toBeNull();

    const old = (await (await call(fetch, cookie, 'GET', `/v1/calendar/events/${master.id}`)).json()) as { rrule: string };
    expect(old.rrule).toBe('FREQ=WEEKLY;COUNT=3');

    const open = await createSeries(fetch, cookie, { title: 'Office hours', ...timed('2027-01-06T16:00:00'), rrule: 'FREQ=WEEKLY' });
    await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${open.id}`, {
      editScope: 'following',
      instanceStart: '2027-01-20T09:00:00.000Z',
      location: 'Room 4',
    });
    const capped = (await (await call(fetch, cookie, 'GET', `/v1/calendar/events/${open.id}`)).json()) as { rrule: string };
    expect(capped.rrule).toBe('FREQ=WEEKLY;UNTIL=20270113T090000Z');
  });

  test('all clears the exceptions and rebuilds the master; cancelling all hides every occurrence', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, { editScope: 'this', instanceStart: K[1], title: 'Moved' });
    const updated = (await (
      await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, { editScope: 'all', title: 'Platform weekly', rrule: 'FREQ=WEEKLY;COUNT=4' })
    ).json()) as { id: string; rrule: string };
    expect(updated.id).toBe(master.id);
    expect(updated.rrule).toBe('FREQ=WEEKLY;COUNT=4');
    const titles = (await listSeries(fetch, cookie, master.id)).map((e) => [e.title, e.startAt]);
    expect(titles).toEqual(K.slice(0, 4).map((k) => ['Platform weekly', k]));

    const cancel = `/v1/calendar/events/${master.id}?editScope=all`;
    expect((await call(fetch, cookie, 'DELETE', cancel)).status).toBe(204);
    expect((await call(fetch, cookie, 'DELETE', cancel)).status).toBe(204);
    expect(await listSeries(fetch, cookie, master.id)).toEqual([]);
  });

  test('cancelling the whole series also hides its moved occurrences and frees their rooms', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), roomId: ROOM_ID, rrule: 'FREQ=WEEKLY;COUNT=6' });
    await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: K[1],
      startLocal: '2027-01-12T15:00:00',
    });
    expect((await listSeries(fetch, cookie, master.id)).length).toBe(6);
    expect((await call(fetch, cookie, 'DELETE', `/v1/calendar/events/${master.id}?editScope=all`)).status).toBe(204);
    expect(await listSeries(fetch, cookie, master.id)).toEqual([]);
    const other = await call(fetch, cookie, 'POST', '/v1/calendar/events', {
      title: 'Vendor sync',
      roomId: ROOM_ID,
      ...timed('2027-01-12T15:00:00', 30),
    });
    expect(other.status).toBe(201);
  });

  test('a series clashing with one booking is 409 and writes nothing; availability lists each clashing occurrence', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const blocker = await call(fetch, cookie, 'POST', '/v1/calendar/events', {
      title: 'Board meeting',
      roomId: ROOM_ID,
      ...timed('2027-01-18T10:30:00', 30),
    });
    const blockerId = ((await blocker.json()) as { id: string }).id;
    const weekly = { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' };
    // The availability body is the slot without isAllDay, which that route does not take.
    const { isAllDay: _isAllDay, ...slot } = weekly;

    const refused = await call(fetch, cookie, 'POST', '/v1/calendar/events', { title: 'Platform standup', roomId: ROOM_ID, ...weekly });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('room_booking_conflict');
    expect(store.auditLogs.filter((a) => a.action === 'calendar.room_booking_conflict').length).toBe(1);

    const avail = (await (
      await call(fetch, cookie, 'POST', '/v1/calendar/rooms/availability', { roomId: ROOM_ID, ...slot })
    ).json()) as { isAvailable: boolean; conflicts: { startAt: string }[] };
    expect(avail.isAvailable).toBe(false);
    expect(avail.conflicts.map((c) => c.startAt)).toEqual(['2027-01-18T03:30:00.000Z']);

    expect((await call(fetch, cookie, 'DELETE', `/v1/calendar/events/${blockerId}`)).status).toBe(204);
    const master = await createSeries(fetch, cookie, { roomId: ROOM_ID, ...weekly });
    const own = (await (
      await call(fetch, cookie, 'POST', '/v1/calendar/rooms/availability', {
        roomId: ROOM_ID,
        ...slot,
        excludeEventId: master.id,
        editScope: 'all',
      })
    ).json()) as { isAvailable: boolean; conflicts: unknown[] };
    expect(own).toEqual({ roomId: ROOM_ID, isAvailable: true, conflicts: [] });
  });

  test('a guest may keep a personal series but not book a room for one', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, TAYLOR.email);
    const own = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    expect(own.rrule).toBe('FREQ=WEEKLY;COUNT=6');
    const res = await call(fetch, cookie, 'POST', '/v1/calendar/events', {
      title: 'Client check-in',
      roomId: ROOM_ID,
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    expect(res.status).toBe(403);
    expect(store.auditLogs.filter((a) => a.action === 'calendar.room_booking_blocked').length).toBe(1);
  });

  test('a series with a room needs COUNT or UNTIL, and the error is on /rrule', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const res = await call(fetch, cookie, 'POST', '/v1/calendar/events', {
      title: 'Open ended',
      roomId: ROOM_ID,
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY',
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { errors: { field: string; code: string }[] } };
    expect(body.error.errors).toEqual([expect.objectContaining({ field: '/rrule', code: 'room_series_unbounded' })]);
  });
});
