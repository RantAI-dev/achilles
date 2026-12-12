// The roster of a series meeting on the demo transport (door 1): a person invited to one
// occurrence is on the series meeting's roster while that invitation stands, and loses it —
// participant row and live connection — when the last standing invitation ends.
import { describe, expect, test } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;
const MAYA = usersFixture.find((u) => u.email === 'maya@rantai.test')!;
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
  maya: string;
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
    maya: await login(fetch, MAYA.email),
    setNow(ms: number) {
      nowMs = ms;
    },
  };
}

async function createSeries(s: Setup): Promise<string> {
  const res = await call(s.fetch, s.alex, 'POST', '/v1/calendar/events', {
    title: 'Series roster series',
    attendeeIds: [JORDAN.id],
    isAllDay: false,
    startLocal: '2027-01-04T09:00:00',
    timeZone: 'UTC',
    durationMinutes: 60,
    rrule: 'FREQ=DAILY;COUNT=5',
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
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

function participantIds(s: Setup, meetingId: string): string[] {
  return s.store.meetings.meetings.get(meetingId)!.participants.map((p) => p.userId).sort();
}

async function expectJoin(s: Setup, cookie: string, meetingId: string, status: number): Promise<void> {
  const res = await call(s.fetch, cookie, 'POST', `/v1/meetings/${meetingId}/join`);
  expect(res.status).toBe(status);
}

describe('series meeting roster on the demo transport', () => {
  test('a connected person loses the call when their last invitation ends; the others stay', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    await expectPatch200(patchThis(s, masterId, 1, { attendeeIds: [JORDAN.id, MAYA.id] }));
    expect(participantIds(s, meetingId)).toEqual([ALEX.id, JORDAN.id, MAYA.id].sort());

    await expectJoin(s, s.maya, meetingId, 200);
    await expectJoin(s, s.jordan, meetingId, 200);
    s.store.meetings.markConnected(meetingId, MAYA.id, true);
    s.store.meetings.markConnected(meetingId, JORDAN.id, true);
    const kicks: { kind: string; userId?: string }[] = [];
    s.store.meetings.onHostAction(meetingId, (action) => kicks.push(action));

    await expectPatch200(patchThis(s, masterId, 1, { attendeeIds: [JORDAN.id] }));

    expect(participantIds(s, meetingId)).toEqual([ALEX.id, JORDAN.id].sort());
    expect(kicks).toEqual([{ kind: 'kick', userId: MAYA.id }]);
    const jordan = s.store.meetings.meetings.get(meetingId)!.participants.find((p) => p.userId === JORDAN.id)!;
    expect(jordan.connectedAtMs).not.toBeNull();
    await expectJoin(s, s.maya, meetingId, 404);
  });

  test('a person invited to two occurrences stays until both invitations end', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    await expectPatch200(patchThis(s, masterId, 1, { attendeeIds: [JORDAN.id, MAYA.id] }));
    await expectPatch200(patchThis(s, masterId, 2, { attendeeIds: [JORDAN.id, MAYA.id] }));

    await expectPatch200(patchThis(s, masterId, 1, { attendeeIds: [JORDAN.id] }));
    expect(participantIds(s, meetingId)).toContain(MAYA.id);
    await expectJoin(s, s.maya, meetingId, 200);

    const cancel = await call(
      s.fetch, s.alex, 'DELETE',
      `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(keyAt(2))}`,
    );
    expect(cancel.status).toBe(204);
    expect(participantIds(s, meetingId)).not.toContain(MAYA.id);
    await expectJoin(s, s.maya, meetingId, 404);
  });

  test('a whole cancel of a live series meeting stamps it and keeps everyone in it', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    await expectPatch200(patchThis(s, masterId, 1, { attendeeIds: [JORDAN.id, MAYA.id] }));
    await expectJoin(s, s.alex, meetingId, 200);
    s.store.meetings.markConnected(meetingId, ALEX.id, true);
    s.store.meetings.markConnected(meetingId, MAYA.id, true);

    expect((await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${masterId}?editScope=all`)).status).toBe(204);

    const meeting = s.store.meetings.meetings.get(meetingId)!;
    expect(meeting.status).toBe('live');
    expect(meeting.cancelledAtMs).not.toBeNull();
    expect(participantIds(s, meetingId)).toEqual([ALEX.id, JORDAN.id, MAYA.id].sort());
    expect(meeting.participants.find((p) => p.userId === MAYA.id)!.connectedAtMs).not.toBeNull();
    await expectJoin(s, s.jordan, meetingId, 200);
  });

  test('an "all" edit that resets the occurrence removes its one-off invitee from the roster', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    await expectPatch200(patchThis(s, masterId, 1, { attendeeIds: [JORDAN.id, MAYA.id] }));
    expect(participantIds(s, meetingId)).toContain(MAYA.id);

    await expectPatch200(call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'all',
      title: 'Series roster series, room 4',
    }));

    expect(participantIds(s, meetingId)).toEqual([ALEX.id, JORDAN.id].sort());
    await expectJoin(s, s.maya, meetingId, 404);
    await expectJoin(s, s.jordan, meetingId, 200);
  });

  test('a "following" split removes a tail-only invitee from the old meeting roster', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    await expectPatch200(patchThis(s, masterId, 3, { attendeeIds: [JORDAN.id, MAYA.id] }));

    const next = await expectPatch200(call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'following',
      instanceStart: keyAt(2),
      title: 'Series roster series, tail',
    }));
    const newMasterId = next.id as string;
    expect(newMasterId).not.toBe(masterId);

    expect(participantIds(s, meetingId)).toEqual([ALEX.id, JORDAN.id].sort());
    await expectJoin(s, s.maya, meetingId, 404);
    await expectJoin(s, s.jordan, meetingId, 200);
  });

  test('D15: a host-removed person invited to another occurrence is admitted again', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    await expectPatch200(patchThis(s, masterId, 1, { attendeeIds: [JORDAN.id, MAYA.id] }));

    const kick = await call(s.fetch, s.alex, 'POST', `/v1/meetings/${meetingId}/participants/${MAYA.id}/kick`);
    expect(kick.status).toBe(200);
    const mayaRow = () => s.store.meetings.meetings.get(meetingId)!.participants.find((p) => p.userId === MAYA.id);
    expect(mayaRow()?.admissionState).toBe('rejected');

    // A title edit is not a new invitation: the removal stands.
    await expectPatch200(patchThis(s, masterId, 1, { title: 'Series roster series, moved' }));
    expect(mayaRow()?.admissionState).toBe('rejected');

    // Inviting her to another occurrence admits her again.
    await expectPatch200(patchThis(s, masterId, 2, { attendeeIds: [JORDAN.id, MAYA.id] }));
    expect(mayaRow()?.admissionState).toBe('admitted');
    await expectJoin(s, s.maya, meetingId, 200);
  });
});
