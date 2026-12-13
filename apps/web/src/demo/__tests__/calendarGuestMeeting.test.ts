// A guest organizer and the meeting of their series on the demo transport: a
// this-and-following edit that would start a new meeting is refused with the same
// status, code and message as the server, and `DELETE /conference` on an event the
// guest organizes ends the meeting as `PATCH { conference: null }` does. Events are
// created and linked by the owner and then handed to the guest organizer in the store.
import { describe, expect, test } from 'bun:test';
import calendarFixture from '../fixtures/calendar.json';
import usersFixture from '../fixtures/users.json';
import type { CalendarEventRecord } from '../calendarStore';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const TAYLOR = usersFixture.find((u) => u.email === 'taylor@northstar.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;

const ROOM_ID = calendarFixture.rooms[0].id;

const K = [
  '2038-01-06T03:00:00.000Z',
  '2038-01-13T03:00:00.000Z',
  '2038-01-20T03:00:00.000Z',
  '2038-01-27T03:00:00.000Z',
  '2038-02-03T03:00:00.000Z',
];

const SPLIT_MESSAGE =
  'Guests cannot host the new meeting this change would start. Change this event or all events instead.';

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

function timed(startLocal: string): Record<string, unknown> {
  return { isAllDay: false, startLocal, timeZone: 'Asia/Jakarta', durationMinutes: 60 };
}

/** A fresh store where Taylor is a guest of the owner's org. */
async function guestWorld() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { browserSession: false });
  const alex = await login(fetch, ALEX.email);
  const orgId = store.memberships.find((m) => m.userId === ALEX.id)!.orgId;
  await store.contractFixtures().addMembership(orgId, TAYLOR.id, 'guest');
  const guest = await login(fetch, TAYLOR.email);
  return { store, fetch, alex, guest };
}

type World = Awaited<ReturnType<typeof guestWorld>>;

/** Hands the event (and its exceptions) to the guest organizer, keeping its booking and guests. */
function transfer(world: World, masterId: string): void {
  for (const rec of world.store.calendar.events.values()) {
    if (rec.id !== masterId && rec.seriesId !== masterId) continue;
    rec.organizerId = TAYLOR.id;
    rec.attendees = rec.attendees.map((a) => (a.userId === ALEX.id ? { ...a, userId: TAYLOR.id, rsvp: 'accepted' as const } : a));
  }
}

function stored(world: World, id: string): CalendarEventRecord {
  const rec = world.store.calendar.events.get(id);
  if (!rec) throw new Error(`no stored event ${id}`);
  return rec;
}

/**
 * A deep copy of everything a refused edit must leave alone: every calendar event (the
 * attendees and room bookings live on them), the per-occurrence answers, the audit log
 * and the meetings in the store.
 */
function snapshot(world: World) {
  return {
    events: [...world.store.calendar.events.values()].map((e) => structuredClone(e)),
    answers: structuredClone(world.store.calendar.occurrenceAnswers),
    audit: world.store.auditLogs.map((a) => structuredClone(a)),
    meetings: [...world.store.meetings.meetings.values()].map((m) => structuredClone(m)),
  };
}

async function createSeries(world: World, attendeeIds: string[]): Promise<string> {
  const res = await call(world.fetch, world.alex, 'POST', '/v1/calendar/events', {
    title: 'Weekly sync',
    attendeeIds,
    ...timed('2038-01-06T10:00:00'),
    rrule: 'FREQ=WEEKLY;COUNT=5',
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

/** A series with its Achilles meeting linked, handed to the guest organizer. */
async function linkedSeries(world: World): Promise<{ masterId: string; meetingId: string }> {
  const masterId = await createSeries(world, [JORDAN.id]);
  const res = await call(world.fetch, world.alex, 'POST', `/v1/calendar/events/${masterId}/conference`);
  expect(res.status).toBe(200);
  const conf = ((await res.json()) as { conference: { meetingId: string } }).conference;
  transfer(world, masterId);
  return { masterId, meetingId: conf.meetingId };
}

async function patchGuest(world: World, id: string, body: Record<string, unknown>): Promise<Response> {
  return call(world.fetch, world.guest, 'PATCH', `/v1/calendar/events/${id}`, body);
}

function meetingOf(world: World, meetingId: string) {
  const meeting = world.store.meetings.meetings.get(meetingId);
  if (!meeting) throw new Error(`no stored meeting ${meetingId}`);
  return meeting;
}

async function expectForbidden(res: Response): Promise<void> {
  expect(res.status).toBe(403);
  const body = (await res.json()) as { error: { code: string } };
  expect(body.error.code).toBe('permission_denied');
}

describe('a guest splitting a series with a meeting', () => {
  test('keeping the link answers 403 with the meeting message and writes nothing', async () => {
    const world = await guestWorld();
    const { masterId } = await linkedSeries(world);
    const confBefore = stored(world, masterId).conference;
    const before = snapshot(world);

    for (const body of [
      { title: 'Part two', editScope: 'following', instanceStart: K[2] },
      { title: 'Part two', editScope: 'following', instanceStart: K[2], conference: confBefore },
    ]) {
      const res = await patchGuest(world, masterId, body);
      expect(res.status).toBe(403);
      const err = (await res.json()) as { error: { code: string; message: string } };
      expect(err.error.code).toBe('permission_denied');
      expect(err.error.message).toBe(SPLIT_MESSAGE);
      expect(snapshot(world)).toEqual(before);
    }
  });

  test('dropping the link, turning ooo, or switching provider passes without a new meeting', async () => {
    const bodies: Record<string, unknown>[] = [
      { title: 'Part two', editScope: 'following', instanceStart: K[2], conference: null },
      { title: 'Part two', editScope: 'following', instanceStart: K[2], kind: 'ooo', showAs: 'ooo' },
      { title: 'Part two', editScope: 'following', instanceStart: K[2], conference: { provider: 'zoom', url: 'https://zoom.test/weekly' } },
    ];
    for (const body of bodies) {
      const world = await guestWorld();
      const { masterId, meetingId } = await linkedSeries(world);
      const confBefore = stored(world, masterId).conference;
      const meetingsBefore = world.store.meetings.meetings.size;
      const res = await patchGuest(world, masterId, body);
      expect(res.status).toBe(200);
      const saved = (await res.json()) as { id: string; conference: unknown; kind: string };
      expect(saved.id).not.toBe(masterId);
      if ('conference' in body && body.conference === null) expect(saved.conference).toBeNull();
      if (body.kind === 'ooo') {
        expect(saved.kind).toBe('ooo');
        expect(saved.conference).toBeNull();
      }
      if (body.conference && typeof body.conference === 'object') expect(saved.conference).toEqual(body.conference);
      expect(stored(world, masterId).conference).toEqual(confBefore);
      expect(meetingOf(world, meetingId).status).toBe('idle');
      expect(world.store.meetings.meetings.size).toBe(meetingsBefore);
    }
  });

  test('a series without a meeting splits as before', async () => {
    const world = await guestWorld();
    const masterId = await createSeries(world, [JORDAN.id]);
    transfer(world, masterId);
    const res = await patchGuest(world, masterId, { title: 'Part two', editScope: 'following', instanceStart: K[2] });
    expect(res.status).toBe(200);
    const saved = (await res.json()) as { id: string; conference: unknown };
    expect(saved.id).not.toBe(masterId);
    expect(saved.conference).toBeNull();
  });

  test('this, all and first-occurrence following edits keep the same meeting', async () => {
    const world = await guestWorld();
    const { masterId, meetingId } = await linkedSeries(world);
    const meetingsBefore = world.store.meetings.meetings.size;
    const thisRes = await patchGuest(world, masterId, { title: 'Only this one', editScope: 'this', instanceStart: K[1] });
    expect(thisRes.status).toBe(200);
    expect(((await thisRes.json()) as { conference: { meetingId: string } }).conference.meetingId).toBe(meetingId);
    const allRes = await patchGuest(world, masterId, { title: 'Retitled series', editScope: 'all' });
    expect(allRes.status).toBe(200);
    expect(((await allRes.json()) as { conference: { meetingId: string } }).conference.meetingId).toBe(meetingId);
    const firstRes = await patchGuest(world, masterId, { title: 'Retitled first', editScope: 'following', instanceStart: K[0] });
    expect(firstRes.status).toBe(200);
    const first = (await firstRes.json()) as { id: string; conference: { meetingId: string } };
    expect(first.id).toBe(masterId);
    expect(first.conference.meetingId).toBe(meetingId);
    expect(world.store.meetings.meetings.size).toBe(meetingsBefore);
  });

  test('a moved split that only rebooks held slots answers 403 before the room clash', async () => {
    const world = await guestWorld();
    const created = await call(world.fetch, world.alex, 'POST', '/v1/calendar/events', {
      title: 'Weekly sync',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2038-01-06T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=5',
    });
    expect(created.status).toBe(201);
    const masterId = ((await created.json()) as { id: string }).id;
    const linkRes = await call(world.fetch, world.alex, 'POST', `/v1/calendar/events/${masterId}/conference`);
    expect(linkRes.status).toBe(200);
    transfer(world, masterId);
    const before = snapshot(world);

    // One week earlier: every wanted slot is already held, but the first clashes with the
    // second occurrence, which the old series keeps. The meeting refusal comes first.
    const body = {
      title: 'Part two',
      editScope: 'following',
      instanceStart: K[2],
      startLocal: '2038-01-13T10:00:00',
    };
    const res = await patchGuest(world, masterId, body);
    expect(res.status).toBe(403);
    const err = (await res.json()) as { error: { code: string; message: string } };
    expect(err.error.code).toBe('permission_denied');
    expect(err.error.message).toBe(SPLIT_MESSAGE);
    expect(snapshot(world)).toEqual(before);

    // The same edit from the owner meets the clash the guest refusal shadows.
    stored(world, masterId).organizerId = ALEX.id;
    const clash = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${masterId}`, body);
    expect(clash.status).toBe(409);
    const clashErr = (await clash.json()) as { error: { code: string } };
    expect(clashErr.error.code).toBe('room_booking_conflict');
  });

  test('an unchanged following edit passes with the series', async () => {
    const world = await guestWorld();
    const { masterId } = await linkedSeries(world);
    const countBefore = world.store.calendar.events.size;
    const res = await patchGuest(world, masterId, { editScope: 'following', instanceStart: K[2] });
    expect(res.status).toBe(200);
    const saved = (await res.json()) as { id: string; title: string };
    expect(saved.id).toBe(masterId);
    expect(saved.title).toBe('Weekly sync');
    expect(world.store.calendar.events.size).toBe(countBefore);
  });
});

describe('a guest organizer removing people and the meeting itself', () => {
  test('DELETE with the event id in uppercase still ends the meeting', async () => {
    const world = await guestWorld();
    const { masterId, meetingId } = await linkedSeries(world);
    const res = await call(world.fetch, world.guest, 'DELETE', `/v1/calendar/events/${masterId.toUpperCase()}/conference`);
    expect(res.status).toBe(204);
    expect(stored(world, masterId).conference).toBeNull();
    expect(meetingOf(world, meetingId).status).toBe('ended');
  });

  test('a guest who organizes an event in another organization keeps its meeting', async () => {
    const world = await guestWorld();
    const { masterId, meetingId } = await linkedSeries(world);
    const confBefore = stored(world, masterId).conference;
    stored(world, masterId).orgId = crypto.randomUUID();
    await expectForbidden(await call(world.fetch, world.guest, 'DELETE', `/v1/calendar/events/${masterId}/conference`));
    expect(stored(world, masterId).conference).toEqual(confBefore);
    expect(meetingOf(world, meetingId).status).toBe('idle');
  });

  test('DELETE on the occurrence route and on a trailing slash answers 403 and changes nothing', async () => {
    const world = await guestWorld();
    const { masterId, meetingId } = await linkedSeries(world);
    const confBefore = stored(world, masterId).conference;
    for (const path of [
      `/v1/calendar/events/${masterId}/conference/occurrence?instanceStart=${K[1]}`,
      `/v1/calendar/events/${masterId}/conference/`,
    ]) {
      await expectForbidden(await call(world.fetch, world.guest, 'DELETE', path));
    }
    expect(stored(world, masterId).conference).toEqual(confBefore);
    expect(meetingOf(world, meetingId).status).toBe('idle');
  });

  test('DELETE on an exception id, an ooo event and a cancelled event answers like for a member', async () => {
    const world = await guestWorld();
    const masterId = await createSeries(world, [JORDAN.id]);
    const linkRes = await call(world.fetch, world.alex, 'POST', `/v1/calendar/events/${masterId}/conference`);
    expect(linkRes.status).toBe(200);
    const patchRes = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'this',
      instanceStart: K[1],
      title: 'Second occurrence',
    });
    expect(patchRes.status).toBe(200);
    // A `this` edit stores an exception row the guest will organize with the rest of the family.
    const exceptionId = ((await patchRes.json()) as { id: string }).id;
    const oooRes = await call(world.fetch, world.alex, 'POST', '/v1/calendar/events', {
      title: 'Away',
      kind: 'ooo',
      showAs: 'ooo',
      ...timed('2038-02-10T10:00:00'),
    });
    expect(oooRes.status).toBe(201);
    const oooId = ((await oooRes.json()) as { id: string }).id;
    const oneOffRes = await call(world.fetch, world.alex, 'POST', '/v1/calendar/events', {
      title: 'One off',
      ...timed('2038-02-11T10:00:00'),
    });
    expect(oneOffRes.status).toBe(201);
    const cancelledId = ((await oneOffRes.json()) as { id: string }).id;
    expect((await call(world.fetch, world.alex, 'DELETE', `/v1/calendar/events/${cancelledId}`)).status).toBe(204);
    transfer(world, masterId);
    transfer(world, oooId);
    transfer(world, cancelledId);

    for (const [id, status, code] of [
      [exceptionId, 400, 'invalid_request'],
      [oooId, 400, 'invalid_request'],
      [cancelledId, 409, 'conflict'],
    ] as const) {
      const res = await call(world.fetch, world.guest, 'DELETE', `/v1/calendar/events/${id}/conference`);
      expect(res.status).toBe(status);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe(code);
    }
  });

  test('removing an attendee with scope all takes them out of the meeting', async () => {
    const world = await guestWorld();
    const { masterId, meetingId } = await linkedSeries(world);
    const jordan = await login(world.fetch, JORDAN.email);
    const res = await patchGuest(world, masterId, { title: 'Weekly sync v2', editScope: 'all', attendeeIds: [] });
    expect(res.status).toBe(200);
    const participants = meetingOf(world, meetingId).participants.map((p) => p.userId);
    expect(participants).not.toContain(JORDAN.id);
    const refused = await call(world.fetch, jordan, 'POST', `/v1/meetings/${meetingId}/join`);
    expect(refused.status).toBe(404);
    const joined = await call(world.fetch, world.alex, 'POST', `/v1/meetings/${meetingId}/join`);
    expect(joined.status).toBe(200);
  });

  test('removing the only occurrence attendee takes them out of the meeting', async () => {
    const world = await guestWorld();
    const masterId = await createSeries(world, []);
    const linkRes = await call(world.fetch, world.alex, 'POST', `/v1/calendar/events/${masterId}/conference`);
    expect(linkRes.status).toBe(200);
    const meetingId = ((await linkRes.json()) as { conference: { meetingId: string } }).conference.meetingId;
    const addRes = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'this',
      instanceStart: K[1],
      attendeeIds: [JORDAN.id],
    });
    expect(addRes.status).toBe(200);
    expect(meetingOf(world, meetingId).participants.map((p) => p.userId)).toContain(JORDAN.id);
    transfer(world, masterId);

    const res = await patchGuest(world, masterId, { editScope: 'this', instanceStart: K[1], attendeeIds: [] });
    expect(res.status).toBe(200);
    expect(meetingOf(world, meetingId).participants.map((p) => p.userId)).not.toContain(JORDAN.id);
    const jordan = await login(world.fetch, JORDAN.email);
    const refused = await call(world.fetch, jordan, 'POST', `/v1/meetings/${meetingId}/join`);
    expect(refused.status).toBe(404);
    const joined = await call(world.fetch, world.alex, 'POST', `/v1/meetings/${meetingId}/join`);
    expect(joined.status).toBe(200);
  });

  test('DELETE ends the meeting like PATCH null with scope all, and repeats answer 204', async () => {
    const world = await guestWorld();
    const byDelete = await linkedSeries(world);
    const byPatch = await linkedSeries(world);
    const jordan = await login(world.fetch, JORDAN.email);
    await expectForbidden(await call(world.fetch, jordan, 'DELETE', `/v1/calendar/events/${byDelete.masterId}/conference`));

    const del = await call(world.fetch, world.guest, 'DELETE', `/v1/calendar/events/${byDelete.masterId}/conference`);
    expect(del.status).toBe(204);
    const again = await call(world.fetch, world.guest, 'DELETE', `/v1/calendar/events/${byDelete.masterId}/conference`);
    expect(again.status).toBe(204);

    const patched = await patchGuest(world, byPatch.masterId, { title: 'Weekly sync v2', editScope: 'all', conference: null });
    expect(patched.status).toBe(200);

    for (const { masterId, meetingId } of [byDelete, byPatch]) {
      expect(stored(world, masterId).conference).toBeNull();
      expect(meetingOf(world, meetingId).status).toBe('ended');
      for (const rec of world.store.calendar.events.values()) {
        if (rec.seriesId === masterId) expect(rec.conference).toBeNull();
      }
    }
  });

  test('a guest who does not organize gets 403 for any id, and POST routes stay 403', async () => {
    const world = await guestWorld();
    const { masterId } = await linkedSeries(world);
    // An event the guest attends but does not organize, and one hidden from her.
    const invitedId = await createSeries(world, [TAYLOR.id]);
    const hiddenId = await createSeries(world, []);
    const foreignId = await createSeries(world, []);
    stored(world, foreignId).orgId = crypto.randomUUID();
    for (const id of [invitedId, hiddenId, foreignId, crypto.randomUUID(), 'not-a-uuid']) {
      await expectForbidden(await call(world.fetch, world.guest, 'DELETE', `/v1/calendar/events/${id}/conference`));
    }
    await expectForbidden(await call(world.fetch, world.guest, 'POST', `/v1/calendar/events/${masterId}/conference`));
    await expectForbidden(
      await call(world.fetch, world.guest, 'POST', `/v1/calendar/events/${masterId}/conference/occurrence?instanceStart=${K[1]}`),
    );
  });
});
