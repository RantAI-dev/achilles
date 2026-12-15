// Parity regressions: the demo must match the Rust recurrence server
// (crates/achilles-calendar/src/events/recurrence/*).
import { describe, expect, test } from 'bun:test';
import calendarFixture from '../fixtures/calendar.json';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;
const ROOM_ID = calendarFixture.rooms[0].id;

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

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

async function listStarts(fetch: Fetch, cookie: string, masterId: string): Promise<string[]> {
  const res = await call(fetch, cookie, 'GET', `/v1/calendar/events?${JAN}`);
  const body = (await res.json()) as { data: { startAt: string; seriesId: string | null }[] };
  return body.data.filter((e) => e.seriesId === masterId).map((e) => e.startAt).sort();
}

describe('demo recurrence parity fixes', () => {
  test('following at the first occurrence edits the series in place', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'following',
      instanceStart: K[0],
      title: 'Design review',
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { id: string; rrule: string };
    expect(updated.id).toBe(master.id);
    expect(await listStarts(fetch, cookie, master.id)).toEqual(K);
  });

  test('a this patch without startLocal lands on its own occurrence', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: K[2],
      title: 'Design review',
    });
    expect(res.status).toBe(200);
    const exception = (await res.json()) as { startAt: string };
    expect(exception.startAt).toBe(K[2]);
    expect(await listStarts(fetch, cookie, master.id)).toEqual(K);
  });

  test('an all edit keeps a cancelled occurrence hidden', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    expect((await call(fetch, cookie, 'DELETE', `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${encodeURIComponent(K[1])}`)).status).toBe(204);
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, { editScope: 'all', title: 'Platform weekly' });
    expect(res.status).toBe(200);
    expect(await listStarts(fetch, cookie, master.id)).toEqual([K[0], K[2], K[3], K[4], K[5]]);
  });

  test('a following split keeps a later cancelled occurrence hidden', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    expect((await call(fetch, cookie, 'DELETE', `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${encodeURIComponent(K[4])}`)).status).toBe(204);
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'following',
      instanceStart: K[2],
      title: 'Platform sync',
    });
    expect(res.status).toBe(200);
    const tail = (await res.json()) as { id: string };
    expect(tail.id).not.toBe(master.id);
    expect(await listStarts(fetch, cookie, tail.id)).toEqual([K[2], K[3], K[5]]);
    expect(await listStarts(fetch, cookie, master.id)).toEqual([K[0], K[1]]);
  });

  test('an exception row accepts editScope this and rejects following', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    const moved = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: K[1],
      title: 'Design review',
    });
    expect(moved.status).toBe(200);
    const exception = (await moved.json()) as { id: string };
    expect((await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${exception.id}`, { editScope: 'this', title: 'Design review again' })).status).toBe(200);
    expect((await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${exception.id}`, { editScope: 'following', title: 'Nope' })).status).toBe(400);
    expect((await call(fetch, cookie, 'DELETE', `/v1/calendar/events/${exception.id}?editScope=this`)).status).toBe(204);
    expect(await listStarts(fetch, cookie, master.id)).toEqual([K[0], K[2], K[3], K[4], K[5]]);
  });

  test('room availability without a scope excludes the organizer own holds only', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const { isAllDay: _isAllDay, ...slot } = timed('2027-01-04T10:00:00');
    const master = await createSeries(fetch, cookie, { roomId: ROOM_ID, ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    const own = (await (
      await call(fetch, cookie, 'POST', '/v1/calendar/rooms/availability', { roomId: ROOM_ID, ...slot, excludeEventId: master.id })
    ).json()) as { isAvailable: boolean; conflicts: unknown[] };
    expect(own).toEqual({ roomId: ROOM_ID, isAvailable: true, conflicts: [] });

    const otherCookie = await login(fetch, JORDAN.email);
    const others = (await (
      await call(fetch, otherCookie, 'POST', '/v1/calendar/rooms/availability', { roomId: ROOM_ID, ...slot, excludeEventId: master.id })
    ).json()) as { isAvailable: boolean };
    expect(others.isAvailable).toBe(false);
  });

  test('room availability excluding an exception row ignores only that row hold, not the series', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { roomId: ROOM_ID, ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    const moved = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: K[1],
      startLocal: '2027-01-12T15:00:00',
    });
    expect(moved.status).toBe(200);
    const exception = (await moved.json()) as { id: string };
    const check = async (startLocal: string) => {
      const { isAllDay: _isAllDay, ...slot } = timed(startLocal);
      const res = await call(fetch, cookie, 'POST', '/v1/calendar/rooms/availability', { roomId: ROOM_ID, ...slot, excludeEventId: exception.id });
      return ((await res.json()) as { isAvailable: boolean; conflicts: { startAt: string }[] });
    };
    expect((await check('2027-01-12T15:00:00')).isAvailable).toBe(true);
    const master18 = await check('2027-01-18T10:00:00');
    expect(master18.isAvailable).toBe(false);
    expect(master18.conflicts.map((c) => c.startAt)).toEqual([K[2]]);
  });

  test('room availability without rrule uses the stored rule for following and all checks, limited to the remaining tail', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    const otherCookie = await login(fetch, JORDAN.email);
    // One blocker before the tail (Jan 11), one inside it (Jan 25) and one past the series end (Feb 15).
    expect((await call(fetch, otherCookie, 'POST', '/v1/calendar/events', { title: 'Team review', roomId: ROOM_ID, ...timed('2027-01-11T10:30:00', 30) })).status).toBe(201);
    expect((await call(fetch, otherCookie, 'POST', '/v1/calendar/events', { title: 'Board meeting', roomId: ROOM_ID, ...timed('2027-01-25T10:30:00', 30) })).status).toBe(201);
    expect((await call(fetch, otherCookie, 'POST', '/v1/calendar/events', { title: 'Later meeting', roomId: ROOM_ID, ...timed('2027-02-15T10:30:00', 30) })).status).toBe(201);

    const { isAllDay: _isAllDay, ...slot } = timed('2027-01-18T10:00:00');
    const following = (await (
      await call(fetch, cookie, 'POST', '/v1/calendar/rooms/availability', {
        roomId: ROOM_ID,
        ...slot,
        excludeEventId: master.id,
        editScope: 'following',
        instanceStart: K[2],
      })
    ).json()) as { isAvailable: boolean; conflicts: { startAt: string }[] };
    expect(following.isAvailable).toBe(false);
    expect(following.conflicts.map((c) => c.startAt)).toEqual(['2027-01-25T03:30:00.000Z']);

    const { isAllDay: _isAllDayAll, ...slotAll } = timed('2027-01-04T10:00:00');
    const all = (await (
      await call(fetch, cookie, 'POST', '/v1/calendar/rooms/availability', {
        roomId: ROOM_ID,
        ...slotAll,
        excludeEventId: master.id,
        editScope: 'all',
      })
    ).json()) as { isAvailable: boolean; conflicts: { startAt: string }[] };
    expect(all.conflicts.map((c) => c.startAt)).toEqual(['2027-01-11T03:30:00.000Z', '2027-01-25T03:30:00.000Z']);
  });

  test('a stored rule past the input caps still lists its clash, as the server does', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    // Input takes COUNT up to 500, but a stored series may hold more, so the rule is raised to 501 behind the API.
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=500' });
    store.calendar.events.get(master.id)!.rrule = 'FREQ=WEEKLY;COUNT=501';
    // The 501st occurrence is 500 weeks after the first, a Monday at 10:00 in Jakarta (03:00 UTC, the same day).
    const lastDay = new Date(Date.UTC(2027, 0, 4 + 500 * 7)).toISOString().slice(0, 10);
    const otherCookie = await login(fetch, JORDAN.email);
    expect((await call(fetch, otherCookie, 'POST', '/v1/calendar/events', { title: 'Year end review', roomId: ROOM_ID, ...timed(`${lastDay}T10:30:00`, 30) })).status).toBe(201);

    const { isAllDay: _isAllDay, ...slot } = timed('2027-01-04T10:00:00');
    const all = (await (
      await call(fetch, cookie, 'POST', '/v1/calendar/rooms/availability', {
        roomId: ROOM_ID,
        ...slot,
        excludeEventId: master.id,
        editScope: 'all',
      })
    ).json()) as { conflicts: { startAt: string }[] };
    expect(all.conflicts.map((c) => c.startAt)).toEqual([`${lastDay}T03:30:00.000Z`]);
  });

  test('the room timeline pages a series one occurrence at a time without the event id in its cursor', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { roomId: ROOM_ID, ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=3' });
    const base = `/v1/calendar/rooms/timeline?fromAt=2027-01-01T00:00:00.000Z&toAt=2027-02-01T00:00:00.000Z&roomId=${ROOM_ID}&limit=1`;
    const starts: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await call(fetch, cookie, 'GET', cursor === null ? base : `${base}&cursor=${cursor}`);
      expect(res.status).toBe(200);
      const page = (await res.json()) as { data: { startAt: string }[]; nextCursor: string | null };
      starts.push(...page.data.map((e) => e.startAt));
      cursor = page.nextCursor;
      if (cursor !== null) {
        const decoded = atob(cursor.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (cursor.length % 4)) % 4));
        expect(decoded).not.toContain(master.id);
      }
    } while (cursor !== null);
    expect(starts).toEqual([K[0], K[1], K[2]]);
  });

  test('cancelling this past the end of a bounded series is a no-op, off the rule is 400', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    const pastEnd = encodeURIComponent('2027-02-15T03:00:00.000Z');
    expect((await call(fetch, cookie, 'DELETE', `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${pastEnd}`)).status).toBe(204);
    expect((await call(fetch, cookie, 'DELETE', `/v1/calendar/events/${master.id}?editScope=following&instanceStart=${pastEnd}`)).status).toBe(204);
    const offRule = encodeURIComponent('2027-01-06T03:00:00.000Z');
    const rejected = await call(fetch, cookie, 'DELETE', `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${offRule}`);
    expect(rejected.status).toBe(400);
    const body = (await rejected.json()) as { error: { errors: { code: string }[] } };
    expect(body.error.errors).toEqual([expect.objectContaining({ code: 'not_an_occurrence' })]);
  });

  test('padding a single event with rrule turns it into a series', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const single = await call(fetch, cookie, 'POST', '/v1/calendar/events', { title: 'Platform standup', ...timed('2027-01-04T10:00:00') });
    expect(single.status).toBe(201);
    const singleId = ((await single.json()) as { id: string }).id;
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${singleId}`, { rrule: 'FREQ=WEEKLY;COUNT=6' });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { id: string; rrule: string };
    expect(updated.id).toBe(singleId);
    expect(updated.rrule).toBe('FREQ=WEEKLY;COUNT=6');
    expect(await listStarts(fetch, cookie, singleId)).toEqual(K);
  });

  test('a no-op series edit writes no audit row and creates no exception', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, { ...timed('2027-01-04T10:00:00'), rrule: 'FREQ=WEEKLY;COUNT=6' });
    const before = store.auditLogs.length;
    const all = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, { editScope: 'all', title: 'Platform standup' });
    expect(all.status).toBe(200);
    expect(((await all.json()) as { id: string }).id).toBe(master.id);
    const scoped = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: K[1],
      title: 'Platform standup',
    });
    expect(scoped.status).toBe(200);
    const following = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'following',
      instanceStart: K[3],
    });
    expect(following.status).toBe(200);
    expect(((await following.json()) as { id: string }).id).toBe(master.id);
    expect(store.auditLogs.length).toBe(before);
    expect([...store.calendar.events.values()].filter((e) => e.seriesId === master.id)).toEqual([]);
  });

  test('a series edit whose attendee list includes the organizer is still a no-op', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, {
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
      attendeeIds: [JORDAN.id],
    });
    const before = store.auditLogs.length;
    // The server drops the organizer from the request's list, so re-sending it changes nothing.
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'all',
      attendeeIds: [ALEX.id, JORDAN.id],
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { id: string }).id).toBe(master.id);
    expect(store.auditLogs.length).toBe(before);
    expect([...store.calendar.events.values()].filter((e) => e.seriesId === master.id)).toEqual([]);
  });

  test('a single-event edit whose attendee list includes the organizer is still a no-op', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const single = await createSeries(fetch, cookie, {
      ...timed('2027-01-04T10:00:00'),
      attendeeIds: [JORDAN.id],
    });
    const before = store.auditLogs.length;
    // The server drops the organizer from the request's list, so re-sending it changes nothing.
    // `rrule: null` addresses the series handler's single-event path, as on the server.
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${single.id}`, {
      rrule: null,
      attendeeIds: [ALEX.id, JORDAN.id],
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { id: string }).id).toBe(single.id);
    expect(store.auditLogs.length).toBe(before);
  });

  test('an occurrence edit whose attendee list includes the organizer is still a no-op', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const cookie = await login(fetch, ALEX.email);
    const master = await createSeries(fetch, cookie, {
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
      attendeeIds: [JORDAN.id],
    });
    const before = store.auditLogs.length;
    // A `this` edit of one occurrence that stores no exception is a no-op.
    const scoped = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: K[1],
      attendeeIds: [ALEX.id, JORDAN.id],
    });
    expect(scoped.status).toBe(200);
    expect(store.auditLogs.length).toBe(before);
    expect([...store.calendar.events.values()].filter((e) => e.seriesId === master.id)).toEqual([]);

    // The same edit addressed to the exception row itself is a no-op too.
    const moved = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: K[1],
      title: 'Design review',
    });
    expect(moved.status).toBe(200);
    const exception = (await moved.json()) as { id: string };
    const beforeException = store.auditLogs.length;
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${exception.id}`, {
      attendeeIds: [ALEX.id, JORDAN.id],
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { id: string }).id).toBe(exception.id);
    expect(store.auditLogs.length).toBe(beforeException);
  });
});
