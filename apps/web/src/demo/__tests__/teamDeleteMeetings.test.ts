// Deleting a team on the demo transport deletes its calendar events and ends their meetings
// exactly as the server does: an idle meeting ends with `event_cancelled`, a family whose
// master belongs to the team goes whole, and a surviving series loses only its team rows.
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { fireDueReminders, reminderNowMs } from '../calendarReminders';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;
const MAYA = usersFixture.find((u) => u.email === 'maya@rantai.test')!;
const DAY_MS = 86_400_000;
/** 09:00 UTC on 2027-01-04: the first occurrence of every series below. */
const FIRST_MS = Date.parse('2027-01-04T09:00:00.000Z');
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
  return line!.split(';')[0];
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
}

async function setup(): Promise<Setup> {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { browserSession: false });
  return {
    store,
    fetch,
    alex: await login(fetch, ALEX.email),
    jordan: await login(fetch, JORDAN.email),
    maya: await login(fetch, MAYA.email),
  };
}

function keyAt(index: number): string {
  return new Date(FIRST_MS + index * DAY_MS).toISOString();
}

async function createTeam(s: Setup): Promise<string> {
  const res = await call(s.fetch, s.alex, 'POST', '/v1/teams', {
    handle: 'platform',
    name: 'Platform',
    leadId: ALEX.id,
    memberIds: [ALEX.id, JORDAN.id, MAYA.id],
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createSeries(
  s: Setup,
  body: Record<string, unknown>,
): Promise<{ id: string; startAt: string }> {
  const res = await call(s.fetch, s.alex, 'POST', '/v1/calendar/events', {
    title: 'Team delete series',
    isAllDay: false,
    startLocal: '2027-01-04T09:00:00',
    timeZone: 'UTC',
    durationMinutes: 60,
    rrule: 'FREQ=DAILY;COUNT=5',
    ...body,
  });
  expect(res.status).toBe(201);
  const created = (await res.json()) as { id: string; startAt: string };
  return { id: created.id, startAt: created.startAt };
}

async function addSeriesMeeting(s: Setup, masterId: string): Promise<string> {
  const res = await call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${masterId}/conference`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { conference: { meetingId: string } }).conference.meetingId;
}

async function addOccurrenceMeeting(s: Setup, masterId: string, key: string): Promise<string> {
  const res = await call(
    s.fetch,
    s.alex,
    'POST',
    `/v1/calendar/events/${masterId}/conference/occurrence?instanceStart=${encodeURIComponent(key)}`,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { conference: { meetingId: string } }).conference.meetingId;
}

async function patchThis(s: Setup, masterId: string, key: string, body: Record<string, unknown>): Promise<void> {
  const res = await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
    editScope: 'this',
    instanceStart: key,
    ...body,
  });
  expect(res.status).toBe(200);
}

async function deleteTeam(s: Setup, teamId: string): Promise<Response> {
  return call(s.fetch, s.alex, 'DELETE', `/v1/teams/${teamId}`);
}

function exceptionAt(s: Setup, masterId: string, key: string) {
  return [...s.store.calendar.events.values()].find(
    (e) => e.seriesId === masterId && e.recurrenceInstanceStart === key,
  );
}

interface MeetingView {
  status: string;
  endReason: string | null;
  participants: { userId: string }[];
}

async function readMeeting(s: Setup, meetingId: string, cookie?: string): Promise<MeetingView> {
  const res = await call(s.fetch, cookie ?? s.alex, 'GET', `/v1/meetings/${meetingId}`);
  expect(res.status).toBe(200);
  return (await res.json()) as MeetingView;
}

describe('deleting a team and its calendar meetings on the demo transport', () => {
  test('a series with an occurrence meeting goes whole with its team and both meetings end', async () => {
    const s = await setup();
    const teamId = await createTeam(s);
    const { id: masterId } = await createSeries(s, {
      layer: 'team',
      teamId,
      attendeeIds: [JORDAN.id],
    });
    const ownMeetingId = await addOccurrenceMeeting(s, masterId, keyAt(1));
    const seriesMeetingId = await addSeriesMeeting(s, masterId);
    expect(ownMeetingId).not.toBe(seriesMeetingId);
    // One exception belongs to the personal layer; it goes with its team master all the same.
    await patchThis(s, masterId, keyAt(2), { layer: 'personal', teamId: null });
    expect(exceptionAt(s, masterId, keyAt(2))?.layer).toBe('personal');

    expect((await deleteTeam(s, teamId)).status).toBe(204);

    expect(s.store.calendar.events.get(masterId)).toBeUndefined();
    expect(exceptionAt(s, masterId, keyAt(1))).toBeUndefined();
    expect(exceptionAt(s, masterId, keyAt(2))).toBeUndefined();
    expect((await call(s.fetch, s.alex, 'GET', `/v1/calendar/events/${masterId}`)).status).toBe(404);
    for (const meetingId of [seriesMeetingId, ownMeetingId]) {
      expect(await readMeeting(s, meetingId)).toMatchObject({ status: 'ended', endReason: 'event_cancelled' });
      expect(await readMeeting(s, meetingId, s.jordan)).toMatchObject({ status: 'ended', endReason: 'event_cancelled' });
    }
  });

  test('a personal series loses only its team occurrence; the series meeting stays open and the occurrence-only person loses access', async () => {
    const s = await setup();
    const teamId = await createTeam(s);
    const { id: masterId } = await createSeries(s, { attendeeIds: [JORDAN.id] });
    const seriesMeetingId = await addSeriesMeeting(s, masterId);
    await patchThis(s, masterId, keyAt(1), {
      layer: 'team',
      teamId,
      attendeeIds: [JORDAN.id, MAYA.id],
    });
    expect(exceptionAt(s, masterId, keyAt(1))?.teamId).toBe(teamId);
    // Maya reaches the series meeting only through the moved occurrence.
    expect((await readMeeting(s, seriesMeetingId)).participants.map((p) => p.userId)).toContain(MAYA.id);

    expect((await deleteTeam(s, teamId)).status).toBe(204);

    expect(s.store.calendar.events.get(masterId)).toBeDefined();
    expect(exceptionAt(s, masterId, keyAt(1))).toBeUndefined();
    const view = await readMeeting(s, seriesMeetingId);
    expect(view).toMatchObject({ status: 'idle', endReason: null });
    expect(view.participants.map((p) => p.userId)).toContain(JORDAN.id);
    expect(view.participants.map((p) => p.userId)).not.toContain(MAYA.id);

    const join = await call(s.fetch, s.maya, 'POST', `/v1/meetings/${seriesMeetingId}/join`, {});
    expect(join.status).toBe(404);
    expect(((await join.json()) as { error: { code: string } }).error.code).toBe('not_found');
  });

  test('a personal series occurrence in the team ends its own meeting while the series meeting goes on', async () => {
    const s = await setup();
    const teamId = await createTeam(s);
    const { id: masterId } = await createSeries(s, { attendeeIds: [JORDAN.id] });
    const ownMeetingId = await addOccurrenceMeeting(s, masterId, keyAt(1));
    const seriesMeetingId = await addSeriesMeeting(s, masterId);
    await patchThis(s, masterId, keyAt(1), { layer: 'team', teamId });
    const moved = exceptionAt(s, masterId, keyAt(1))!;
    expect(moved.teamId).toBe(teamId);
    expect((moved.conference as { meetingId: string }).meetingId).toBe(ownMeetingId);

    expect((await deleteTeam(s, teamId)).status).toBe(204);

    expect(s.store.calendar.events.get(masterId)).toBeDefined();
    expect(exceptionAt(s, masterId, keyAt(1))).toBeUndefined();
    expect(await readMeeting(s, ownMeetingId)).toMatchObject({ status: 'ended', endReason: 'event_cancelled' });
    expect(await readMeeting(s, seriesMeetingId)).toMatchObject({ status: 'idle', endReason: null });
  });

  test('a team occurrence that already started by the reminder clock leaves no stale reminder behind', async () => {
    const s = await setup();
    const teamId = await createTeam(s);
    const startMs = Date.now() + 30 * 60_000;
    const { id: masterId, startAt } = await createSeries(s, {
      startLocal: new Date(startMs).toISOString().slice(0, 19),
      attendeeIds: [JORDAN.id],
      reminderMinutes: 10,
    });
    const firstKey = startAt;
    await patchThis(s, masterId, firstKey, { layer: 'team', teamId });
    expect(exceptionAt(s, masterId, firstKey)?.teamId).toBe(teamId);

    // The reminder clock stands five minutes past the first occurrence's start.
    s.store.calendar.reminderOffsetMs.set(ORG_ID, Date.parse(firstKey) + 5 * 60_000 - Date.now());

    expect((await deleteTeam(s, teamId)).status).toBe(204);

    expect(s.store.calendar.events.get(masterId)).toBeDefined();
    expect(exceptionAt(s, masterId, firstKey)).toBeUndefined();
    expect(s.store.calendar.deliveredReminders.has(`${masterId}|${firstKey}`)).toBe(true);
    // The occurrence shows again from the series rule, but no reminder fires for it.
    expect(fireDueReminders(s.store, ORG_ID, reminderNowMs(s.store, ORG_ID))).toBe(0);
  });

  test('an all-day team occurrence counts as started from midnight in the org zone', async () => {
    const s = await setup();
    const teamId = await createTeam(s);
    const { id: masterId } = await createSeries(s, {
      isAllDay: true,
      startOn: '2027-01-04',
      endOn: '2027-01-04',
      startLocal: undefined,
      timeZone: undefined,
      durationMinutes: undefined,
      reminderMinutes: 15,
    });
    const key = '2027-01-04T00:00:00.000Z';
    await patchThis(s, masterId, key, { layer: 'team', teamId });
    // 01:00 on that day in Jakarta, the org zone: six hours before the key's own instant.
    s.store.calendar.reminderOffsetMs.set(ORG_ID, Date.parse('2027-01-03T18:00:00.000Z') - Date.now());

    expect((await deleteTeam(s, teamId)).status).toBe(204);

    expect(exceptionAt(s, masterId, key)).toBeUndefined();
    expect(fireDueReminders(s.store, ORG_ID, reminderNowMs(s.store, ORG_ID))).toBe(0);
  });

  test('a cancelled team occurrence stays cancelled as a personal row when its team is deleted', async () => {
    const s = await setup();
    const teamId = await createTeam(s);
    const { id: masterId } = await createSeries(s, { attendeeIds: [JORDAN.id], reminderMinutes: 10 });
    const seriesMeetingId = await addSeriesMeeting(s, masterId);
    await patchThis(s, masterId, keyAt(1), { layer: 'team', teamId });
    const cancelUrl = `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(keyAt(1))}`;
    expect((await call(s.fetch, s.alex, 'DELETE', cancelUrl)).status).toBe(204);
    const before = exceptionAt(s, masterId, keyAt(1))!;
    expect(before.teamId).toBe(teamId);
    expect(before.cancelledAt).not.toBeNull();
    const participantsBefore = (await readMeeting(s, seriesMeetingId)).participants.map((p) => p.userId);

    expect((await deleteTeam(s, teamId)).status).toBe(204);

    const kept = exceptionAt(s, masterId, keyAt(1))!;
    expect(kept.layer).toBe('personal');
    expect(kept.teamId).toBeNull();
    expect(kept.cancelledAt).toBe(before.cancelledAt);
    expect(kept.updatedAt).toBe(before.updatedAt);
    expect(s.store.calendar.events.get(masterId)).toBeDefined();
    const view = await readMeeting(s, seriesMeetingId);
    expect(view).toMatchObject({ status: 'idle', endReason: null });
    expect(view.participants.map((p) => p.userId)).toEqual(participantsBefore);
    // No live occurrence on the cancelled day; the other days list as before.
    const res = await call(s.fetch, s.jordan, 'GET', '/v1/calendar/events?fromAt=2027-01-04T00:00:00.000Z&toAt=2027-01-09T00:00:00.000Z');
    expect(res.status).toBe(200);
    const starts = ((await res.json()) as { data: { startAt: string; cancelledAt: string | null }[] }).data
      .filter((e) => e.cancelledAt === null)
      .map((e) => e.startAt);
    expect(starts).not.toContain(keyAt(1));
    expect(starts).toContain(keyAt(0));
    expect(starts).toContain(keyAt(2));
  });

  test('a caller who is not an admin changes nothing', async () => {
    const s = await setup();
    const teamId = await createTeam(s);
    const { id: masterId } = await createSeries(s, {
      layer: 'team',
      teamId,
      attendeeIds: [JORDAN.id],
    });
    const meetingId = await addSeriesMeeting(s, masterId);

    const res = await call(s.fetch, s.jordan, 'DELETE', `/v1/teams/${teamId}`);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('permission_denied');

    expect(s.store.teams.has(teamId)).toBe(true);
    expect(s.store.calendar.events.get(masterId)).toBeDefined();
    expect(await readMeeting(s, meetingId)).toMatchObject({ status: 'idle', endReason: null });
    expect(s.store.meetings.meetings.get(meetingId)?.cancelledAtMs).toBeNull();
  });
});
