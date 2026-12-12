// Joining a series meeting whose current occurrence is cancelled, on the demo transport (door 1):
// the same cases as the server gate in crates/achilles-meetings/src/occurrence_gate.rs (plan cases
// 1 to 11), driven through the demo store's clock. The server runs its half in
// crates/achilles-meetings/tests/postgres/occurrence_join.rs and tests/contract/meetings-occurrence.contract.test.ts.
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;
const ORG_ID = orgFixture.id;
const DAY_MS = 86_400_000;
/** 09:00 UTC on 2027-01-04: the first occurrence of every series below. */
const FIRST_MS = Date.parse('2027-01-04T09:00:00.000Z');

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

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
  return { isAllDay: false, startLocal, timeZone: 'UTC', durationMinutes };
}

/** The fake clock reading for `minutes` past 09:00 UTC on the occurrence `index` days after the first. */
function at(index: number, minutes: number): number {
  return FIRST_MS + index * DAY_MS + minutes * 60_000;
}

function keyAt(index: number): string {
  return new Date(at(index, 0)).toISOString();
}

interface JoinSetup {
  store: DemoStore;
  fetch: Fetch;
  alex: string;
  jordan: string;
  setNow(ms: number): void;
}

async function setup(): Promise<JoinSetup> {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { browserSession: false });
  let nowMs = at(0, 30);
  // The join handler reads the clock through the meetings store, so this is the only clock to fake.
  store.meetings.nowMs = () => nowMs;
  return {
    store,
    fetch,
    alex: await login(fetch, ALEX.email),
    jordan: await login(fetch, JORDAN.email),
    setNow(ms: number) {
      nowMs = ms;
    },
  };
}

async function createEvent(
  s: JoinSetup,
  body: Record<string, unknown>,
): Promise<{ id: string; startAt: string }> {
  const res = await call(s.fetch, s.alex, 'POST', '/v1/calendar/events', body);
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; startAt: string };
}

/** A daily 09:00 UTC series of `count` one-hour occurrences, with its meeting added. */
async function dailySeries(s: JoinSetup, count: number) {
  const master = await createEvent(s, {
    title: 'Occurrence join series',
    attendeeIds: [JORDAN.id],
    ...timed('2027-01-04T09:00:00'),
    rrule: `FREQ=DAILY;COUNT=${count}`,
  });
  const linked = await call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${master.id}/conference`);
  expect(linked.status).toBe(200);
  const { conference } = (await linked.json()) as { conference: { meetingId: string } };
  const meeting = s.store.meetings.meetings.get(conference.meetingId)!;
  expect(meeting).toBeDefined();
  return { master, meetingId: conference.meetingId, meeting };
}

async function cancelThis(s: JoinSetup, masterId: string, index: number): Promise<void> {
  const url = `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(keyAt(index))}`;
  expect((await call(s.fetch, s.alex, 'DELETE', url)).status).toBe(204);
}

async function cancelFollowing(s: JoinSetup, masterId: string, index: number): Promise<void> {
  const url = `/v1/calendar/events/${masterId}?editScope=following&instanceStart=${encodeURIComponent(keyAt(index))}`;
  expect((await call(s.fetch, s.alex, 'DELETE', url)).status).toBe(204);
}

async function moveThis(s: JoinSetup, masterId: string, index: number, startLocal: string): Promise<void> {
  const res = await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
    editScope: 'this',
    instanceStart: keyAt(index),
    startLocal,
  });
  expect(res.status).toBe(200);
}

function resetIdle(s: JoinSetup, meetingId: string): void {
  const meeting = s.store.meetings.meetings.get(meetingId)!;
  meeting.status = 'idle';
  meeting.startedAtMs = null;
  meeting.emptySinceMs = null;
}

function setLive(s: JoinSetup, meetingId: string, startedAtMs: number): void {
  const meeting = s.store.meetings.meetings.get(meetingId)!;
  meeting.status = 'live';
  meeting.startedAtMs = startedAtMs;
  meeting.emptySinceMs = startedAtMs;
}

async function expectJoin(
  s: JoinSetup,
  cookie: string,
  meetingId: string,
  status: number,
  code?: string,
): Promise<void> {
  const res = await call(s.fetch, cookie, 'POST', `/v1/meetings/${meetingId}/join`);
  expect(res.status).toBe(status);
  if (code !== undefined) {
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(code);
  }
}

describe('occurrence join gate on the demo transport', () => {
  test('case 1 and 4: a cancelled occurrence refuses attendee and host in its span and early window; neighbours join', async () => {
    const s = await setup();
    const { master, meetingId } = await dailySeries(s, 5);
    await cancelThis(s, master.id, 1);

    s.setNow(at(0, 30));
    await expectJoin(s, s.jordan, meetingId, 200);
    resetIdle(s, meetingId);

    // Between occurrences, and one millisecond before the early window opens, the join is allowed.
    s.setNow(at(0, 180));
    await expectJoin(s, s.jordan, meetingId, 200);
    resetIdle(s, meetingId);
    s.setNow(at(1, -15) - 1);
    await expectJoin(s, s.jordan, meetingId, 200);
    resetIdle(s, meetingId);

    // The early window opens exactly fifteen minutes before the cancelled start.
    s.setNow(at(1, -15));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_occurrence_cancelled');
    s.setNow(at(1, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_occurrence_cancelled');
    // The host gets no exemption in a cancelled slot.
    await expectJoin(s, s.alex, meetingId, 409, 'meeting_occurrence_cancelled');

    // The span ends at the occurrence end, and the next occurrence joins normally.
    s.setNow(at(1, 60));
    await expectJoin(s, s.jordan, meetingId, 200);
    resetIdle(s, meetingId);
    s.setNow(at(2, 30));
    await expectJoin(s, s.jordan, meetingId, 200);
  });

  test('case 2: a moved occurrence joins at its new time, and its original slot is free', async () => {
    const s = await setup();
    const { master, meetingId } = await dailySeries(s, 5);
    await moveThis(s, master.id, 1, '2027-01-05T12:00:00');
    await cancelThis(s, master.id, 2);

    s.setNow(at(2, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_occurrence_cancelled');
    s.setNow(at(1, 210));
    await expectJoin(s, s.jordan, meetingId, 200);
    resetIdle(s, meetingId);
    s.setNow(at(1, 30));
    await expectJoin(s, s.jordan, meetingId, 200);
  });

  test('case 3: an overrunning session stays joinable inside the next, cancelled occurrence', async () => {
    const s = await setup();
    const { master, meetingId } = await dailySeries(s, 3);
    await cancelThis(s, master.id, 1);

    s.setNow(at(1, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_occurrence_cancelled');
    setLive(s, meetingId, at(0, 10));
    await expectJoin(s, s.jordan, meetingId, 200);
  });

  test('case 5: cancelling the live session occurrence keeps the people in it, and refuses a new join', async () => {
    const s = await setup();
    const { master, meetingId, meeting } = await dailySeries(s, 3);
    await cancelThis(s, master.id, 1);
    setLive(s, meetingId, at(1, 10));
    const host = meeting.participants.find((p) => p.role === 'host')!;
    host.connectedAtMs = at(1, 10);

    s.setNow(at(1, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_occurrence_cancelled');
    expect(meeting.status).toBe('live');
    expect(host.connectedAtMs).toBe(at(1, 10));

    // After the cancelled span the session's own answer still refuses (decision step 3).
    s.setNow(at(1, 120));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_occurrence_cancelled');
  });

  test('case 6: a session started twenty minutes before a cancelled occurrence cannot be joined inside it', async () => {
    const s = await setup();
    const { master, meetingId } = await dailySeries(s, 3);
    await cancelThis(s, master.id, 1);
    setLive(s, meetingId, at(1, -20));

    s.setNow(at(1, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_occurrence_cancelled');
  });

  test('case 7: a moved open occurrence wins over a cancelled slot its early window reaches into', async () => {
    const s = await setup();
    const { master, meetingId } = await dailySeries(s, 3);
    await cancelThis(s, master.id, 2);
    await moveThis(s, master.id, 1, '2027-01-06T10:05:00');

    s.setNow(at(2, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_occurrence_cancelled');
    s.setNow(at(2, 55));
    await expectJoin(s, s.jordan, meetingId, 200);
  });

  test('case 8: cancelling this and following refuses a join in the old slot as meeting_ended', async () => {
    const s = await setup();
    const { master, meetingId } = await dailySeries(s, 5);
    await cancelFollowing(s, master.id, 2);

    s.setNow(at(2, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');
  });

  test('case 9: a cancelled master, and a cancelled single event, refuse as meeting_ended even while the meeting is idle', async () => {
    const s = await setup();
    const { master, meetingId, meeting } = await dailySeries(s, 3);
    // Cancel the master on the record only: the meeting itself was never ended.
    s.store.calendar.events.get(master.id)!.cancelledAt = new Date(at(0, 0)).toISOString();
    expect(meeting.status).toBe('idle');
    expect(meeting.orgId).toBe(ORG_ID);

    s.setNow(at(0, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');

    const single = await createEvent(s, {
      title: 'Occurrence join single',
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T09:00:00'),
    });
    const linked = await call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${single.id}/conference`);
    expect(linked.status).toBe(200);
    const { conference } = (await linked.json()) as { conference: { meetingId: string } };
    s.store.calendar.events.get(single.id)!.cancelledAt = new Date(at(0, 0)).toISOString();
    await expectJoin(s, s.jordan, conference.meetingId, 409, 'meeting_ended');
  });

  test('case 10: an open occurrence now wins over the live session cancelled occurrence', async () => {
    const s = await setup();
    const { master, meetingId } = await dailySeries(s, 3);
    await cancelThis(s, master.id, 2);
    await moveThis(s, master.id, 1, '2027-01-06T10:05:00');
    setLive(s, meetingId, at(2, 10));

    s.setNow(at(2, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_occurrence_cancelled');
    s.setNow(at(2, 55));
    await expectJoin(s, s.jordan, meetingId, 200);
  });

  test('case 11: a locked meeting in a cancelled slot answers the occurrence error, before locked and lobby', async () => {
    const s = await setup();
    const { master, meetingId, meeting } = await dailySeries(s, 5);
    await cancelThis(s, master.id, 1);
    meeting.isLocked = true;

    s.setNow(at(1, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_occurrence_cancelled');

    // The lobby branch is next in line: a pending participant is refused, not moved to waiting.
    meeting.isLocked = false;
    meeting.isLobbyEnabled = true;
    const guest = meeting.participants.find((p) => p.userId === JORDAN.id)!;
    guest.admissionState = 'pending';
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_occurrence_cancelled');
    expect(guest.admissionState).toBe('pending');
  });

  test('a calendar meeting is provisioned scheduled and idle, and the gate keys on the kind', async () => {
    const s = await setup();
    const { master, meetingId, meeting } = await dailySeries(s, 3);
    // The server provisioner inserts kind `scheduled`, status `idle` (conference.rs).
    expect(meeting.kind).toBe('scheduled');
    expect(meeting.status).toBe('idle');
    const fetched = await call(s.fetch, s.alex, 'GET', `/v1/meetings/${meetingId}`);
    expect(fetched.status).toBe(200);
    expect(((await fetched.json()) as { kind: string; status: string }).kind).toBe('scheduled');

    await cancelThis(s, master.id, 1);
    s.setNow(at(1, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_occurrence_cancelled');

    // The kind is the gate key, as in the server precheck: the same calendar link on a
    // non-scheduled meeting does not refuse the join.
    meeting.kind = 'instant';
    await expectJoin(s, s.jordan, meetingId, 200);
  });

  test('a host end returns a live calendar meeting to idle, and the next occurrence can be joined', async () => {
    const s = await setup();
    const { meetingId, meeting } = await dailySeries(s, 3);
    setLive(s, meetingId, at(0, 10));

    expect((await call(s.fetch, s.alex, 'POST', `/v1/meetings/${meetingId}/end`)).status).toBe(200);
    expect(meeting.status).toBe('idle');
    s.setNow(at(1, 5));
    await expectJoin(s, s.jordan, meetingId, 200);
  });

  test('removing the conference of a live scheduled meeting ends it for good', async () => {
    const s = await setup();
    const { master, meetingId, meeting } = await dailySeries(s, 3);
    setLive(s, meetingId, at(0, 10));

    // The server conference cancel ends a scheduled meeting (`ended`), unlike a host end,
    // which returns it to idle for the next occurrence.
    expect((await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${master.id}/conference`)).status).toBe(204);
    expect(meeting.status).toBe('ended');
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');
  });

  test('an exception whose conference no longer names the meeting is skipped, and its slot is free', async () => {
    const s = await setup();
    const { master, meetingId } = await dailySeries(s, 5);
    await cancelThis(s, master.id, 1);

    s.setNow(at(1, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_occurrence_cancelled');

    const tombstone = [...s.store.calendar.events.values()].find(
      (e) => e.seriesId === master.id && e.cancelledAt !== null,
    )!;
    tombstone.conference = null;
    await expectJoin(s, s.jordan, meetingId, 200);
  });
});
