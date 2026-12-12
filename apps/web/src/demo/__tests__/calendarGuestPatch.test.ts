// The guest PATCH rule on the demo transport: values that stay never refuse, a new or moved
// room booking refuses as a room booking (403 plus one blocked audit), and a new team or
// attendee refuses quietly (403, no audit). Events are created booked by the owner and then
// handed to the guest organizer in the store, since a guest cannot book a room herself.
import { describe, expect, test } from 'bun:test';
import calendarFixture from '../fixtures/calendar.json';
import usersFixture from '../fixtures/users.json';
import type { EventResponse } from '../../api/clients/calendar';
import { scopedPatchRequest } from '../../modules/calendar/scopedPatch';
import type { CalendarEventRecord } from '../calendarStore';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const TAYLOR = usersFixture.find((u) => u.email === 'taylor@northstar.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;
const MAYA = usersFixture.find((u) => u.email === 'maya@rantai.test')!;
const ROOM_ID = calendarFixture.rooms[0].id;
const ROOM2_ID = calendarFixture.rooms[1].id;
const TEAM1_ID = '43fb3d14-2c6c-594c-8efe-de00350e82e7';
const TEAM2_ID = 'abba459e-8f2d-5ac3-900c-5b961a21b6ff';

const K = [
  '2027-01-04T03:00:00.000Z',
  '2027-01-11T03:00:00.000Z',
  '2027-01-18T03:00:00.000Z',
  '2027-01-25T03:00:00.000Z',
  '2027-02-01T03:00:00.000Z',
  '2027-02-08T03:00:00.000Z',
];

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
  return { isAllDay: false, startLocal, timeZone: 'Asia/Jakarta', durationMinutes };
}

/** A fresh store where Taylor is a guest of the owner's org and a member of every team. */
async function guestWorld() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { browserSession: false });
  const alex = await login(fetch, ALEX.email);
  const orgId = store.memberships.find((m) => m.userId === ALEX.id)!.orgId;
  await store.contractFixtures().addMembership(orgId, TAYLOR.id, 'guest');
  for (const teamId of [TEAM1_ID, TEAM2_ID]) {
    store.teamMembers.push({ id: crypto.randomUUID(), orgId, teamId, userId: TAYLOR.id, addedAt: store.nowIso() });
  }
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

async function createBooked(world: World, body: Record<string, unknown>): Promise<string> {
  const res = await call(world.fetch, world.alex, 'POST', '/v1/calendar/events', body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createGuestBookedSeries(world: World): Promise<string> {
  const id = await createBooked(world, {
    title: 'Platform standup',
    roomId: ROOM_ID,
    attendeeIds: [JORDAN.id],
    ...timed('2027-01-04T10:00:00'),
    rrule: 'FREQ=WEEKLY;COUNT=6',
  });
  transfer(world, id);
  return id;
}

function stored(world: World, id: string): CalendarEventRecord {
  const rec = world.store.calendar.events.get(id);
  if (!rec) throw new Error(`no stored event ${id}`);
  return rec;
}

function attendeeIds(rec: CalendarEventRecord): string[] {
  return rec.attendees.map((a) => a.userId);
}

function blockedRows(world: World) {
  return world.store.auditLogs.filter((a) => a.action === 'calendar.room_booking_blocked');
}

async function patchGuest(world: World, id: string, body: Record<string, unknown>): Promise<Response> {
  return call(world.fetch, world.guest, 'PATCH', `/v1/calendar/events/${id}`, body);
}

const REBOOKED_MESSAGE = 'This change would book a room again for some occurrences. Edit single occurrences or remove the room.';
const PLAIN_MESSAGE = 'You do not have permission to do this.';

async function expectRefused(res: Response, world: World, blockedBefore: number, objectId: string | null, message?: string): Promise<void> {
  expect(res.status).toBe(403);
  const body = (await res.json()) as { error: { code: string; message: string } };
  expect(body.error.code).toBe('permission_denied');
  if (message !== undefined) expect(body.error.message).toBe(message);
  const rows = blockedRows(world);
  if (objectId === null) {
    expect(rows.length).toBe(blockedBefore);
  } else {
    expect(rows.length).toBe(blockedBefore + 1);
    expect(rows[rows.length - 1].objectId).toBe(objectId);
  }
}

describe('guest PATCH of a single booked event', () => {
  async function singleWorld(): Promise<{ world: World; id: string }> {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Design review',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
    });
    transfer(world, id);
    return { world, id };
  }

  test('omitting room, layer, team and attendees keeps them all', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { title: 'Design review v2' });
    expect(res.status).toBe(200);
    const rec = stored(world, id);
    expect(rec.title).toBe('Design review v2');
    expect(rec.roomId).toBe(ROOM_ID);
    expect(rec.layer).toBe('personal');
    expect(attendeeIds(rec)).toEqual([TAYLOR.id, JORDAN.id]);
    expect(blockedRows(world).length).toBe(before);
  });

  test('repeating the same room, layer and attendees is allowed', async () => {
    const { world, id } = await singleWorld();
    const res = await patchGuest(world, id, {
      title: 'Design review v2',
      roomId: ROOM_ID,
      layer: 'personal',
      teamId: null,
      attendeeIds: [JORDAN.id],
    });
    expect(res.status).toBe(200);
    expect(stored(world, id).roomId).toBe(ROOM_ID);
    expect(attendeeIds(stored(world, id))).toContain(JORDAN.id);
  });

  test('changing the room is refused as a room booking', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { title: 'Design review v2', roomId: ROOM2_ID });
    await expectRefused(res, world, before, ROOM2_ID);
    expect(stored(world, id).roomId).toBe(ROOM_ID);
    expect(stored(world, id).title).toBe('Design review');
  });

  test('a blocked patch audit row carries the event_update operation', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { startLocal: '2027-01-04T11:00:00' });
    await expectRefused(res, world, before, ROOM_ID);
    expect(blockedRows(world).at(-1)?.metadata).toEqual({ operation: 'event_update' });
  });

  test('a blocked create audit row carries the event_create operation', async () => {
    const world = await guestWorld();
    const before = blockedRows(world).length;
    const res = await call(world.fetch, world.guest, 'POST', '/v1/calendar/events', {
      title: 'Guest review',
      roomId: ROOM_ID,
      ...timed('2027-01-05T10:00:00'),
    });
    await expectRefused(res, world, before, ROOM_ID);
    expect(blockedRows(world).at(-1)?.metadata).toEqual({ operation: 'event_create' });
  });

  test('moving a booked event is refused as a room booking', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { startLocal: '2027-01-04T11:00:00' });
    await expectRefused(res, world, before, ROOM_ID);
    expect(stored(world, id).startLocal).toBe('2027-01-04T10:00:00');
  });

  // The wanted slot is held by a different event in the same room, not by this family: the
  // guest slot check must still refuse it as a booking, not pass it on to the clash check.
  test('moving onto a slot held by another event is refused as a room booking', async () => {
    const { world, id } = await singleWorld();
    await createBooked(world, {
      title: 'Other review',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T11:00:00'),
    });
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { startLocal: '2027-01-04T11:00:00' });
    await expectRefused(res, world, before, ROOM_ID, PLAIN_MESSAGE);
    expect(stored(world, id).startLocal).toBe('2027-01-04T10:00:00');
  });

  test('extending a booked event is refused as a room booking', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { durationMinutes: 120 });
    await expectRefused(res, world, before, ROOM_ID);
    expect(stored(world, id).durationMinutes).toBe(60);
  });

  test('moving onto the rooms layer is refused as a room booking', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { layer: 'rooms', roomId: ROOM_ID });
    await expectRefused(res, world, before, ROOM_ID);
    expect(stored(world, id).layer).toBe('personal');
  });

  // The room/layer comparison with the stored event runs before the body is validated, so
  // these answer 403 with one blocked audit row instead of the 400 validation would give.
  test('moving onto the rooms layer without a room is refused before validation', async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Design review',
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
    });
    transfer(world, id);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { layer: 'rooms' });
    await expectRefused(res, world, before, '00000000-0000-0000-0000-000000000000');
    expect(stored(world, id).layer).toBe('personal');
  });

  // A move onto the rooms layer names the requested room when the body has one, else the
  // stored room, else no room, as the server audits it.
  test('moving onto the rooms layer without a room audits the stored room', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { layer: 'rooms' });
    await expectRefused(res, world, before, ROOM_ID);
    expect(stored(world, id).layer).toBe('personal');
  });

  test('naming a new room is refused before an invalid field is reported', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { roomId: ROOM2_ID, title: 7 });
    await expectRefused(res, world, before, ROOM2_ID);
    expect(stored(world, id).roomId).toBe(ROOM_ID);
    expect(stored(world, id).title).toBe('Design review');
  });

  test('moving onto the rooms layer with the same room is refused before validation', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { layer: 'rooms', roomId: ROOM_ID, title: 7 });
    await expectRefused(res, world, before, ROOM_ID);
  });

  // A field of the wrong type cannot be deserialized, so the raw guest guard answers before
  // the stored event is compared: the named room is audited even when it is the stored one.
  test('repeating the same room on the rooms layer with an unreadable field answers 403 audited', async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Design review',
      layer: 'rooms',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
    });
    transfer(world, id);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { layer: 'rooms', roomId: ROOM_ID, title: 7 });
    await expectRefused(res, world, before, ROOM_ID);
  });

  test('an unreadable event id with a room is refused and audited before the id is read', async () => {
    const { world } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await call(world.fetch, world.guest, 'PATCH', '/v1/calendar/events/%FF', { roomId: ROOM_ID });
    await expectRefused(res, world, before, ROOM_ID);
  });

  test('adding a room to an unbooked event is refused as a room booking', async () => {
    const world = await guestWorld();
    const created = await call(world.fetch, world.guest, 'POST', '/v1/calendar/events', {
      title: 'Guest review',
      ...timed('2027-01-05T10:00:00'),
    });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { id: string }).id;
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { roomId: ROOM_ID });
    await expectRefused(res, world, before, ROOM_ID);
    expect(stored(world, id).roomId).toBeNull();
  });

  test('removing the room is allowed and keeps the attendees', async () => {
    const { world, id } = await singleWorld();
    const res = await patchGuest(world, id, { roomId: null });
    expect(res.status).toBe(200);
    expect(stored(world, id).roomId).toBeNull();
    expect(attendeeIds(stored(world, id))).toEqual([TAYLOR.id, JORDAN.id]);
  });

  test('removing attendees is allowed and keeps the room', async () => {
    const { world, id } = await singleWorld();
    const res = await patchGuest(world, id, { attendeeIds: [] });
    expect(res.status).toBe(200);
    expect(attendeeIds(stored(world, id))).toEqual([TAYLOR.id]);
    expect(stored(world, id).roomId).toBe(ROOM_ID);
  });

  test('switching a booked rooms event to all-day releases the room and leaves the layer', async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Design review',
      layer: 'rooms',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
    });
    transfer(world, id);
    const res = await patchGuest(world, id, {
      isAllDay: true,
      startOn: '2027-01-04',
      endOn: '2027-01-04',
      roomId: null,
      layer: 'personal',
    });
    expect(res.status).toBe(200);
    const rec = stored(world, id);
    expect(rec.isAllDay).toBe(true);
    expect(rec.roomId).toBeNull();
    expect(rec.layer).toBe('personal');
    expect(attendeeIds(rec)).toEqual([TAYLOR.id, JORDAN.id]);
  });

  test('switching a booked personal event to all-day releases the room', async () => {
    const { world, id } = await singleWorld();
    const res = await patchGuest(world, id, {
      isAllDay: true,
      startOn: '2027-01-04',
      endOn: '2027-01-04',
      roomId: null,
    });
    expect(res.status).toBe(200);
    expect(stored(world, id).roomId).toBeNull();
    expect(stored(world, id).isAllDay).toBe(true);
  });

  test('adding an attendee who was not there is refused with no audit', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { attendeeIds: [JORDAN.id, MAYA.id] });
    await expectRefused(res, world, before, null);
    expect(attendeeIds(stored(world, id))).toEqual([TAYLOR.id, JORDAN.id]);
  });

  // The server judges the unaudited refusals before the audited slot rebuild on every path,
  // so a patch that earns both answers 403 with no audit row.
  test('a time move plus a new attendee is refused with no audit', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { startLocal: '2027-01-04T11:00:00', attendeeIds: [JORDAN.id, MAYA.id] });
    await expectRefused(res, world, before, null, PLAIN_MESSAGE);
    expect(stored(world, id).startLocal).toBe('2027-01-04T10:00:00');
    expect(attendeeIds(stored(world, id))).toEqual([TAYLOR.id, JORDAN.id]);
  });

  test('moving onto the team layer plus a time move is refused with no audit', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { layer: 'team', teamId: TEAM1_ID, startLocal: '2027-01-04T11:00:00' });
    await expectRefused(res, world, before, null, PLAIN_MESSAGE);
    expect(stored(world, id).layer).toBe('personal');
    expect(stored(world, id).startLocal).toBe('2027-01-04T10:00:00');
  });

  test('moving onto the team layer is refused with no audit', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { layer: 'team', teamId: TEAM1_ID });
    await expectRefused(res, world, before, null);
    expect(stored(world, id).layer).toBe('personal');
    expect(stored(world, id).teamId).toBeNull();
  });
});

describe('guest PATCH of a team event', () => {
  async function teamWorld(): Promise<{ world: World; id: string }> {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Team sync',
      layer: 'team',
      teamId: TEAM1_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
    });
    transfer(world, id);
    return { world, id };
  }

  test('repeating the same team is allowed', async () => {
    const { world, id } = await teamWorld();
    const res = await patchGuest(world, id, { title: 'Team sync v2', layer: 'team', teamId: TEAM1_ID, attendeeIds: [JORDAN.id] });
    expect(res.status).toBe(200);
    expect(stored(world, id).teamId).toBe(TEAM1_ID);
    expect(stored(world, id).layer).toBe('team');
  });

  // Without a teamId in the body the merged team stays the stored one, so only the layer
  // check can refuse this patch. A plain personal event would fail validation first (the
  // server requires a teamId on the team layer), so the stored row keeps its teamId here.
  test('moving onto the team layer without a teamId is refused with no audit', async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Team sync',
      layer: 'team',
      teamId: TEAM1_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
    });
    transfer(world, id);
    stored(world, id).layer = 'personal';
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { layer: 'team' });
    await expectRefused(res, world, before, null, PLAIN_MESSAGE);
    expect(stored(world, id).layer).toBe('personal');
    expect(stored(world, id).teamId).toBe(TEAM1_ID);
  });

  // The guest attendee refusal runs before attendee existence, so an unknown person is 403.
  test('adding an unknown attendee to a single event is refused with no audit', async () => {
    const { world, id } = await singleWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { attendeeIds: [JORDAN.id, crypto.randomUUID()] });
    await expectRefused(res, world, before, null, PLAIN_MESSAGE);
    expect(attendeeIds(stored(world, id))).toEqual([TAYLOR.id, JORDAN.id]);
  });

  test('changing the team is refused with no audit', async () => {
    const { world, id } = await teamWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { layer: 'team', teamId: TEAM2_ID });
    await expectRefused(res, world, before, null);
    expect(stored(world, id).teamId).toBe(TEAM1_ID);
  });

  test('leaving the team layer is allowed', async () => {
    const { world, id } = await teamWorld();
    const res = await patchGuest(world, id, { layer: 'personal' });
    expect(res.status).toBe(200);
    expect(stored(world, id).layer).toBe('personal');
    expect(stored(world, id).teamId).toBeNull();
  });

  test('widening a private team event to default visibility is refused with no audit', async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Team sync',
      layer: 'team',
      teamId: TEAM1_ID,
      visibility: 'private',
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
    });
    transfer(world, id);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { title: 'Team sync v2', visibility: 'default' });
    await expectRefused(res, world, before, null);
    expect(stored(world, id).visibility).toBe('private');
    expect(stored(world, id).title).toBe('Team sync');
  });

  test('narrowing a default team event to private is allowed', async () => {
    const { world, id } = await teamWorld();
    const res = await patchGuest(world, id, { visibility: 'private' });
    expect(res.status).toBe(200);
    expect(stored(world, id).visibility).toBe('private');
    expect(stored(world, id).layer).toBe('team');
  });

  test('widening a private personal event to default visibility is allowed', async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Design review',
      visibility: 'private',
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
    });
    transfer(world, id);
    const res = await patchGuest(world, id, { visibility: 'default' });
    expect(res.status).toBe(200);
    expect(stored(world, id).visibility).toBe('default');
  });
});

describe('guest PATCH of a booked series by scope', () => {
  test('"all" with only a title change keeps the room and the attendees', async () => {
    const world = await guestWorld();
    const id = await createGuestBookedSeries(world);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { editScope: 'all', title: 'Platform weekly' });
    expect(res.status).toBe(200);
    const rec = stored(world, id);
    expect(rec.title).toBe('Platform weekly');
    expect(rec.roomId).toBe(ROOM_ID);
    expect(attendeeIds(rec)).toEqual([TAYLOR.id, JORDAN.id]);
    expect(blockedRows(world).length).toBe(before);
  });

  // The server wants no hold for a tombstone's instant, so an `all` rebuild books nothing new
  // for a cancelled occurrence and the tombstone keeps hiding it.
  test('"all" after a cancelled occurrence succeeds and the occurrence stays cancelled', async () => {
    const world = await guestWorld();
    const id = await createGuestBookedSeries(world);
    const cancel = await call(world.fetch, world.guest, 'DELETE', `/v1/calendar/events/${id}?editScope=this&instanceStart=${encodeURIComponent(K[2])}`);
    expect(cancel.status).toBe(204);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { editScope: 'all', title: 'Platform weekly' });
    expect(res.status).toBe(200);
    expect(stored(world, id).title).toBe('Platform weekly');
    expect(stored(world, id).roomId).toBe(ROOM_ID);
    const tombstone = [...world.store.calendar.events.values()].find((e) => e.seriesId === id && e.recurrenceInstanceStart === K[2]);
    expect(tombstone?.cancelledAt).not.toBeNull();
    expect(blockedRows(world).length).toBe(before);
  });

  test('"all" after a moved occurrence is refused with the rebooking message', async () => {
    const world = await guestWorld();
    const masterId = await createBooked(world, {
      title: 'Platform standup',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    const moved = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'this',
      instanceStart: K[1],
      startLocal: '2027-01-11T14:00:00',
    });
    expect(moved.status).toBe(200);
    transfer(world, masterId);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, masterId, { editScope: 'all', title: 'Platform weekly' });
    await expectRefused(res, world, before, ROOM_ID, REBOOKED_MESSAGE);
    expect(stored(world, masterId).title).toBe('Platform standup');
  });

  test('"all" after the room was removed from an occurrence is refused with the rebooking message', async () => {
    const world = await guestWorld();
    const masterId = await createBooked(world, {
      title: 'Platform standup',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    const stripped = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'this',
      instanceStart: K[1],
      roomId: null,
    });
    expect(stripped.status).toBe(200);
    transfer(world, masterId);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, masterId, { editScope: 'all', title: 'Platform weekly' });
    await expectRefused(res, world, before, ROOM_ID, REBOOKED_MESSAGE);
    expect(stored(world, masterId).title).toBe('Platform standup');
  });

  test('"all" that moves the series is refused as a room booking', async () => {
    const world = await guestWorld();
    const id = await createGuestBookedSeries(world);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { editScope: 'all', title: 'Platform weekly', startLocal: '2027-01-04T12:00:00' });
    await expectRefused(res, world, before, ROOM_ID);
    expect(stored(world, id).title).toBe('Platform standup');
    expect(stored(world, id).startLocal).toBe('2027-01-04T10:00:00');
  });

  test('"all" with a time move plus a new attendee is refused with no audit', async () => {
    const world = await guestWorld();
    const id = await createGuestBookedSeries(world);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, {
      editScope: 'all',
      title: 'Platform weekly',
      startLocal: '2027-01-04T12:00:00',
      attendeeIds: [JORDAN.id, MAYA.id],
    });
    await expectRefused(res, world, before, null, PLAIN_MESSAGE);
    expect(stored(world, id).title).toBe('Platform standup');
    expect(stored(world, id).startLocal).toBe('2027-01-04T10:00:00');
    expect(attendeeIds(stored(world, id))).toEqual([TAYLOR.id, JORDAN.id]);
  });

  test('"all" adding an unknown attendee is refused with no audit', async () => {
    const world = await guestWorld();
    const id = await createGuestBookedSeries(world);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, {
      editScope: 'all',
      title: 'Platform weekly',
      attendeeIds: [JORDAN.id, crypto.randomUUID()],
    });
    await expectRefused(res, world, before, null, PLAIN_MESSAGE);
    expect(attendeeIds(stored(world, id))).toEqual([TAYLOR.id, JORDAN.id]);
  });

  test('"all" removing the room is allowed', async () => {
    const world = await guestWorld();
    const id = await createGuestBookedSeries(world);
    const res = await patchGuest(world, id, { editScope: 'all', roomId: null });
    expect(res.status).toBe(200);
    expect(stored(world, id).roomId).toBeNull();
  });

  test('"this" with only a title change keeps the room on the exception', async () => {
    const world = await guestWorld();
    const id = await createGuestBookedSeries(world);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { editScope: 'this', instanceStart: K[1], title: 'Moved one' });
    expect(res.status).toBe(200);
    const exception = [...world.store.calendar.events.values()].find((e) => e.seriesId === id && e.recurrenceInstanceStart === K[1]);
    expect(exception?.roomId).toBe(ROOM_ID);
    expect(exception?.title).toBe('Moved one');
    expect(exception ? attendeeIds(exception) : []).toEqual([TAYLOR.id, JORDAN.id]);
    expect(blockedRows(world).length).toBe(before);
  });

  test('"this" that moves the occurrence is refused as a room booking and writes nothing', async () => {
    const world = await guestWorld();
    const id = await createGuestBookedSeries(world);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, {
      editScope: 'this',
      instanceStart: K[1],
      startLocal: '2027-01-12T15:00:00',
    });
    await expectRefused(res, world, before, ROOM_ID);
    const exceptions = [...world.store.calendar.events.values()].filter((e) => e.seriesId === id);
    expect(exceptions).toEqual([]);
    expect(stored(world, id).title).toBe('Platform standup');
  });

  test('an exception row keeps its room on a title edit and refuses a move', async () => {
    const world = await guestWorld();
    const masterId = await createBooked(world, {
      title: 'Platform standup',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    const moved = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'this',
      instanceStart: K[1],
      title: 'Moved one',
    });
    expect(moved.status).toBe(200);
    const exceptionId = ((await moved.json()) as { id: string }).id;
    transfer(world, masterId);

    const renamed = await patchGuest(world, exceptionId, { title: 'Moved again' });
    expect(renamed.status).toBe(200);
    expect(stored(world, exceptionId).roomId).toBe(ROOM_ID);
    expect(stored(world, exceptionId).title).toBe('Moved again');

    const before = blockedRows(world).length;
    const res = await patchGuest(world, exceptionId, { startLocal: '2027-01-12T15:00:00' });
    await expectRefused(res, world, before, ROOM_ID);
    expect(stored(world, exceptionId).startLocal).toBe('2027-01-11T10:00:00');
  });

  test('"following" with only a title change splits and keeps the room on the tail', async () => {
    const world = await guestWorld();
    const id = await createGuestBookedSeries(world);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { editScope: 'following', instanceStart: K[3], title: 'Platform sync' });
    expect(res.status).toBe(200);
    const tail = (await res.json()) as { id: string };
    expect(tail.id).not.toBe(id);
    expect(stored(world, tail.id).roomId).toBe(ROOM_ID);
    expect(stored(world, tail.id).title).toBe('Platform sync');
    expect(blockedRows(world).length).toBe(before);
  });

  // As with `all`, the tail wants no hold for a reparented tombstone's instant.
  test('"following" after a cancelled tail occurrence succeeds and it stays cancelled in the tail', async () => {
    const world = await guestWorld();
    const id = await createGuestBookedSeries(world);
    const cancel = await call(world.fetch, world.guest, 'DELETE', `/v1/calendar/events/${id}?editScope=this&instanceStart=${encodeURIComponent(K[4])}`);
    expect(cancel.status).toBe(204);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { editScope: 'following', instanceStart: K[3], title: 'Platform sync' });
    expect(res.status).toBe(200);
    const tail = (await res.json()) as { id: string };
    expect(stored(world, tail.id).title).toBe('Platform sync');
    expect(stored(world, tail.id).roomId).toBe(ROOM_ID);
    const tombstone = [...world.store.calendar.events.values()].find((e) => e.seriesId === tail.id && e.recurrenceInstanceStart === K[4]);
    expect(tombstone?.cancelledAt).not.toBeNull();
    expect(blockedRows(world).length).toBe(before);
  });

  test('"following" after a moved tail occurrence is refused with the rebooking message', async () => {
    const world = await guestWorld();
    const masterId = await createBooked(world, {
      title: 'Platform standup',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    const moved = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'this',
      instanceStart: K[4],
      startLocal: '2027-02-01T14:00:00',
    });
    expect(moved.status).toBe(200);
    transfer(world, masterId);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, masterId, { editScope: 'following', instanceStart: K[3], title: 'Platform sync' });
    await expectRefused(res, world, before, ROOM_ID, REBOOKED_MESSAGE);
    expect(stored(world, masterId).rrule).toBe('FREQ=WEEKLY;COUNT=6');
    expect(stored(world, masterId).title).toBe('Platform standup');
  });

  // The rebooking message fits only an edit that itself books nothing new: a time, rule or
  // room change on the same series is an ordinary blocked booking.
  test('"all" that moves the series after a moved occurrence gets the plain refusal', async () => {
    const world = await guestWorld();
    const masterId = await createBooked(world, {
      title: 'Platform standup',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    const moved = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'this',
      instanceStart: K[1],
      startLocal: '2027-01-11T14:00:00',
    });
    expect(moved.status).toBe(200);
    transfer(world, masterId);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, masterId, { editScope: 'all', title: 'Platform weekly', startLocal: '2027-01-04T12:00:00' });
    await expectRefused(res, world, before, ROOM_ID, PLAIN_MESSAGE);
    expect(stored(world, masterId).title).toBe('Platform standup');
  });

  test('"all" that extends the rule after a moved occurrence gets the plain refusal', async () => {
    const world = await guestWorld();
    const masterId = await createBooked(world, {
      title: 'Platform standup',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    const moved = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'this',
      instanceStart: K[1],
      startLocal: '2027-01-11T14:00:00',
    });
    expect(moved.status).toBe(200);
    transfer(world, masterId);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, masterId, { editScope: 'all', title: 'Platform weekly', rrule: 'FREQ=WEEKLY;COUNT=7' });
    await expectRefused(res, world, before, ROOM_ID, PLAIN_MESSAGE);
    expect(stored(world, masterId).rrule).toBe('FREQ=WEEKLY;COUNT=6');
  });

  test('"following" that moves the tail after a moved occurrence gets the plain refusal', async () => {
    const world = await guestWorld();
    const masterId = await createBooked(world, {
      title: 'Platform standup',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    const moved = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'this',
      instanceStart: K[4],
      startLocal: '2027-02-01T14:00:00',
    });
    expect(moved.status).toBe(200);
    transfer(world, masterId);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, masterId, {
      editScope: 'following',
      instanceStart: K[3],
      title: 'Platform sync',
      startLocal: '2027-01-25T13:00:00',
    });
    await expectRefused(res, world, before, ROOM_ID, PLAIN_MESSAGE);
    expect(stored(world, masterId).title).toBe('Platform standup');
  });

  test('"following" that sends a rule after a moved occurrence gets the plain refusal', async () => {
    const world = await guestWorld();
    const masterId = await createBooked(world, {
      title: 'Platform standup',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    const moved = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'this',
      instanceStart: K[4],
      startLocal: '2027-02-01T14:00:00',
    });
    expect(moved.status).toBe(200);
    transfer(world, masterId);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, masterId, {
      editScope: 'following',
      instanceStart: K[3],
      title: 'Platform sync',
      rrule: 'FREQ=WEEKLY;COUNT=3',
    });
    await expectRefused(res, world, before, ROOM_ID, PLAIN_MESSAGE);
    expect(stored(world, masterId).rrule).toBe('FREQ=WEEKLY;COUNT=6');
  });

  // The wanted slot is one the series already holds (another occurrence), so the guest slot
  // check passes and the ordinary clash check refuses it as a 409, like a member.
  test('"this" moving onto another occurrence of the series is a 409 clash, not a guest refusal', async () => {
    const world = await guestWorld();
    const id = await createGuestBookedSeries(world);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, {
      editScope: 'this',
      instanceStart: K[1],
      startLocal: '2027-01-18T10:00:00',
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('room_booking_conflict');
    expect(blockedRows(world).length).toBe(before);
    const exceptions = [...world.store.calendar.events.values()].filter((e) => e.seriesId === id);
    expect(exceptions).toEqual([]);
  });

  test('adding a room to an endless series is a room booking before the rule is parsed', async () => {
    for (const scope of ['all', 'following'] as const) {
      const world = await guestWorld();
      const id = await createBooked(world, {
        title: 'Platform standup',
        attendeeIds: [JORDAN.id],
        ...timed('2027-01-04T10:00:00'),
        rrule: 'FREQ=WEEKLY;COUNT=6',
      });
      transfer(world, id);
      const before = blockedRows(world).length;
      const body: Record<string, unknown> = { roomId: ROOM_ID, rrule: 'FREQ=WEEKLY' };
      if (scope === 'all') body.editScope = 'all';
      else { body.editScope = 'following'; body.instanceStart = K[3]; }
      const res = await patchGuest(world, id, body);
      await expectRefused(res, world, before, ROOM_ID);
      expect(stored(world, id).roomId).toBeNull();
      expect(stored(world, id).rrule).toBe('FREQ=WEEKLY;COUNT=6');
    }
  });

  test('adding a room with an endless rule to a single event is a room booking, not a 400', async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Design review',
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
    });
    transfer(world, id);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { roomId: ROOM_ID, rrule: 'FREQ=WEEKLY' });
    await expectRefused(res, world, before, ROOM_ID);
    expect(stored(world, id).roomId).toBeNull();
    expect(stored(world, id).rrule).toBeNull();
  });

  test('"following" that moves the tail is refused as a room booking', async () => {
    const world = await guestWorld();
    const id = await createGuestBookedSeries(world);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, {
      editScope: 'following',
      instanceStart: K[3],
      title: 'Platform sync',
      startLocal: '2027-01-25T13:00:00',
    });
    await expectRefused(res, world, before, ROOM_ID);
    expect(stored(world, id).rrule).toBe('FREQ=WEEKLY;COUNT=6');
    const series = [...world.store.calendar.events.values()].filter((e) => e.id === id || e.seriesId === id);
    expect(series.length).toBe(1);
  });
});

// For a readable id the server decides existence, visibility, organizer, cancellation and
// scope before the room baseline, so a patch naming a new room answers those first, unaudited.
describe('guest PATCH baseline ordering for a new room', () => {
  async function expectNoAudit(res: Response, world: World, before: number, status: number, code: string): Promise<void> {
    expect(res.status).toBe(status);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe(code);
    expect(blockedRows(world).length).toBe(before);
  }

  test('a missing event answers 404 with no audit', async () => {
    const world = await guestWorld();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, crypto.randomUUID(), { roomId: ROOM2_ID });
    await expectNoAudit(res, world, before, 404, 'not_found');
  });

  test("someone else's invisible event answers 404 with no audit", async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Design review',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
    });
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { roomId: ROOM2_ID });
    await expectNoAudit(res, world, before, 404, 'not_found');
  });

  test('an event the guest only attends answers 403 with no audit', async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Design review',
      roomId: ROOM_ID,
      attendeeIds: [TAYLOR.id],
      ...timed('2027-01-04T10:00:00'),
    });
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { roomId: ROOM2_ID });
    await expectNoAudit(res, world, before, 403, 'permission_denied');
  });

  test('an own cancelled event answers 409 conflict with no audit', async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Design review',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
    });
    transfer(world, id);
    const cancel = await call(world.fetch, world.guest, 'DELETE', `/v1/calendar/events/${id}`);
    expect(cancel.status).toBe(204);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { roomId: ROOM2_ID });
    await expectNoAudit(res, world, before, 409, 'conflict');
  });

  test('a live exception of a cancelled master answers 409 conflict with no audit', async () => {
    const world = await guestWorld();
    const masterId = await createBooked(world, {
      title: 'Platform standup',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    const renamed = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
      editScope: 'this',
      instanceStart: K[1],
      title: 'Moved one',
    });
    expect(renamed.status).toBe(200);
    const exceptionId = ((await renamed.json()) as { id: string }).id;
    transfer(world, masterId);
    stored(world, masterId).cancelledAt = world.store.nowIso();
    const before = blockedRows(world).length;
    const res = await patchGuest(world, exceptionId, { roomId: ROOM2_ID });
    await expectNoAudit(res, world, before, 409, 'conflict');
  });

  // A malformed scope value fails deserialization, so the raw guard answers 403 for the
  // rooms layer before any scope check, as the contract suite pins.
  test('a malformed editScope with the rooms layer answers 403 audited', async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Platform standup',
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    transfer(world, id);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { editScope: 7, layer: 'rooms' });
    await expectNoAudit(res, world, before + 1, 403, 'permission_denied');
    expect(blockedRows(world).at(-1)?.objectId).toBe('00000000-0000-0000-0000-000000000000');
  });

  test('a malformed editScope alone answers 400 with no audit', async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Platform standup',
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    transfer(world, id);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { editScope: 7 });
    await expectNoAudit(res, world, before, 400, 'invalid_request');
  });

  test('a single event with editScope answers 400 with no audit', async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Design review',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
    });
    transfer(world, id);
    const before = blockedRows(world).length;
    const res = await patchGuest(world, id, { roomId: ROOM2_ID, editScope: 'all' });
    await expectNoAudit(res, world, before, 400, 'invalid_request');
  });
});

describe('a member editing a booked event is unaffected', () => {
  test('moving a booked event is still allowed', async () => {
    const world = await guestWorld();
    const id = await createBooked(world, {
      title: 'Design review',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
    });
    const before = blockedRows(world).length;
    const res = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${id}`, { startLocal: '2027-01-04T11:00:00' });
    expect(res.status).toBe(200);
    expect(stored(world, id).startLocal).toBe('2027-01-04T11:00:00');
    expect(blockedRows(world).length).toBe(before);
  });

  // The cancelled occurrence wants no hold, so its slot may belong to another event and a
  // member's series edit succeeds over it, as the server rebuilds around the tombstone.
  test('editing a series whose cancelled slot another event holds succeeds', async () => {
    const world = await guestWorld();
    const masterId = await createBooked(world, {
      title: 'Platform standup',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    const cancel = await call(world.fetch, world.alex, 'DELETE', `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(K[2])}`);
    expect(cancel.status).toBe(204);
    const otherId = await createBooked(world, {
      title: 'Other booking',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-18T10:00:00'),
    });
    const before = blockedRows(world).length;
    const res = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${masterId}`, { editScope: 'all', title: 'Platform weekly' });
    expect(res.status).toBe(200);
    expect(stored(world, masterId).title).toBe('Platform weekly');
    expect(stored(world, masterId).roomId).toBe(ROOM_ID);
    const tombstone = [...world.store.calendar.events.values()].find((e) => e.seriesId === masterId && e.recurrenceInstanceStart === K[2]);
    expect(tombstone?.cancelledAt).not.toBeNull();
    expect(stored(world, otherId).title).toBe('Other booking');
    expect(stored(world, otherId).roomId).toBe(ROOM_ID);
    expect(blockedRows(world).length).toBe(before);
  });

  // Saving a later occurrence for "all events" with a new time must keep the series start:
  // the scoped patch shifts the form start back onto the master's date, so every occurrence
  // stays and the count is unchanged.
  test('saving the fifth occurrence with a new time for "all" keeps every occurrence', async () => {
    const world = await guestWorld();
    const masterId = await createBooked(world, {
      title: 'Platform standup',
      roomId: ROOM_ID,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=6',
    });
    const masterRes = await call(world.fetch, world.alex, 'GET', `/v1/calendar/events/${masterId}`);
    expect(masterRes.status).toBe(200);
    const master = (await masterRes.json()) as EventResponse;
    const scoped = scopedPatchRequest({
      body: { title: 'Platform standup', layer: 'personal', roomId: ROOM_ID, attendeeIds: [JORDAN.id], teamId: null, isAllDay: false, startLocal: '2027-02-01T12:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 90 },
      row: { id: masterId, seriesId: null, rrule: master.rrule, recurrenceInstanceStart: K[4] },
      scope: 'all',
      rule: null,
      ruleChanged: false,
      master,
      startTouched: true,
      occurrenceStart: { kind: 'timed', startLocal: '2027-02-01T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 },
    });
    expect(scoped?.body).toMatchObject({ editScope: 'all', startLocal: '2027-01-04T12:00:00', durationMinutes: 90 });
    const res = await call(world.fetch, world.alex, 'PATCH', `/v1/calendar/events/${scoped!.id}`, scoped!.body);
    expect(res.status).toBe(200);
    expect(stored(world, masterId).startLocal).toBe('2027-01-04T12:00:00');
    const list = await call(world.fetch, world.alex, 'GET', '/v1/calendar/events?fromAt=2027-01-01T00:00:00.000Z&toAt=2027-03-01T00:00:00.000Z');
    expect(list.status).toBe(200);
    const rows = ((await list.json()) as { data: { title: string; startAt: string; recurrenceInstanceStart: string | null }[] }).data
      .filter((r) => r.title === 'Platform standup');
    expect(rows).toHaveLength(6);
    expect(Math.min(...rows.map((r) => Date.parse(r.startAt)))).toBe(Date.parse('2027-01-04T05:00:00.000Z'));
  });
});
