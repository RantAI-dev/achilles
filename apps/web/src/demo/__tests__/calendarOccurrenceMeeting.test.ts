// One occurrence gaining, losing or replacing its meeting on the demo transport: the demo answers
// behaviours 7 to 14 of the occurrence-meeting plan as the server does, including the join gate
// on a cancelled tail occurrence moved by a split. Stored rows are read from the demo store.
import { describe, expect, test } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;
const DAY_MS = 86_400_000;
/** 09:00 UTC on 2027-01-04: the first occurrence of every series below. */
const FIRST_MS = Date.parse('2027-01-04T09:00:00.000Z');
const ZOOM = { provider: 'zoom', joinUrl: 'https://zoom.test/weekly' };
const OLD_LINK = { provider: 'achilles', meetingId: '0193b2c4-0000-7000-8000-0000000000f9', joinUrl: 'https://meet.test/old' };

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

function at(index: number, minutes: number): number {
  return FIRST_MS + index * DAY_MS + minutes * 60_000;
}

function keyAt(index: number): string {
  return new Date(at(index, 0)).toISOString();
}

interface Setup {
  store: DemoStore;
  fetch: Fetch;
  alex: string;
  jordan: string;
  setNow(ms: number): void;
}

async function setup(): Promise<Setup> {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { browserSession: false });
  let nowMs = at(0, 30);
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

async function createSeries(s: Setup, count = 5): Promise<string> {
  const res = await call(s.fetch, s.alex, 'POST', '/v1/calendar/events', {
    title: 'Occurrence meeting series',
    attendeeIds: [JORDAN.id],
    isAllDay: false,
    startLocal: '2027-01-04T09:00:00',
    timeZone: 'UTC',
    durationMinutes: 60,
    rrule: `FREQ=DAILY;COUNT=${count}`,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

function masterOf(s: Setup, id: string) {
  const rec = s.store.calendar.events.get(id)!;
  expect(rec).toBeDefined();
  return rec;
}

function exceptionAt(s: Setup, masterId: string, index: number) {
  return [...s.store.calendar.events.values()].find(
    (e) => e.seriesId === masterId && e.recurrenceInstanceStart === keyAt(index),
  );
}

function meetingIdOf(conf: Record<string, unknown> | null): string | null {
  return conf && typeof conf.meetingId === 'string' ? conf.meetingId : null;
}

/** A daily series with its Achilles meeting added; returns the master id and the meeting id. */
async function seriesWithMeeting(s: Setup): Promise<{ masterId: string; meetingId: string }> {
  const masterId = await createSeries(s);
  const res = await call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${masterId}/conference`);
  expect(res.status).toBe(200);
  const { conference } = (await res.json()) as { conference: { meetingId: string } };
  return { masterId, meetingId: conference.meetingId };
}

async function patchThis(s: Setup, masterId: string, index: number, body: Record<string, unknown>): Promise<Response> {
  return call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
    editScope: 'this',
    instanceStart: keyAt(index),
    ...body,
  });
}

async function expectPatch200(res: Promise<Response>): Promise<Record<string, unknown>> {
  const response = await res;
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

async function expectJoin(s: Setup, cookie: string, meetingId: string, status: number, code?: string): Promise<void> {
  const res = await call(s.fetch, cookie, 'POST', `/v1/meetings/${meetingId}/join`);
  expect(res.status).toBe(status);
  if (code !== undefined) {
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(code);
  }
}

describe('one occurrence and its meeting on the demo transport', () => {
  test('7 and 8: clearing a virtual occurrence leaves the series meeting working, and later edits keep it dropped', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    const meetingsBefore = s.store.meetings.meetings.size;

    await expectPatch200(patchThis(s, masterId, 1, { conference: null }));
    expect(meetingIdOf(masterOf(s, masterId).conference)).toBe(meetingId);
    expect(exceptionAt(s, masterId, 1)?.conference).toBeNull();
    expect(s.store.meetings.meetings.size).toBe(meetingsBefore);
    expect(s.store.meetings.meetings.get(meetingId)?.status).toBe('idle');

    const rosterBefore = s.store.meetings.meetings.get(meetingId)!.participants.map((p) => p.userId);
    await expectPatch200(patchThis(s, masterId, 1, { title: 'Moved title' }));
    expect(exceptionAt(s, masterId, 1)?.conference).toBeNull();
    expect(exceptionAt(s, masterId, 1)?.title).toBe('Moved title');
    expect(s.store.meetings.meetings.get(meetingId)?.participants.map((p) => p.userId)).toEqual(rosterBefore);
    expect(s.store.meetings.meetings.size).toBe(meetingsBefore);
  });

  test('7: clearing by the exception row own id clears only that row', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    await expectPatch200(patchThis(s, masterId, 2, { title: 'Moved' }));
    const exception = exceptionAt(s, masterId, 2)!;
    expect(meetingIdOf(exception.conference)).toBe(meetingId);

    await expectPatch200(call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${exception.id}`, { conference: null }));
    expect(exceptionAt(s, masterId, 2)?.conference).toBeNull();
    expect(meetingIdOf(masterOf(s, masterId).conference)).toBe(meetingId);
    expect(s.store.meetings.meetings.get(meetingId)?.status).toBe('idle');
  });

  test('9: "this" accepts the stored row value and the master link as whole objects, and no other meetingId', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    await expectPatch200(patchThis(s, masterId, 1, { conference: null }));
    const masterLink = { ...masterOf(s, masterId).conference! };

    // The master's link with its keys in another order relinks the dropped occurrence.
    const reshaped: Record<string, unknown> = {};
    for (const key of Object.keys(masterLink).reverse()) reshaped[key] = masterLink[key];
    await expectPatch200(patchThis(s, masterId, 1, { conference: reshaped }));
    expect(exceptionAt(s, masterId, 1)?.conference).toEqual(masterLink);

    // The same meetingId under a different join URL is a different object: refused.
    const forged = await patchThis(s, masterId, 1, { conference: { ...masterLink, joinUrl: 'https://meet.test/other' } });
    expect(forged.status).toBe(400);
    const body = (await forged.json()) as { error: { code: string; errors: { field: string }[] } };
    expect(body.error.code).toBe('invalid_request');
    expect(body.error.errors[0].field).toBe('/conference');
    expect(meetingIdOf(exceptionAt(s, masterId, 1)?.conference)).toBe(meetingId);

    // A stored row naming another meeting may send its own object back, whole.
    const exception = exceptionAt(s, masterId, 1)!;
    exception.conference = { ...OLD_LINK };
    await expectPatch200(call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${exception.id}`, {
      title: 'Kept',
      conference: { joinUrl: OLD_LINK.joinUrl, provider: 'achilles', meetingId: OLD_LINK.meetingId },
    }));
    expect(exceptionAt(s, masterId, 1)?.conference).toEqual(OLD_LINK);
  });

  test('10: another provider link on one occurrence changes only its row', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    const meetingsBefore = s.store.meetings.meetings.size;
    await expectPatch200(patchThis(s, masterId, 1, { conference: ZOOM }));
    expect(exceptionAt(s, masterId, 1)?.conference).toEqual(ZOOM);
    expect(meetingIdOf(masterOf(s, masterId).conference)).toBe(meetingId);
    expect(s.store.meetings.meetings.size).toBe(meetingsBefore);
    expect(s.store.meetings.meetings.get(meetingId)?.status).toBe('idle');
  });

  test('11: an out-of-office occurrence loses its Achilles link, another provider stays, and an echo is a no-op', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);

    // Virtual occurrence turned out-of-office.
    await expectPatch200(patchThis(s, masterId, 1, { kind: 'ooo' }));
    const ooo = exceptionAt(s, masterId, 1)!;
    expect(ooo.kind).toBe('ooo');
    expect(ooo.conference).toBeNull();
    expect(ooo.cancelledAt).toBeNull();
    expect(meetingIdOf(masterOf(s, masterId).conference)).toBe(meetingId);
    expect(s.store.meetings.meetings.get(meetingId)?.status).toBe('idle');

    // Sending the link again to that out-of-office row is a no-op: no audit row.
    const auditsBefore = s.store.auditLogs.filter((r) => r.objectId === ooo.id).length;
    await expectPatch200(call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${ooo.id}`, {
      kind: 'ooo',
      conference: masterOf(s, masterId).conference,
    }));
    expect(exceptionAt(s, masterId, 1)?.conference).toBeNull();
    expect(s.store.auditLogs.filter((r) => r.objectId === ooo.id).length).toBe(auditsBefore);

    // An existing exception edited to out-of-office loses its link even when the patch echoes it.
    await expectPatch200(patchThis(s, masterId, 2, { title: 'Moved' }));
    const moved = exceptionAt(s, masterId, 2)!;
    await expectPatch200(call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${moved.id}`, {
      kind: 'ooo',
      conference: moved.conference,
    }));
    expect(exceptionAt(s, masterId, 2)?.kind).toBe('ooo');
    expect(exceptionAt(s, masterId, 2)?.conference).toBeNull();

    // Another provider's link survives the out-of-office change.
    await expectPatch200(patchThis(s, masterId, 3, { conference: ZOOM }));
    const zoomed = exceptionAt(s, masterId, 3)!;
    await expectPatch200(call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${zoomed.id}`, { kind: 'ooo' }));
    expect(exceptionAt(s, masterId, 3)?.conference).toEqual(ZOOM);
  });
});

describe('adding and removing the series meeting on the demo transport', () => {
  test('12: removing the series meeting clears only rows naming it, and ends it once', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    await expectPatch200(patchThis(s, masterId, 1, { conference: ZOOM }));
    await expectPatch200(patchThis(s, masterId, 2, { title: 'Moved' }));

    expect((await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${masterId}/conference`)).status).toBe(204);
    expect(masterOf(s, masterId).conference).toBeNull();
    expect(exceptionAt(s, masterId, 2)?.conference).toBeNull();
    expect(exceptionAt(s, masterId, 1)?.conference).toEqual(ZOOM);
    expect(s.store.meetings.meetings.get(meetingId)?.status).toBe('ended');
  });

  test('13: the first add links plain exceptions and tombstones, except out-of-office rows', async () => {
    const s = await setup();
    const masterId = await createSeries(s);
    await expectPatch200(patchThis(s, masterId, 1, { title: 'Moved' }));
    await expectPatch200(patchThis(s, masterId, 3, { kind: 'ooo' }));
    const cancel = await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(keyAt(2))}`);
    expect(cancel.status).toBe(204);

    const res = await call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${masterId}/conference`);
    expect(res.status).toBe(200);
    const { conference } = (await res.json()) as { conference: { meetingId: string } };
    expect(meetingIdOf(exceptionAt(s, masterId, 1)?.conference)).toBe(conference.meetingId);
    expect(meetingIdOf(exceptionAt(s, masterId, 2)?.conference)).toBe(conference.meetingId);
    expect(exceptionAt(s, masterId, 3)?.conference).toBeNull();

    // The tombstone took the new meeting, so its cancelled slot stays refused.
    s.setNow(at(2, 30));
    await expectJoin(s, s.jordan, conference.meetingId, 409, 'meeting_occurrence_cancelled');
  });

  test('13: a repeated add relinks nothing dropped or switched, and a tombstone naming an ended meeting follows', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    await expectPatch200(patchThis(s, masterId, 1, { conference: null }));
    await expectPatch200(patchThis(s, masterId, 2, { conference: ZOOM }));
    const meetingsBefore = s.store.meetings.meetings.size;

    const res = await call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${masterId}/conference`);
    expect(res.status).toBe(200);
    expect(s.store.meetings.meetings.size).toBe(meetingsBefore);
    expect(meetingIdOf(masterOf(s, masterId).conference)).toBe(meetingId);
    expect(exceptionAt(s, masterId, 1)?.conference).toBeNull();
    expect(exceptionAt(s, masterId, 2)?.conference).toEqual(ZOOM);

    // End the meeting, leave a tombstone still naming it, then add again: it follows the new one.
    const cancel = await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(keyAt(3))}`);
    expect(cancel.status).toBe(204);
    const tombstone = exceptionAt(s, masterId, 3)!;
    const oldLink = { ...tombstone.conference! };
    expect((await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${masterId}/conference`)).status).toBe(204);
    tombstone.conference = oldLink;
    const added = await call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${masterId}/conference`);
    expect(added.status).toBe(200);
    const { conference } = (await added.json()) as { conference: { meetingId: string } };
    expect(conference.meetingId).not.toBe(meetingId);
    expect(meetingIdOf(exceptionAt(s, masterId, 3)?.conference)).toBe(conference.meetingId);
  });
});

async function patchFollowing(s: Setup, masterId: string, index: number, body: Record<string, unknown>): Promise<Response> {
  return call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
    editScope: 'following',
    instanceStart: keyAt(index),
    ...body,
  });
}

describe('splitting the series on the demo transport', () => {
  test('14: "this and following" with conference null gives the new series no meeting and leaves the old one alone', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    await expectPatch200(patchThis(s, masterId, 1, { conference: null }));
    const meetingsBefore = s.store.meetings.meetings.size;

    const next = await expectPatch200(patchFollowing(s, masterId, 2, { title: 'Tail', conference: null }));
    const newMasterId = next.id as string;
    expect(newMasterId).not.toBe(masterId);
    expect(masterOf(s, newMasterId).conference).toBeNull();
    expect(meetingIdOf(masterOf(s, masterId).conference)).toBe(meetingId);
    expect(s.store.meetings.meetings.size).toBe(meetingsBefore);
    expect(s.store.meetings.meetings.get(meetingId)?.status).toBe('idle');
    // A dropped occurrence before the split stays dropped in the old series.
    expect(exceptionAt(s, masterId, 1)?.conference).toBeNull();
  });

  test('14: a split that keeps the link provisions a meeting of its own for the new series', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    const meetingsBefore = s.store.meetings.meetings.size;

    const next = await expectPatch200(patchFollowing(s, masterId, 2, { title: 'Tail' }));
    const newMasterId = next.id as string;
    const newMeetingId = meetingIdOf(masterOf(s, newMasterId).conference);
    expect(newMeetingId).not.toBeNull();
    expect(newMeetingId).not.toBe(meetingId);
    expect(s.store.meetings.meetings.size).toBe(meetingsBefore + 1);
    expect(s.store.meetings.meetings.get(newMeetingId!)?.status).toBe('idle');
    expect(meetingIdOf(masterOf(s, masterId).conference)).toBe(meetingId);
    expect(s.store.meetings.meetings.get(meetingId)?.status).toBe('idle');
  });

  test('14: a split that replaces the link or turns out-of-office provisions nothing', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    const meetingsBefore = s.store.meetings.meetings.size;

    const replaced = await expectPatch200(patchFollowing(s, masterId, 2, { title: 'Tail', conference: ZOOM }));
    expect(masterOf(s, replaced.id as string).conference).toEqual(ZOOM);
    expect(s.store.meetings.meetings.size).toBe(meetingsBefore);
    expect(meetingIdOf(masterOf(s, masterId).conference)).toBe(meetingId);

    const s2 = await setup();
    const second = await seriesWithMeeting(s2);
    const secondBefore = s2.store.meetings.meetings.size;
    const ooo = await expectPatch200(patchFollowing(s2, second.masterId, 2, { title: 'Tail', kind: 'ooo' }));
    expect(masterOf(s2, ooo.id as string).kind).toBe('ooo');
    expect(masterOf(s2, ooo.id as string).conference).toBeNull();
    expect(s2.store.meetings.meetings.size).toBe(secondBefore);
    expect(s2.store.meetings.meetings.get(second.meetingId)?.status).toBe('idle');
  });

  test('15: a cancelled tail occurrence moved by a split takes the new meeting and its slot stays refused', async () => {
    const s = await setup();
    const { masterId } = await seriesWithMeeting(s);
    const cancel = await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(keyAt(3))}`);
    expect(cancel.status).toBe(204);
    expect(exceptionAt(s, masterId, 3)?.cancelledAt).not.toBeNull();

    const next = await expectPatch200(patchFollowing(s, masterId, 2, { title: 'Tail' }));
    const newMasterId = next.id as string;
    const newMeetingId = meetingIdOf(masterOf(s, newMasterId).conference);
    expect(newMeetingId).not.toBeNull();
    const tombstone = exceptionAt(s, newMasterId, 3)!;
    expect(tombstone).toBeDefined();
    expect(meetingIdOf(tombstone.conference)).toBe(newMeetingId);

    s.setNow(at(3, 30));
    await expectJoin(s, s.jordan, newMeetingId!, 409, 'meeting_occurrence_cancelled');
    // The same slot joins against the old meeting's series as an open neighbouring occurrence.
    s.setNow(at(1, 30));
    await expectJoin(s, s.jordan, newMeetingId!, 200);
  });

  test('15: a dropped then cancelled tail occurrence keeps no link when the split takes another provider', async () => {
    const s = await setup();
    const { masterId } = await seriesWithMeeting(s);
    await expectPatch200(patchThis(s, masterId, 3, { conference: null }));
    const cancel = await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(keyAt(3))}`);
    expect(cancel.status).toBe(204);

    const next = await expectPatch200(patchFollowing(s, masterId, 2, { title: 'Tail', conference: ZOOM }));
    const tombstone = exceptionAt(s, next.id as string, 3)!;
    expect(tombstone.cancelledAt).not.toBeNull();
    expect(tombstone.conference).toBeNull();
  });

  test('14: "following" at the first occurrence with conference null is an "all" edit and ends the meeting', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    await expectPatch200(patchFollowing(s, masterId, 0, { conference: null }));
    expect(masterOf(s, masterId).conference).toBeNull();
    expect(s.store.meetings.meetings.get(meetingId)?.status).toBe('ended');
  });

  test('14: dropping the meeting with "all" ends it once and clears the series rows naming it', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    await expectPatch200(patchThis(s, masterId, 1, { title: 'Moved' }));
    await expectPatch200(call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'all',
      conference: null,
    }));
    expect(masterOf(s, masterId).conference).toBeNull();
    expect(s.store.meetings.meetings.get(meetingId)?.status).toBe('ended');
    expect([...s.store.calendar.events.values()].filter((e) => e.seriesId === masterId)).toEqual([]);
  });
});
