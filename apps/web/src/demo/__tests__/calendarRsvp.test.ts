// Store logic of RSVP, propose time, reminders and Achilles Meeting on the demo transport
// (docs/calendar-meetings.md "Calendar"). The contract suites tests/contract/calendar-rsvp.contract.test.ts
// and calendar-notifications.contract.test.ts cover the same behaviour through the HTTP surface.
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { fireDueReminders, reminderNowMs } from '../calendarReminders';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const CHRIS = usersFixture.find((u) => u.email === 'chris@rantai.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

/** Mondays 10:00 Jakarta from 2027-01-04: the occurrence keys of the weekly series below. */
const K = [
  '2027-01-04T03:00:00.000Z',
  '2027-01-11T03:00:00.000Z',
  '2027-01-18T03:00:00.000Z',
  '2027-01-25T03:00:00.000Z',
];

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

async function createSeries(fetch: Fetch, cookie: string, body: Record<string, unknown>): Promise<{ id: string }> {
  const res = await call(fetch, cookie, 'POST', '/v1/calendar/events', {
    title: 'Platform standup',
    rrule: 'FREQ=WEEKLY;COUNT=4',
    isAllDay: false,
    startLocal: '2027-01-04T10:00:00',
    timeZone: 'Asia/Jakarta',
    durationMinutes: 60,
    ...body,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

/** Occurrence rows of a series as `[instanceStart, attendee's rsvp]`, in start order. */
async function rsvpByOccurrence(fetch: Fetch, cookie: string, masterId: string, userId: string): Promise<[string, string | undefined][]> {
  const res = await call(fetch, cookie, 'GET', '/v1/calendar/events?fromAt=2027-01-01T00:00:00.000Z&toAt=2027-02-01T00:00:00.000Z');
  const body = (await res.json()) as { data: { seriesId: string | null; recurrenceInstanceStart: string | null; startAt: string; attendees: { userId: string; rsvp: string }[] }[] };
  return body.data
    .filter((e) => e.seriesId === masterId)
    .map((e) => [e.startAt, e.attendees.find((a) => a.userId === userId)?.rsvp] as [string, string | undefined]);
}

describe('calendar RSVP answers on the demo store', () => {
  test('a whole-series answer applies to each occurrence, and an occurrence answer differs only on its own occurrence', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const chris = await login(fetch, CHRIS.email);
    const master = await createSeries(fetch, alex, { attendeeIds: [CHRIS.id] });

    expect((await call(fetch, chris, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'accepted' })).status).toBe(200);
    const declined = await call(fetch, chris, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'declined', instanceStart: K[1] });
    expect(await declined.json()).toMatchObject({ eventId: master.id, instanceStart: K[1], rsvp: 'declined' });

    const rows = await rsvpByOccurrence(fetch, alex, master.id, CHRIS.id);
    expect(rows.map(([, rsvp]) => rsvp)).toEqual(['accepted', 'declined', 'accepted', 'accepted']);

    // A later whole-series answer replaces the occurrence answer too.
    await call(fetch, chris, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'tentative' });
    const after = await rsvpByOccurrence(fetch, alex, master.id, CHRIS.id);
    expect(after.map(([, rsvp]) => rsvp)).toEqual(['tentative', 'tentative', 'tentative', 'tentative']);
  });

  test('a proposal on one occurrence is kept by a later decline and cleared by a later accept', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const chris = await login(fetch, CHRIS.email);
    const master = await createSeries(fetch, alex, { attendeeIds: [CHRIS.id] });

    const proposal = { startAt: '2027-01-18T07:00:00.000Z', endAt: '2027-01-18T08:00:00.000Z', instanceStart: K[2] };
    await call(fetch, chris, 'POST', `/v1/calendar/events/${master.id}/propose-time`, proposal);
    await call(fetch, chris, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'tentative', instanceStart: K[2] });
    const occurrence = await (await call(fetch, alex, 'GET', '/v1/calendar/events?fromAt=2027-01-01T00:00:00.000Z&toAt=2027-02-01T00:00:00.000Z')).json() as {
      data: { startAt: string; attendees: { userId: string; proposedStartAt: string | null }[] }[];
    };
    const proposed = occurrence.data.filter((e) => e.startAt === K[2])[0].attendees.find((a) => a.userId === CHRIS.id);
    expect(proposed?.proposedStartAt).toBe(proposal.startAt);

    const accepted = await call(fetch, chris, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'accepted', instanceStart: K[2] });
    expect(await accepted.json()).toMatchObject({ rsvp: 'accepted', proposedStartAt: null, proposedEndAt: null });
  });

  test('an answer to an organizer is refused and a non-attendee gets 404', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const jordan = await login(fetch, JORDAN.email);
    const master = await createSeries(fetch, alex, { attendeeIds: [CHRIS.id] });

    expect((await call(fetch, alex, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'accepted' })).status).toBe(409);
    expect((await call(fetch, jordan, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'accepted' })).status).toBe(404);
  });
});

describe('calendar reminder clock on the demo store', () => {
  test('a reminder fires once per recipient, skips declined attendees, and a second pass delivers nothing new', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const chris = await login(fetch, CHRIS.email);
    const jordanRsvp = await login(fetch, JORDAN.email);
    const startMs = Date.now() + 30 * 60_000;
    const startLocal = new Date(startMs).toISOString().slice(0, 19);
    const event = await createSeries(fetch, alex, {
      title: 'Weekly product sync',
      rrule: undefined,
      isAllDay: false,
      startLocal,
      timeZone: 'UTC',
      durationMinutes: 60,
      reminderMinutes: 10,
      attendeeIds: [CHRIS.id, JORDAN.id],
    });
    await call(fetch, chris, 'POST', `/v1/calendar/events/${event.id}/rsvp`, { rsvp: 'declined' });

    const orgId = orgFixture.id;
    const at = startMs - 10 * 60_000;
    expect(fireDueReminders(store, orgId, at - 60_000)).toBe(0);
    expect(fireDueReminders(store, orgId, at + 1_000)).toBe(1);
    expect(fireDueReminders(store, orgId, at + 2_000)).toBe(0);

    const reminders = (userId: string, token: string) =>
      call(fetch, token, 'GET', '/v1/notifications').then(async (r) =>
        ((await r.json()) as { data: { kind: string; recipientId: string; preview: string | null; actorId: string | null }[] }).data.filter(
          (n) => n.kind === 'calendar_reminder' && n.recipientId === userId
        )
      );
    expect((await reminders(ALEX.id, alex)).map((n) => [n.preview, n.actorId])).toEqual([['Weekly product sync', null]]);
    expect((await reminders(JORDAN.id, jordanRsvp))).toHaveLength(1);
    expect(await reminders(CHRIS.id, chris)).toEqual([]);
  });

  test('the reminder clock moves forward per org and two concurrent advances deliver a reminder once', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const startMs = Date.now() + 30 * 60_000;
    const event = await createSeries(fetch, alex, {
      rrule: undefined,
      startLocal: new Date(startMs).toISOString().slice(0, 19),
      timeZone: 'UTC',
      durationMinutes: 60,
      reminderMinutes: 10,
    });

    const orgId = orgFixture.id;
    const fixtures = store.contractFixtures();
    const before = reminderNowMs(store, orgId);
    const advance = (seconds: number) => fixtures.advanceScheduledJobs({ orgId, advanceSeconds: seconds, kind: 'calendar.reminder' });
    const [a, b] = await Promise.all([advance(21 * 60), advance(21 * 60)]);
    expect(a.processed + b.processed).toBe(1);
    expect(reminderNowMs(store, orgId) - before).toBeGreaterThanOrEqual(42 * 60_000 - 1_000);
    expect(store.calendar.deliveredReminders.has(`${event.id}|single`)).toBe(true);
  });
});
