import { describe, expect, test } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const WEEKLY_A = 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T030000Z';
const JAN_FEB = 'fromAt=2027-01-01T00:00:00.000Z&toAt=2027-03-01T00:00:00.000Z';

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

async function login(fetch: Fetch): Promise<string> {
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ALEX.email, password: 'anything' }),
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

function jakarta(startLocal: string): Record<string, unknown> {
  return { isAllDay: false, startLocal, timeZone: 'Asia/Jakarta', durationMinutes: 60 };
}

async function createSeries(fetch: Fetch, cookie: string, body: Record<string, unknown>) {
  const res = await call(fetch, cookie, 'POST', '/v1/calendar/events', { title: 'Platform standup', ...body });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; rrule: string };
}

async function listSeriesKeys(fetch: Fetch, cookie: string, seriesId: string): Promise<string[]> {
  const res = await call(fetch, cookie, 'GET', `/v1/calendar/events?${JAN_FEB}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    data: { seriesId: string | null; isAllDay: boolean; startAt: string; startOn: string | null }[];
  };
  return body.data
    .filter((e) => e.seriesId === seriesId)
    .map((e) => (e.isAllDay ? e.startOn! : e.startAt))
    .sort();
}

describe('demo series PATCH keeps the last day when only the start changes', () => {
  test('row a: later time on all keeps the last Monday', async () => {
    const fetch = createDemoFetchWithStore(new DemoStore(), { browserSession: false });
    const cookie = await login(fetch);
    const master = await createSeries(fetch, cookie, { ...jakarta('2027-01-04T10:00:00'), rrule: WEEKLY_A });
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'all',
      startLocal: '2027-01-04T15:00:00',
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { rrule: string };
    expect(updated.rrule).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z');
    expect(await listSeriesKeys(fetch, cookie, master.id)).toEqual([
      '2027-01-04T08:00:00.000Z',
      '2027-01-11T08:00:00.000Z',
      '2027-01-18T08:00:00.000Z',
      '2027-01-25T08:00:00.000Z',
    ]);
  });

  test('row c: later time on following from 11 Jan keeps 1 left in old and 3 in new', async () => {
    const fetch = createDemoFetchWithStore(new DemoStore(), { browserSession: false });
    const cookie = await login(fetch);
    const master = await createSeries(fetch, cookie, { ...jakarta('2027-01-04T10:00:00'), rrule: WEEKLY_A });
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'following',
      instanceStart: '2027-01-11T03:00:00.000Z',
      startLocal: '2027-01-11T15:00:00',
    });
    expect(res.status).toBe(200);
    const tail = (await res.json()) as { id: string; rrule: string };
    expect(tail.rrule).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T080000Z');
    expect(await listSeriesKeys(fetch, cookie, master.id)).toEqual(['2027-01-04T03:00:00.000Z']);
    expect(await listSeriesKeys(fetch, cookie, tail.id)).toEqual([
      '2027-01-11T08:00:00.000Z',
      '2027-01-18T08:00:00.000Z',
      '2027-01-25T08:00:00.000Z',
    ]);
  });

  test('row d: timed to all-day keeps the last Monday as a date', async () => {
    const fetch = createDemoFetchWithStore(new DemoStore(), { browserSession: false });
    const cookie = await login(fetch);
    const master = await createSeries(fetch, cookie, { ...jakarta('2027-01-04T10:00:00'), rrule: WEEKLY_A });
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'all',
      isAllDay: true,
      startOn: '2027-01-04',
      endOn: '2027-01-04',
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { rrule: string };
    expect(updated.rrule).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125');
    expect(await listSeriesKeys(fetch, cookie, master.id)).toEqual([
      '2027-01-04',
      '2027-01-11',
      '2027-01-18',
      '2027-01-25',
    ]);
  });

  test('row e: all-day to timed keeps the last Monday', async () => {
    const fetch = createDemoFetchWithStore(new DemoStore(), { browserSession: false });
    const cookie = await login(fetch);
    const master = await createSeries(fetch, cookie, {
      isAllDay: true,
      startOn: '2027-01-04',
      endOn: '2027-01-04',
      rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125',
    });
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'all',
      isAllDay: false,
      startLocal: '2027-01-04T10:00:00',
      timeZone: 'Asia/Jakarta',
      durationMinutes: 60,
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { rrule: string };
    expect(updated.rrule).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T030000Z');
    expect(await listSeriesKeys(fetch, cookie, master.id)).toEqual([
      '2027-01-04T03:00:00.000Z',
      '2027-01-11T03:00:00.000Z',
      '2027-01-18T03:00:00.000Z',
      '2027-01-25T03:00:00.000Z',
    ]);
  });

  test('row f: earlier time on daily whose UNTIL falls before old time keeps 21 occurrences, none on 25 Jan', async () => {
    const fetch = createDemoFetchWithStore(new DemoStore(), { browserSession: false });
    const cookie = await login(fetch);
    const master = await createSeries(fetch, cookie, {
      ...jakarta('2027-01-04T12:00:00'),
      rrule: 'FREQ=DAILY;UNTIL=20270125T030000Z',
    });
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'all',
      startLocal: '2027-01-04T09:00:00',
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { rrule: string };
    expect(updated.rrule).toBe('FREQ=DAILY;UNTIL=20270124T020000Z');
    const keys = await listSeriesKeys(fetch, cookie, master.id);
    expect(keys).toHaveLength(21);
    expect(keys[keys.length - 1]).toBe('2027-01-24T02:00:00.000Z');
  });

  test('row h: title only keeps UNTIL unchanged', async () => {
    const fetch = createDemoFetchWithStore(new DemoStore(), { browserSession: false });
    const cookie = await login(fetch);
    const master = await createSeries(fetch, cookie, { ...jakarta('2027-01-04T10:00:00'), rrule: WEEKLY_A });
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'all',
      title: 'Platform sync',
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { rrule: string };
    expect(updated.rrule).toBe(WEEKLY_A);
    expect(await listSeriesKeys(fetch, cookie, master.id)).toHaveLength(4);
  });

  test('an explicit rrule in the body is used as sent without moving UNTIL', async () => {
    const fetch = createDemoFetchWithStore(new DemoStore(), { browserSession: false });
    const cookie = await login(fetch);
    const master = await createSeries(fetch, cookie, { ...jakarta('2027-01-04T10:00:00'), rrule: WEEKLY_A });
    const res = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'all',
      startLocal: '2027-01-04T15:00:00',
      rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270118T080000Z',
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { rrule: string };
    expect(updated.rrule).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270118T080000Z');
    expect(await listSeriesKeys(fetch, cookie, master.id)).toHaveLength(3);
  });
});
