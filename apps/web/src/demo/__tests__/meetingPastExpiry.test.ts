// Past-meeting 30-day (720h) expiry, scheduleState/expiresAt labels, live-call continuity,
// reopening, and strict join-check order on the demo transport (door 1).
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { conferenceSchedule, MEETING_GRACE_MS, seriesEnded } from '../seriesEnded';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;
const MAYA = usersFixture.find((u) => u.email === 'maya@rantai.test')!;
const ORG_ID = orgFixture.id;
const DAY_MS = 86_400_000;
const BASE_MS = Date.parse('2027-02-01T09:00:00.000Z');

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

interface MeetingView {
  id: string;
  kind: string;
  status: string;
  endedAt: string | null;
  endReason: string | null;
  scheduleState: 'upcoming' | 'grace' | 'expired' | null;
  expiresAt: string | null;
}

async function login(fetch: Fetch, email: string): Promise<string> {
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'anything' }),
  });
  expect(res.status).toBe(200);
  return res.headers.getSetCookie().find((l) => l.startsWith('achilles_session='))!.split(';')[0];
}

async function call(fetch: Fetch, cookie: string, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

interface Setup {
  store: DemoStore;
  fetch: Fetch;
  alex: string;
  jordan: string;
  maya: string;
  setNow(ms: number): void;
}

async function setup(initialNowMs = BASE_MS): Promise<Setup> {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { browserSession: false });
  let nowMs = initialNowMs;
  store.meetings.nowMs = () => nowMs;
  return {
    store,
    fetch,
    alex: await login(fetch, ALEX.email),
    jordan: await login(fetch, JORDAN.email),
    maya: await login(fetch, MAYA.email),
    setNow(ms: number) {
      nowMs = ms;
    },
  };
}

async function createEvent(s: Setup, body: Record<string, unknown>): Promise<{ id: string }> {
  const res = await call(s.fetch, s.alex, 'POST', '/v1/calendar/events', body);
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

async function attachConf(s: Setup, eventId: string): Promise<string> {
  const res = await call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${eventId}/conference`);
  expect(res.status).toBe(200);
  const { conference } = (await res.json()) as { conference: { meetingId: string } };
  return conference.meetingId;
}

async function attachOccConf(s: Setup, masterId: string, instanceStart: string): Promise<{ eventId: string; meetingId: string }> {
  const res = await call(
    s.fetch,
    s.alex,
    'POST',
    `/v1/calendar/events/${masterId}/conference/occurrence?instanceStart=${encodeURIComponent(instanceStart)}`,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { id: string; conference: { meetingId: string } };
  return { eventId: body.id, meetingId: body.conference.meetingId };
}

async function readDetail(s: Setup, cookie: string, meetingId: string): Promise<MeetingView> {
  const res = await call(s.fetch, cookie, 'GET', `/v1/meetings/${meetingId}`);
  expect(res.status).toBe(200);
  return (await res.json()) as MeetingView;
}

async function readListed(s: Setup, cookie: string, meetingId: string): Promise<MeetingView> {
  const res = await call(s.fetch, cookie, 'GET', '/v1/meetings?limit=100');
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: MeetingView[] };
  return body.data.find((m) => m.id === meetingId)!;
}

async function expectLabels(
  s: Setup,
  meetingId: string,
  scheduleState: MeetingView['scheduleState'],
  expiresAt: string | null,
): Promise<void> {
  const detail = await readDetail(s, s.alex, meetingId);
  const listed = await readListed(s, s.alex, meetingId);
  expect([detail.scheduleState, detail.expiresAt]).toEqual([scheduleState, expiresAt]);
  expect([listed.scheduleState, listed.expiresAt]).toEqual([scheduleState, expiresAt]);
}

async function expectJoin(s: Setup, cookie: string, meetingId: string, status: number, code?: string): Promise<void> {
  const res = await call(s.fetch, cookie, 'POST', `/v1/meetings/${meetingId}/join`, {});
  expect(res.status).toBe(status);
  if (code !== undefined) {
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(code);
  }
}

function resetIdle(s: Setup, meetingId: string): void {
  const m = s.store.meetings.meetings.get(meetingId)!;
  m.status = 'idle';
  m.startedAtMs = null;
  m.emptySinceMs = null;
}

function assertExactBoundaries(s: Setup, eventId: string, meetingId: string, endMs: number): Promise<void> {
  const expiresMs = endMs + MEETING_GRACE_MS;
  const expiresIso = new Date(expiresMs).toISOString();
  expect(conferenceSchedule(s.store.calendar.events, ORG_ID, eventId)).toEqual({ kind: 'ends_at', endMs });
  expect(seriesEnded(s.store.calendar.events, ORG_ID, eventId, expiresMs - 1)).toBe(false);
  expect(seriesEnded(s.store.calendar.events, ORG_ID, eventId, expiresMs)).toBe(true);

  return (async () => {
    s.setNow(endMs - 1);
    await expectLabels(s, meetingId, 'upcoming', expiresIso);
    await expectJoin(s, s.jordan, meetingId, 200);
    resetIdle(s, meetingId);

    s.setNow(endMs);
    await expectLabels(s, meetingId, 'grace', expiresIso);
    await expectJoin(s, s.jordan, meetingId, 200);
    resetIdle(s, meetingId);

    s.setNow(expiresMs - 1);
    await expectLabels(s, meetingId, 'grace', expiresIso);
    await expectJoin(s, s.jordan, meetingId, 200);
    resetIdle(s, meetingId);

    s.setNow(expiresMs);
    await expectLabels(s, meetingId, 'expired', expiresIso);
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');
  })();
}

describe('past-meeting 30-day expiry on the demo transport', () => {
  test('1a. single timed and single all-day events follow exact millisecond edges and labels', async () => {
    const s = await setup();
    const timedEv = await createEvent(s, {
      title: 'Budget review',
      attendeeIds: [JORDAN.id],
      isAllDay: false,
      startLocal: '2027-02-01T09:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
    });
    const timedMtg = await attachConf(s, timedEv.id);
    await assertExactBoundaries(s, timedEv.id, timedMtg, Date.parse('2027-02-01T10:00:00.000Z'));

    const allDayEv = await createEvent(s, {
      title: 'Planning offsite',
      attendeeIds: [JORDAN.id],
      isAllDay: true,
      startOn: '2027-02-10',
      endOn: '2027-02-11',
    });
    const allDayMtg = await attachConf(s, allDayEv.id);
    // All-day ends at (endOn + 2 days) 00:00:00.000Z = 2027-02-13T00:00:00.000Z.
    await assertExactBoundaries(s, allDayEv.id, allDayMtg, Date.parse('2027-02-13T00:00:00.000Z'));
  });

  test('1b. bounded all-day series and moved all-day occurrence use +2d UTC midnight', async () => {
    const s = await setup();
    const master = await createEvent(s, {
      title: 'Sprint days',
      attendeeIds: [JORDAN.id],
      isAllDay: true,
      startOn: '2027-02-01',
      endOn: '2027-02-01',
      rrule: 'FREQ=DAILY;COUNT=3',
    });
    const meetingId = await attachConf(s, master.id);
    const ruleEnd = Date.parse('2027-02-05T00:00:00.000Z');
    await expectLabels(s, meetingId, 'upcoming', new Date(ruleEnd + MEETING_GRACE_MS).toISOString());
    await assertExactBoundaries(s, master.id, meetingId, ruleEnd);

    const patch = await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: '2027-02-03T00:00:00.000Z',
      startOn: '2027-02-10',
      endOn: '2027-02-10',
    });
    expect(patch.status).toBe(200);
    await assertExactBoundaries(s, master.id, meetingId, Date.parse('2027-02-12T00:00:00.000Z'));
  });

  test('1c. bounded timed series extends immediately on move and drops back when link changes or clears', async () => {
    const s = await setup(Date.parse('2027-02-01T08:00:00.000Z'));
    const master = await createEvent(s, {
      title: 'Daily standup',
      attendeeIds: [JORDAN.id],
      isAllDay: false,
      startLocal: '2027-02-01T09:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
      rrule: 'FREQ=DAILY;COUNT=2',
    });
    const meetingId = await attachConf(s, master.id);
    const ruleEnd = Date.parse('2027-02-02T10:00:00.000Z');
    const ruleExpIso = new Date(ruleEnd + MEETING_GRACE_MS).toISOString();
    // Before recurrence_end_at: expiresAt matches ruleEnd + 720h.
    await expectLabels(s, meetingId, 'upcoming', ruleExpIso);

    // Move occurrence 1 into the future: expiresAt extends immediately before recurrence_end_at.
    const moveRes = await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: '2027-02-02T09:00:00.000Z',
      startLocal: '2027-02-10T14:00:00',
    });
    expect(moveRes.status).toBe(200);
    const movedEnd = Date.parse('2027-02-10T15:00:00.000Z');
    const movedExpIso = new Date(movedEnd + MEETING_GRACE_MS).toISOString();
    await expectLabels(s, meetingId, 'upcoming', movedExpIso);
    await assertExactBoundaries(s, master.id, meetingId, movedEnd);

    // Replacing the moved occurrence's link with Zoom drops expiresAt back to ruleEnd + 720h.
    s.setNow(Date.parse('2027-02-01T08:00:00.000Z'));
    const zoomRes = await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: '2027-02-02T09:00:00.000Z',
      conference: { provider: 'zoom', joinUrl: 'https://zoom.example.test/j/9' },
    });
    expect(zoomRes.status).toBe(200);
    await expectLabels(s, meetingId, 'upcoming', ruleExpIso);

    // Clearing the link keeps it at ruleEnd + 720h.
    const clearRes = await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: '2027-02-02T09:00:00.000Z',
      conference: null,
    });
    expect(clearRes.status).toBe(200);
    await expectLabels(s, meetingId, 'upcoming', ruleExpIso);
  });

  test('1d. own meeting of one occurrence in an unbounded series (timed & all-day)', async () => {
    const s = await setup();
    const timedMaster = await createEvent(s, {
      title: 'Unbounded timed',
      attendeeIds: [JORDAN.id],
      isAllDay: false,
      startLocal: '2027-02-01T09:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
      rrule: 'FREQ=DAILY',
    });
    const ownTimed = await attachOccConf(s, timedMaster.id, '2027-02-02T09:00:00.000Z');
    await assertExactBoundaries(s, ownTimed.eventId, ownTimed.meetingId, Date.parse('2027-02-02T10:00:00.000Z'));

    // Unbounded series master itself has null scheduleState and null expiresAt.
    const seriesMtg = await attachConf(s, timedMaster.id);
    s.setNow(BASE_MS + 365 * DAY_MS);
    await expectLabels(s, seriesMtg, null, null);
    await expectJoin(s, s.jordan, seriesMtg, 200);

    const allDayMaster = await createEvent(s, {
      title: 'Unbounded all-day',
      attendeeIds: [JORDAN.id],
      isAllDay: true,
      startOn: '2027-03-01',
      endOn: '2027-03-01',
      rrule: 'FREQ=DAILY',
    });
    const ownAllDay = await attachOccConf(s, allDayMaster.id, '2027-03-02T00:00:00.000Z');
    await assertExactBoundaries(s, ownAllDay.eventId, ownAllDay.meetingId, Date.parse('2027-03-04T00:00:00.000Z'));
  });

  test('2. live call runs across the 30-day limit, returns to idle on end, then refuses join and chat send', async () => {
    const s = await setup(Date.parse('2027-02-01T12:00:00.000Z'));
    const ev = await createEvent(s, {
      title: 'Incident bridge',
      attendeeIds: [JORDAN.id, MAYA.id],
      isAllDay: false,
      startLocal: '2027-02-01T09:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
    });
    const meetingId = await attachConf(s, ev.id);
    const meeting = s.store.meetings.meetings.get(meetingId)!;
    meeting.isLobbyEnabled = true;
    meeting.participants.find((p) => p.userId === MAYA.id)!.admissionState = 'pending';

    await expectJoin(s, s.alex, meetingId, 200);
    expect(meeting.status).toBe('live');

    // Cross the 30-day limit while the call is live.
    const pastLimit = Date.parse('2027-02-01T10:00:00.000Z') + MEETING_GRACE_MS + 60_000;
    s.setNow(pastLimit);
    const liveDetail = await readDetail(s, s.alex, meetingId);
    expect(liveDetail.status).toBe('live');
    expect(liveDetail.scheduleState).toBe('expired');
    expect(liveDetail.expiresAt).toBe(new Date(Date.parse('2027-02-01T10:00:00.000Z') + MEETING_GRACE_MS).toISOString());

    // Host reconnect and attendee late join succeed.
    await expectJoin(s, s.alex, meetingId, 200);
    await expectJoin(s, s.jordan, meetingId, 200);

    // Lobby pending -> waiting -> admit -> join succeeds.
    await expectJoin(s, s.maya, meetingId, 409, 'meeting_not_admitted');
    expect(meeting.participants.find((p) => p.userId === MAYA.id)!.admissionState).toBe('waiting');
    expect((await call(s.fetch, s.alex, 'POST', `/v1/meetings/${meetingId}/participants/${MAYA.id}/admit`, {})).status).toBe(200);
    await expectJoin(s, s.maya, meetingId, 200);

    // Chat message sent while live is readable after returning to idle.
    const msgRes = await s.fetch(`/v1/meetings/${meetingId}/messages`, {
      method: 'POST',
      headers: { cookie: s.alex, 'Content-Type': 'application/json', 'Idempotency-Key': 'k-live-1' },
      body: JSON.stringify({ body: 'wrapping up' }),
    });
    expect(msgRes.status).toBe(201);

    const endedRes = await call(s.fetch, s.alex, 'POST', `/v1/meetings/${meetingId}/end`, {});
    expect(endedRes.status).toBe(200);
    const endedBody = (await endedRes.json()) as MeetingView;
    expect(endedBody).toMatchObject({ status: 'idle', endedAt: null, endReason: null, scheduleState: 'expired' });

    await expectJoin(s, s.alex, meetingId, 409, 'meeting_ended');
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');

    const msgsRes = await call(s.fetch, s.alex, 'GET', `/v1/meetings/${meetingId}/messages`);
    expect(msgsRes.status).toBe(200);
    expect(((await msgsRes.json()) as { data: { body: string }[] }).data.map((m) => m.body)).toEqual(['wrapping up']);

    const postAfterEnd = await s.fetch(`/v1/meetings/${meetingId}/messages`, {
      method: 'POST',
      headers: { cookie: s.alex, 'Content-Type': 'application/json', 'Idempotency-Key': 'k-idle-2' },
      body: JSON.stringify({ body: 'after' }),
    });
    expect(postAfterEnd.status).toBe(409);
    expect(((await postAfterEnd.json()) as { error: { code: string } }).error.code).toBe('meeting_not_live');
  });

  test('3. moving an expired event or extending an expired series reopens the same meeting; metadata edits do not', async () => {
    const s = await setup(Date.parse('2027-02-01T10:00:00.000Z') + MEETING_GRACE_MS + 1_000);
    const single = await createEvent(s, {
      title: 'Past workshop',
      attendeeIds: [JORDAN.id],
      isAllDay: false,
      startLocal: '2027-02-01T09:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
    });
    const singleMtg = await attachConf(s, single.id);
    await expectLabels(s, singleMtg, 'expired', new Date(Date.parse('2027-02-01T10:00:00.000Z') + MEETING_GRACE_MS).toISOString());
    await expectJoin(s, s.jordan, singleMtg, 409, 'meeting_ended');

    // Title/description/location/attendees only -> still expired.
    const metaPatch = await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${single.id}`, {
      title: 'Renamed workshop',
      description: 'Notes',
      location: 'Room B',
      attendeeIds: [JORDAN.id, MAYA.id],
    });
    expect(metaPatch.status).toBe(200);
    expect((await readDetail(s, s.alex, singleMtg)).scheduleState).toBe('expired');
    await expectJoin(s, s.jordan, singleMtg, 409, 'meeting_ended');

    // Moving forward reopens the same meeting id.
    const moveFwd = await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${single.id}`, {
      startLocal: '2027-03-15T09:00:00',
    });
    expect(moveFwd.status).toBe(200);
    expect((await readDetail(s, s.alex, singleMtg)).scheduleState).toBe('upcoming');
    await expectJoin(s, s.jordan, singleMtg, 200);

    // Extending an expired series reopens the same series meeting id.
    s.setNow(Date.parse('2027-02-02T10:00:00.000Z') + MEETING_GRACE_MS + 1_000);
    const series = await createEvent(s, {
      title: 'Past series',
      attendeeIds: [JORDAN.id],
      isAllDay: false,
      startLocal: '2027-02-01T09:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
      rrule: 'FREQ=DAILY;COUNT=2',
    });
    const seriesMtg = await attachConf(s, series.id);
    expect((await readDetail(s, s.alex, seriesMtg)).scheduleState).toBe('expired');
    await expectJoin(s, s.jordan, seriesMtg, 409, 'meeting_ended');

    const extend = await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${series.id}`, {
      editScope: 'all',
      rrule: 'FREQ=DAILY;COUNT=45',
    });
    expect(extend.status).toBe(200);
    expect((await readDetail(s, s.alex, seriesMtg)).scheduleState).toBe('upcoming');
    await expectJoin(s, s.jordan, seriesMtg, 200);
  });

  test('4. cancelled and deleted events refuse at once and read null schedule fields', async () => {
    const s = await setup(Date.parse('2027-02-01T12:00:00.000Z'));
    const cancelled = await createEvent(s, {
      title: 'Cancelled inside grace',
      attendeeIds: [JORDAN.id],
      isAllDay: false,
      startLocal: '2027-02-01T09:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
    });
    const cancelledMtg = await attachConf(s, cancelled.id);
    expect((await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${cancelled.id}`)).status).toBe(204);
    await expectJoin(s, s.jordan, cancelledMtg, 409, 'meeting_ended');
    await expectLabels(s, cancelledMtg, null, null);

    const deleted = await createEvent(s, {
      title: 'Deleted inside grace',
      attendeeIds: [JORDAN.id],
      isAllDay: false,
      startLocal: '2027-02-01T09:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
    });
    const deletedMtg = await attachConf(s, deleted.id);
    s.store.calendar.events.delete(deleted.id);
    await expectJoin(s, s.jordan, deletedMtg, 409, 'meeting_ended');
    await expectLabels(s, deletedMtg, null, null);

    // Instant and standalone scheduled meetings (no calendarEventId) emit null schedule fields.
    for (const kind of ['instant', 'scheduled'] as const) {
      const created = await call(s.fetch, s.alex, 'POST', '/v1/meetings', {
        kind,
        title: `Standalone ${kind}`,
        participantIds: [JORDAN.id],
      });
      expect(created.status).toBe(201);
      const body = (await created.json()) as MeetingView;
      expect([body.scheduleState, body.expiresAt]).toEqual([null, null]);
      await expectLabels(s, body.id, null, null);
    }
  });

  test('5. strict join order: ended, expired, locked, lobby (pending stays pending)', async () => {
    const s = await setup(Date.parse('2027-02-01T10:00:00.000Z') + MEETING_GRACE_MS);
    const ev = await createEvent(s, {
      title: 'Order check',
      attendeeIds: [JORDAN.id],
      isAllDay: false,
      startLocal: '2027-02-01T09:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
    });
    const meetingId = await attachConf(s, ev.id);
    const meeting = s.store.meetings.meetings.get(meetingId)!;
    meeting.isLocked = true;
    meeting.isLobbyEnabled = true;
    const jordanRow = meeting.participants.find((p) => p.userId === JORDAN.id)!;
    jordanRow.admissionState = 'pending';

    // Expired outranks locked & lobby; pending stays pending.
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');
    expect(jordanRow.admissionState).toBe('pending');

    // Inside grace: locked outranks lobby; pending stays pending.
    s.setNow(Date.parse('2027-02-01T11:00:00.000Z'));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_locked');
    expect(jordanRow.admissionState).toBe('pending');

    // Unlocked inside grace: lobby moves pending -> waiting.
    meeting.isLocked = false;
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_not_admitted');
    expect(jordanRow.admissionState).toBe('waiting');

    // Ended status always returns meeting_ended even if moved forward.
    meeting.status = 'ended';
    meeting.endedAt = new Date(s.store.meetings.nowMs()).toISOString();
    meeting.endReason = 'host_ended';
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');
    await expectLabels(s, meetingId, null, null);
  });

  test('6. turning meeting on for an event >30 days past succeeds as expired until moved forward', async () => {
    const s = await setup(Date.parse('2027-02-01T10:00:00.000Z') + MEETING_GRACE_MS + 60_000);
    const single = await createEvent(s, {
      title: 'Old unlinked single',
      attendeeIds: [JORDAN.id],
      isAllDay: false,
      startLocal: '2027-02-01T09:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
    });
    const singleMtg = await attachConf(s, single.id);
    expect((await readDetail(s, s.alex, singleMtg)).scheduleState).toBe('expired');
    await expectJoin(s, s.alex, singleMtg, 409, 'meeting_ended');

    expect((await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${single.id}`, { startLocal: '2027-04-01T09:00:00' })).status).toBe(200);
    expect((await readDetail(s, s.alex, singleMtg)).scheduleState).toBe('upcoming');
    await expectJoin(s, s.alex, singleMtg, 200);

    const master = await createEvent(s, {
      title: 'Old unbounded series',
      attendeeIds: [JORDAN.id],
      isAllDay: false,
      startLocal: '2027-02-01T09:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
      rrule: 'FREQ=DAILY',
    });
    const occ = await attachOccConf(s, master.id, '2027-02-01T09:00:00.000Z');
    expect((await readDetail(s, s.alex, occ.meetingId)).scheduleState).toBe('expired');
    await expectJoin(s, s.alex, occ.meetingId, 409, 'meeting_ended');

    const movedOcc = await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: '2027-02-01T09:00:00.000Z',
      startLocal: '2027-04-01T09:00:00',
    });
    expect(movedOcc.status).toBe(200);
    expect((await readDetail(s, s.alex, occ.meetingId)).scheduleState).toBe('upcoming');
    await expectJoin(s, s.alex, occ.meetingId, 200);
  });
});
