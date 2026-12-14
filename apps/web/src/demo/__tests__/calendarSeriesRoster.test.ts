// The roster of a series meeting on the demo transport (door 1): a person invited to one
// occurrence is on the series meeting's roster while that invitation stands, and loses it —
// participant row and live connection — when the last standing invitation ends.
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { MEETING_GRACE_MS, seriesEnded } from '../seriesEnded';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;
const MAYA = usersFixture.find((u) => u.email === 'maya@rantai.test')!;
const TAYLOR = usersFixture.find((u) => u.email === 'taylor@northstar.test')!;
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

  test('a host removal stands when the person is invited to another occurrence', async () => {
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

    // Nor does another occurrence: only the host's admit lets her back in.
    await expectPatch200(patchThis(s, masterId, 2, { attendeeIds: [JORDAN.id, MAYA.id] }));
    expect(mayaRow()?.admissionState).toBe('rejected');
  });

  test('a person added while the lobby is on waits in it', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    const meeting = s.store.meetings.meetings.get(meetingId)!;
    meeting.isLobbyEnabled = true;

    await expectPatch200(patchThis(s, masterId, 1, { attendeeIds: [JORDAN.id, MAYA.id] }));
    expect(meeting.participants.find((p) => p.userId === MAYA.id)?.admissionState).toBe('pending');
  });
});

function exceptionAt(s: Setup, masterId: string, index: number) {
  return [...s.store.calendar.events.values()].find(
    (e) => e.seriesId === masterId && e.recurrenceInstanceStart === keyAt(index),
  );
}

function confMeetingId(conf: Record<string, unknown> | null | undefined): string | null {
  return conf && typeof conf.meetingId === 'string' ? conf.meetingId : null;
}

function addOccurrence(s: Setup, cookie: string, masterId: string, index?: number): Promise<Response> {
  const q = index === undefined ? '' : `?instanceStart=${encodeURIComponent(keyAt(index))}`;
  return call(s.fetch, cookie, 'POST', `/v1/calendar/events/${masterId}/conference/occurrence${q}`);
}

async function expectError(res: Promise<Response>, status: number, code: string): Promise<void> {
  const response = await res;
  expect(response.status).toBe(status);
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe(code);
}

describe('a meeting of one occurrence on the demo transport', () => {
  test('turning one occurrence on stays on that occurrence through a series add and remove', async () => {
    const s = await setup();
    const masterId = await createSeries(s);

    const onRes = await addOccurrence(s, s.alex, masterId, 1);
    expect(onRes.status).toBe(200);
    const on = (await onRes.json()) as { id: string; seriesId: string; recurrenceInstanceStart: string; conference: Record<string, unknown> };
    const own = confMeetingId(on.conference)!;
    expect(own).not.toBeNull();
    expect([on.seriesId, on.recurrenceInstanceStart]).toEqual([masterId, keyAt(1)]);
    expect(on.conference.occurrenceEventId).toBe(on.id);
    expect(s.store.meetings.meetings.get(own)?.calendarEventId).toBe(on.id);
    expect(s.store.calendar.events.get(masterId)?.conference).toBeNull();

    const againRes = await addOccurrence(s, s.alex, masterId, 1);
    expect(againRes.status).toBe(200);
    const again = (await againRes.json()) as { id: string; conference: Record<string, unknown> };
    expect([again.id, confMeetingId(again.conference)]).toEqual([on.id, own]);

    const linked = await call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${masterId}/conference`);
    expect(linked.status).toBe(200);
    const seriesMeeting = confMeetingId(((await linked.json()) as { conference: Record<string, unknown> }).conference)!;
    expect(seriesMeeting).not.toBe(own);
    expect(confMeetingId(s.store.calendar.events.get(masterId)?.conference)).toBe(seriesMeeting);
    expect(confMeetingId(exceptionAt(s, masterId, 1)?.conference)).toBe(own);

    expect((await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${masterId}/conference`)).status).toBe(204);
    expect(s.store.calendar.events.get(masterId)?.conference).toBeNull();
    expect(confMeetingId(exceptionAt(s, masterId, 1)?.conference)).toBe(own);
    expect(s.store.meetings.meetings.get(seriesMeeting)?.status).toBe('ended');
    await expectJoin(s, s.jordan, own, 200);
  });

  test('turning a meeting on for one occurrence refuses what it cannot address', async () => {
    const s = await setup();
    const masterId = await createSeries(s);
    const taylor = await login(s.fetch, TAYLOR.email);

    await expectError(addOccurrence(s, taylor, masterId, 1), 403, 'permission_denied');
    await expectError(addOccurrence(s, s.jordan, masterId, 1), 403, 'permission_denied');
    await expectError(
      addOccurrence(s, s.alex, '0193b2c4-0000-7000-8000-000000000099', 1), 404, 'not_found',
    );

    const singleRes = await call(s.fetch, s.alex, 'POST', '/v1/calendar/events', {
      title: 'Private single',
      attendeeIds: [],
      isAllDay: false,
      startLocal: '2027-01-04T11:00:00',
      timeZone: 'UTC',
      durationMinutes: 30,
    });
    expect(singleRes.status).toBe(201);
    const singleId = ((await singleRes.json()) as { id: string }).id;
    await expectError(addOccurrence(s, s.jordan, singleId, 1), 404, 'not_found');
    await expectError(addOccurrence(s, s.alex, singleId, 1), 400, 'invalid_request');

    await expectPatch200(patchThis(s, masterId, 3, { title: 'Facilities stand-up, east wing' }));
    const stored = exceptionAt(s, masterId, 3)!;
    await expectError(addOccurrence(s, s.alex, stored.id, 3), 400, 'invalid_request');

    await expectError(addOccurrence(s, s.alex, masterId), 400, 'invalid_request');
    await expectError(
      call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${masterId}/conference/occurrence?instanceStart=next%20Tuesday`),
      400, 'invalid_request',
    );
    const off = new Date(Date.parse(keyAt(1)) + 60_000).toISOString();
    await expectError(
      call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${masterId}/conference/occurrence?instanceStart=${encodeURIComponent(off)}`),
      400, 'invalid_request',
    );

    const cancel = await call(
      s.fetch, s.alex, 'DELETE',
      `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(keyAt(2))}`,
    );
    expect(cancel.status).toBe(204);
    await expectError(addOccurrence(s, s.alex, masterId, 2), 409, 'conflict');

    await expectPatch200(patchThis(s, masterId, 4, { kind: 'ooo' }));
    await expectError(addOccurrence(s, s.alex, masterId, 4), 400, 'invalid_request');

    const secondId = await createSeries(s);
    expect((await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${secondId}?editScope=all`)).status).toBe(204);
    await expectError(addOccurrence(s, s.alex, secondId, 0), 409, 'conflict');
  });

  test('a this edit cannot write a conference that names an occurrenceEventId', async () => {
    const s = await setup();
    const masterId = await createSeries(s);
    await expectError(
      patchThis(s, masterId, 1, {
        conference: {
          provider: 'zoom',
          joinUrl: 'https://zoom.example/j/1',
          occurrenceEventId: '0193b2c4-0000-7000-8000-000000000099',
        },
      }),
      400,
      'invalid_request',
    );
  });

  test('an occurrence under a series meeting gets that link back and makes nothing', async () => {
    const s = await setup();
    const { masterId, meetingId } = await seriesWithMeeting(s);
    const before = s.store.meetings.meetings.size;

    const auditsBeforeVirtual = s.store.auditLogs.length;
    const res = await addOccurrence(s, s.alex, masterId, 1);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { conference: Record<string, unknown> };
    expect(confMeetingId(body.conference)).toBe(meetingId);
    expect(s.store.meetings.meetings.size).toBe(before);
    expect(exceptionAt(s, masterId, 1)).toBeUndefined();
    // A virtual occurrence stays virtual: nothing stored, nothing audited.
    expect(s.store.auditLogs.length).toBe(auditsBeforeVirtual);

    // A dropped occurrence gets the series link back, and its invitee joins the roster.
    await expectPatch200(patchThis(s, masterId, 2, { attendeeIds: [JORDAN.id, MAYA.id], conference: null }));
    expect(participantIds(s, meetingId)).not.toContain(MAYA.id);
    const auditsBeforeRelink = s.store.auditLogs.length;
    const relinked = await addOccurrence(s, s.alex, masterId, 2);
    expect(relinked.status).toBe(200);
    expect(confMeetingId(exceptionAt(s, masterId, 2)?.conference)).toBe(meetingId);
    expect(participantIds(s, meetingId)).toContain(MAYA.id);
    // Storing the link on the dropped occurrence is audited.
    expect(s.store.auditLogs.length).toBe(auditsBeforeRelink + 1);
    await expectJoin(s, s.maya, meetingId, 200);

    // An occurrence that already carries the link answers with it and audits nothing.
    const auditsBeforeAgain = s.store.auditLogs.length;
    const again = await addOccurrence(s, s.alex, masterId, 2);
    expect(again.status).toBe(200);
    expect(confMeetingId(((await again.json()) as { conference: Record<string, unknown> }).conference)).toBe(meetingId);
    expect(s.store.auditLogs.length).toBe(auditsBeforeAgain);
    expect(s.store.meetings.meetings.size).toBe(before);
  });

  test("an occurrence's own meeting ends when turned off, cancelled or reset", async () => {
    const s = await setup();
    const masterId = await createSeries(s);
    const turnOn = async (index: number): Promise<string> => {
      const res = await addOccurrence(s, s.alex, masterId, index);
      expect(res.status).toBe(200);
      return confMeetingId(((await res.json()) as { conference: Record<string, unknown> }).conference)!;
    };

    const off = await turnOn(1);
    await expectJoin(s, s.alex, off, 200);
    await expectPatch200(patchThis(s, masterId, 1, { conference: null }));
    const offMeeting = s.store.meetings.meetings.get(off)!;
    expect(offMeeting.status).toBe('ended');
    expect(offMeeting.cancelledAtMs).toBeNull();

    const cancelled = await turnOn(2);
    await expectJoin(s, s.alex, cancelled, 200);
    const cancelRes = await call(
      s.fetch, s.alex, 'DELETE',
      `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(keyAt(2))}`,
    );
    expect(cancelRes.status).toBe(204);
    const cancelledMeeting = s.store.meetings.meetings.get(cancelled)!;
    expect(cancelledMeeting.status).toBe('live');
    expect(cancelledMeeting.cancelledAtMs).not.toBeNull();

    const reset = await turnOn(3);
    await expectPatch200(call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'all',
      title: 'Series roster series, hall B',
    }));
    expect(exceptionAt(s, masterId, 3)).toBeUndefined();
    const resetMeeting = s.store.meetings.meetings.get(reset)!;
    expect(resetMeeting.status).toBe('ended');
    expect(resetMeeting.cancelledAtMs).not.toBeNull();
  });

  test('a following split deleting a live own-meeting row stamps it and lets it run on', async () => {
    const s = await setup();
    const masterId = await createSeries(s);
    const res = await addOccurrence(s, s.alex, masterId, 3);
    expect(res.status).toBe(200);
    const own = confMeetingId(((await res.json()) as { conference: Record<string, unknown> }).conference)!;
    await expectJoin(s, s.alex, own, 200);

    await expectPatch200(call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'following',
      instanceStart: keyAt(2),
      title: 'Series roster series, tail',
    }));

    expect(exceptionAt(s, masterId, 3)).toBeUndefined();
    const meeting = s.store.meetings.meetings.get(own)!;
    expect(meeting.status).toBe('live');
    expect(meeting.cancelledAtMs).not.toBeNull();
  });

  test('seriesEnded answers for an exception row itself', async () => {
    const s = await setup();
    const masterId = await createSeries(s);
    const ended = (id: string, atMs: number) => seriesEnded(s.store.calendar.events, orgFixture.id, id, atMs);

    const res = await addOccurrence(s, s.alex, masterId, 1);
    expect(res.status).toBe(200);
    const ownRow = exceptionAt(s, masterId, 1)!;
    // Standing with its own link: open through 30 days after its own end, then closed.
    const ownGraceEnd = at(1, 60) + MEETING_GRACE_MS;
    expect(ended(ownRow.id, at(30, 0))).toBe(false);
    expect(ended(ownRow.id, ownGraceEnd - 1)).toBe(false);
    expect(ended(ownRow.id, ownGraceEnd)).toBe(true);

    // No longer storing its own link: ended.
    const ownLink = { ...ownRow.conference! };
    ownRow.conference = { provider: 'zoom', joinUrl: 'https://zoom.test/weekly' };
    expect(ended(ownRow.id, at(1, 30))).toBe(true);
    ownRow.conference = null;
    expect(ended(ownRow.id, at(1, 30))).toBe(true);
    ownRow.conference = ownLink;

    // A standing exception carrying the series link is not an own-meeting row.
    expect((await call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${masterId}/conference`)).status).toBe(200);
    await expectPatch200(patchThis(s, masterId, 2, { title: 'Moved' }));
    const carrying = exceptionAt(s, masterId, 2)!;
    expect(ended(carrying.id, at(2, 30))).toBe(true);

    // Cancelled row, cancelled master, and a gone id each end it.
    const cancel = await call(
      s.fetch, s.alex, 'DELETE',
      `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(keyAt(2))}`,
    );
    expect(cancel.status).toBe(204);
    expect(ended(carrying.id, at(2, 30))).toBe(true);
    expect(ended('0193b2c4-0000-7000-8000-000000000099', at(2, 30))).toBe(true);
    expect((await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${masterId}?editScope=all`)).status).toBe(204);
    expect(ended(carrying.id, at(2, 30))).toBe(true);
  });
});
