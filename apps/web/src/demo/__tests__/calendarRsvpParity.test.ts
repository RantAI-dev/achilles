// Parity with the Rust server for whole-series answers, exception-scoped access,
// and conference guard order (crates/achilles-calendar/src/events/rsvp.rs and
// conference.rs). These fail while the demo diverges from the server.
import { describe, expect, test } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const CHRIS = usersFixture.find((u) => u.email === 'chris@rantai.test')!;
const DAVID = usersFixture.find((u) => u.email === 'david@rantai.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;

const TEAM_ENGINEERING = 'abba459e-8f2d-5ac3-900c-5b961a21b6ff';

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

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

interface AttendeeView { userId: string; rsvp: string; proposedStartAt: string | null }
interface EventView { id: string; seriesId: string | null; startAt: string; attendees: AttendeeView[] }

async function getEvent(fetch: Fetch, cookie: string, id: string): Promise<EventView> {
  const res = await call(fetch, cookie, 'GET', `/v1/calendar/events/${id}`);
  expect(res.status).toBe(200);
  return (await res.json()) as EventView;
}

async function window(fetch: Fetch, cookie: string): Promise<EventView[]> {
  const res = await call(fetch, cookie, 'GET', '/v1/calendar/events?fromAt=2027-01-01T00:00:00.000Z&toAt=2027-02-01T00:00:00.000Z');
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: EventView[] };
  return body.data;
}

async function errCode(fetch: Fetch, res: Response): Promise<string> {
  const body = (await res.json()) as { error: { code: string; errors?: { field: string; code: string }[] } };
  return body.error.code;
}

describe('whole-series answers match the server', () => {
  test('a whole-series proposal lands on the master only, not on exception rows', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const chris = await login(fetch, CHRIS.email);
    const master = await createSeries(fetch, alex, { attendeeIds: [CHRIS.id] });
    const moved = await call(fetch, alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this', instanceStart: K[1], title: 'Platform standup (demo day)',
    });
    expect(moved.status).toBe(200);
    const exception = (await moved.json()) as { id: string };

    const proposal = { startAt: '2027-01-04T07:00:00.000Z', endAt: '2027-01-04T08:00:00.000Z' };
    expect((await call(fetch, chris, 'POST', `/v1/calendar/events/${master.id}/propose-time`, proposal)).status).toBe(200);

    const seenMaster = await getEvent(fetch, alex, master.id);
    expect(seenMaster.attendees.find((a) => a.userId === CHRIS.id)?.proposedStartAt).toBe(proposal.startAt);
    const seenException = await getEvent(fetch, alex, exception.id);
    expect(seenException.attendees.find((a) => a.userId === CHRIS.id)?.proposedStartAt).toBeNull();
  });

  test('a whole-series tentative answer deletes one-occurrence overrides, so the occurrence falls back to the master', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const chris = await login(fetch, CHRIS.email);
    const master = await createSeries(fetch, alex, { attendeeIds: [CHRIS.id] });

    const seriesProposal = { startAt: '2027-01-04T07:00:00.000Z', endAt: '2027-01-04T08:00:00.000Z' };
    expect((await call(fetch, chris, 'POST', `/v1/calendar/events/${master.id}/propose-time`, seriesProposal)).status).toBe(200);
    const occProposal = { startAt: '2027-01-18T07:00:00.000Z', endAt: '2027-01-18T08:00:00.000Z', instanceStart: K[2] };
    expect((await call(fetch, chris, 'POST', `/v1/calendar/events/${master.id}/propose-time`, occProposal)).status).toBe(200);
    expect((await call(fetch, chris, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'tentative' })).status).toBe(200);

    const occ = (await window(fetch, alex)).filter((e) => e.seriesId === master.id);
    expect(occ.map((e) => e.attendees.find((a) => a.userId === CHRIS.id)?.rsvp)).toEqual(Array(4).fill('tentative'));
    const mine = occ.map((e) => e.attendees.find((a) => a.userId === CHRIS.id)?.proposedStartAt ?? null);
    expect(mine).toEqual(Array(4).fill(seriesProposal.startAt));
  });

  test('a whole-series answer still reaches live exception rows', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const chris = await login(fetch, CHRIS.email);
    const master = await createSeries(fetch, alex, { attendeeIds: [CHRIS.id] });
    const moved = await call(fetch, alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this', instanceStart: K[1], title: 'Platform standup (demo day)',
    });
    expect(moved.status).toBe(200);
    const exception = (await moved.json()) as { id: string };

    expect((await call(fetch, chris, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'accepted' })).status).toBe(200);
    expect((await getEvent(fetch, alex, exception.id)).attendees.find((a) => a.userId === CHRIS.id)?.rsvp).toBe('accepted');
  });
});
describe('occurrence access matches the server', () => {
  test('a person on only one moved occurrence can answer it, and a person removed from it gets 403', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const jordan = await login(fetch, JORDAN.email);
    const alex = await login(fetch, ALEX.email);
    const david = await login(fetch, DAVID.email);
    const master = await createSeries(fetch, jordan, {
      layer: 'team', teamId: TEAM_ENGINEERING, visibility: 'default', attendeeIds: [ALEX.id],
    });
    const moved = await call(fetch, jordan, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this', instanceStart: K[1], title: 'Platform standup (demo day)', attendeeIds: [DAVID.id],
    });
    expect(moved.status).toBe(200);
    const exception = (await moved.json()) as { id: string };
    const exceptionAttendees = (await getEvent(fetch, jordan, exception.id)).attendees.map((a) => a.userId);
    expect(exceptionAttendees).toContain(DAVID.id);
    expect(exceptionAttendees).not.toContain(ALEX.id);

    const asDavid = await call(fetch, david, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'accepted', instanceStart: K[1] });
    expect(asDavid.status).toBe(200);
    expect(await asDavid.clone().json()).toMatchObject({ eventId: exception.id, instanceStart: K[1], rsvp: 'accepted' });

    const asAlex = await call(fetch, alex, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'accepted', instanceStart: K[1] });
    expect(asAlex.status).toBe(403);
    expect(await errCode(fetch, asAlex)).toBe('permission_denied');
  });
});
describe('conference guard order matches the server', () => {
  async function setup() {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const chris = await login(fetch, CHRIS.email);
    return { store, fetch, alex, chris };
  }

  test('POST on an exception row or out-of-office answers 400 on eventId, before any cancellation check', async () => {
    const { fetch, alex, chris } = await setup();
    const master = await createSeries(fetch, alex, { attendeeIds: [CHRIS.id] });
    const moved = await call(fetch, alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this', instanceStart: K[1], title: 'Platform standup (demo day)',
    });
    expect(moved.status).toBe(200);
    const exception = (await moved.json()) as { id: string };

    const onException = await call(fetch, alex, 'POST', `/v1/calendar/events/${exception.id}/conference`);
    expect(onException.status).toBe(400);
    const onExceptionBody = (await onException.json()) as { error: { code: string; errors: { field: string; code: string }[] } };
    expect(onExceptionBody.error.code).toBe('invalid_request');
    expect(onExceptionBody.error.errors.map((e) => e.field)).toEqual(['eventId']);
    expect(onExceptionBody.error.errors.map((e) => e.code)).toEqual(['invalid']);

    const oooRes = await call(fetch, alex, 'POST', '/v1/calendar/events', {
      title: 'Leave', kind: 'ooo', showAs: 'ooo', isAllDay: true, startOn: '2027-01-06', endOn: '2027-01-08',
    });
    expect(oooRes.status).toBe(201);
    const ooo = (await oooRes.json()) as { id: string };
    const onOoo = await call(fetch, alex, 'POST', `/v1/calendar/events/${ooo.id}/conference`);
    expect(onOoo.status).toBe(400);
    expect(((await onOoo.json()) as { error: { errors: { field: string }[] } }).error.errors.map((e) => e.field)).toEqual(['eventId']);

    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${ooo.id}`)).status).toBe(204);
    const onCancelledOoo = await call(fetch, alex, 'POST', `/v1/calendar/events/${ooo.id}/conference`);
    expect(onCancelledOoo.status).toBe(400);
    expect(((await onCancelledOoo.json()) as { error: { errors: { field: string }[] } }).error.errors.map((e) => e.field)).toEqual(['eventId']);
  });

  test('DELETE on a cancelled or out-of-office event matches the server instead of answering 204', async () => {
    const { fetch, alex } = await setup();
    const single = await call(fetch, alex, 'POST', '/v1/calendar/events', {
      title: 'Weekly product sync', isAllDay: false, startLocal: '2027-01-06T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60,
    });
    expect(single.status).toBe(201);
    const ev = (await single.json()) as { id: string };
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${ev.id}`)).status).toBe(204);
    const onCancelled = await call(fetch, alex, 'DELETE', `/v1/calendar/events/${ev.id}/conference`);
    expect(onCancelled.status).toBe(409);
    expect(await errCode(fetch, onCancelled)).toBe('conflict');

    const oooRes = await call(fetch, alex, 'POST', '/v1/calendar/events', {
      title: 'Leave', kind: 'ooo', showAs: 'ooo', isAllDay: true, startOn: '2027-01-06', endOn: '2027-01-08',
    });
    expect(oooRes.status).toBe(201);
    const ooo = (await oooRes.json()) as { id: string };
    const onOoo = await call(fetch, alex, 'DELETE', `/v1/calendar/events/${ooo.id}/conference`);
    expect(onOoo.status).toBe(400);
    const onOooBody = (await onOoo.json()) as { error: { code: string; errors: { field: string; code: string }[] } };
    expect(onOooBody.error.code).toBe('invalid_request');
    expect(onOooBody.error.errors.map((e) => e.field)).toEqual(['eventId']);
  });
});
