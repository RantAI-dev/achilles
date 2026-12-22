// Idempotent creates on the demo door: a repeated Idempotency-Key with the same canonical body
// replays the first resource (201, nothing written twice); the same key with another body
// conflicts (409); a refused attempt never burns its key; keys scope by org, actor and endpoint
// and expire after the TTL.
import { describe, expect, test } from 'bun:test';
import { IDEMPOTENCY_TTL_MS } from '../idempotencyStore';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

interface Person {
  userId: string;
  orgId: string;
  cookie: string;
}

type FetchFn = ReturnType<typeof createDemoFetchWithStore>;

async function makePerson(store: DemoStore, orgId: string, role: string): Promise<Person> {
  const user = await store.contractFixtures().createUser({ orgId, role });
  const token = `tok-${user.userId}`;
  store.createSession(token, user.userId, orgId);
  return { userId: user.userId, orgId, cookie: `achilles_session=${token}` };
}

async function setup() {
  const store = new DemoStore();
  const fetchFn = createDemoFetchWithStore(store, { browserSession: false });
  const orgId = await store.contractFixtures().createOrg();
  const otherOrgId = await store.contractFixtures().createOrg();
  return {
    store,
    fetchFn,
    orgId,
    otherOrgId,
    owner: await makePerson(store, orgId, 'owner'),
    admin: await makePerson(store, orgId, 'admin'),
    member: await makePerson(store, orgId, 'member'),
    guest: await makePerson(store, orgId, 'guest'),
    outsider: await makePerson(store, otherOrgId, 'owner'),
  };
}

function post(fetchFn: FetchFn, who: Person, path: string, body: unknown, key?: string): Promise<Response> {
  return fetchFn(path, {
    method: 'POST',
    headers: {
      cookie: who.cookie,
      'content-type': 'application/json',
      ...(key !== undefined ? { 'Idempotency-Key': key } : {}),
    },
    body: JSON.stringify(body),
  });
}

function del(fetchFn: FetchFn, who: Person, path: string): Promise<Response> {
  return fetchFn(path, { method: 'DELETE', headers: { cookie: who.cookie } });
}

interface ErrorBody {
  error: {
    code: string;
    message: string;
    errors?: { field: string; code: string; message: string }[];
  };
}

async function errorOf(res: Response): Promise<ErrorBody> {
  return (await res.json()) as ErrorBody;
}

function eventBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'Idempotent sync',
    description: 'Weekly',
    location: '',
    layer: 'personal',
    attendeeIds: [],
    isAllDay: false,
    startLocal: '2026-12-14T03:00:00',
    timeZone: 'Asia/Jakarta',
    durationMinutes: 60,
    ...over,
  };
}

function teamBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    handle: 'platform',
    name: 'Platform',
    description: '',
    autoSpace: false,
    ...over,
  };
}

function seedRoom(store: DemoStore, orgId: string): string {
  const id = '0193b2c4-0000-7000-8000-0000000000aa';
  store.calendar.rooms.set(id, {
    id,
    orgId,
    name: 'Room A',
    floor: '3F',
    capacity: 8,
    equipment: [],
    color: 'blue',
    isApprovalRequired: false,
    notes: '',
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  return id;
}

function deactivate(store: DemoStore, who: Person): void {
  const membership = store.findMembership(who.orgId, who.userId);
  expect(membership).toBeDefined();
  membership!.deactivatedAt = store.nowIso();
}

describe('demo calendar event create with Idempotency-Key', () => {
  test('replays the first event for the same key and canonical body, writing nothing twice', async () => {
    const { store, fetchFn, owner, member, admin } = await setup();
    const first = await post(
      fetchFn, owner, '/v1/calendar/events',
      eventBody({ description: 'Weekly ', attendeeIds: [member.userId, admin.userId] }),
      'evt-key-1'
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { id: string };

    // Reordered attendees, the organizer among them, upper-case ids, untrimmed description:
    // the canonical body is the same, so this replays instead of booking again.
    const replay = await post(
      fetchFn, owner, '/v1/calendar/events',
      eventBody({
        description: 'Weekly',
        attendeeIds: [admin.userId.toUpperCase(), owner.userId, member.userId.toUpperCase()],
      }),
      'evt-key-1'
    );
    expect(replay.status).toBe(201);
    expect(((await replay.json()) as { id: string }).id).toBe(firstBody.id);

    const mine = [...store.calendar.events.values()].filter((e) => e.title === 'Idempotent sync');
    expect(mine.map((e) => e.id)).toEqual([firstBody.id]);
    expect(mine[0].attendees.map((a) => a.userId).sort()).toEqual(
      [owner.userId, member.userId, admin.userId].sort()
    );
    const audits = store.auditLogs.filter((a) => a.action === 'calendar.event_created' && a.objectId === firstBody.id);
    expect(audits).toHaveLength(1);
  });

  test('the same key with a different body is a 409 conflict and creates nothing', async () => {
    const { store, fetchFn, owner } = await setup();
    const first = await post(fetchFn, owner, '/v1/calendar/events', eventBody(), 'evt-key-2');
    expect(first.status).toBe(201);

    const other = await post(
      fetchFn, owner, '/v1/calendar/events', eventBody({ title: 'Another meeting' }), 'evt-key-2'
    );
    expect(other.status).toBe(409);
    const body = await errorOf(other);
    expect(body.error.code).toBe('conflict');
    expect(body.error.message).toBe('Idempotency-Key was already used for a different request.');
    expect([...store.calendar.events.values()].some((e) => e.title === 'Another meeting')).toBe(false);
  });

  test('keys scope by actor, organization and endpoint', async () => {
    const { store, fetchFn, owner, member, outsider } = await setup();
    const first = await post(fetchFn, owner, '/v1/calendar/events', eventBody(), 'shared-key');
    expect(first.status).toBe(201);
    const firstId = ((await first.json()) as { id: string }).id;

    // Another actor in the same org gets an independent create under the same key.
    const otherActor = await post(fetchFn, member, '/v1/calendar/events', eventBody(), 'shared-key');
    expect(otherActor.status).toBe(201);
    expect(((await otherActor.json()) as { id: string }).id).not.toBe(firstId);

    // Another organization likewise.
    const otherOrg = await post(fetchFn, outsider, '/v1/calendar/events', eventBody(), 'shared-key');
    expect(otherOrg.status).toBe(201);
    expect(((await otherOrg.json()) as { id: string }).id).not.toBe(firstId);

    // The team endpoint is a different scope: the same key there is untouched.
    const team = await post(
      fetchFn, owner, '/v1/teams',
      teamBody({ leadId: owner.userId, memberIds: [] }),
      'shared-key'
    );
    expect(team.status).toBe(201);
    expect([...store.calendar.events.values()].filter((e) => e.title === 'Idempotent sync')).toHaveLength(3);
  });

  test('a replay still returns the event after its room is archived or an attendee deactivated', async () => {
    const { store, fetchFn, orgId, owner, member } = await setup();
    const roomId = seedRoom(store, orgId);
    const body = eventBody({ layer: 'rooms', roomId, attendeeIds: [member.userId] });

    const first = await post(fetchFn, owner, '/v1/calendar/events', body, 'room-key');
    expect(first.status).toBe(201);
    const firstId = ((await first.json()) as { id: string }).id;

    const room = store.calendar.rooms.get(roomId)!;
    room.archivedAt = store.nowIso();
    deactivate(store, member);

    const replay = await post(fetchFn, owner, '/v1/calendar/events', body, 'room-key');
    expect(replay.status).toBe(201);
    expect(((await replay.json()) as { id: string }).id).toBe(firstId);
    expect([...store.calendar.events.values()].filter((e) => e.roomId === roomId)).toHaveLength(1);
  });

  test('a validation error or a room clash does not burn the key', async () => {
    const { store, fetchFn, orgId, owner } = await setup();
    const roomId = seedRoom(store, orgId);

    const invalid = await post(fetchFn, owner, '/v1/calendar/events', eventBody({ title: '   ' }), 'retry-key');
    expect(invalid.status).toBe(400);

    const booked = await post(
      fetchFn, owner, '/v1/calendar/events',
      eventBody({ layer: 'rooms', roomId, title: 'First booking' }),
      'first-key'
    );
    expect(booked.status).toBe(201);

    const clashed = await post(
      fetchFn, owner, '/v1/calendar/events',
      eventBody({ layer: 'rooms', roomId, title: 'Clashing booking' }),
      'retry-key'
    );
    expect(clashed.status).toBe(409);
    expect((await errorOf(clashed)).error.code).toBe('room_booking_conflict');

    // The same key still works once the body is fixed and the slot is free.
    const fixed = await post(
      fetchFn, owner, '/v1/calendar/events',
      eventBody({ layer: 'rooms', roomId, title: 'Clashing booking', startLocal: '2026-12-14T05:00:00' }),
      'retry-key'
    );
    expect(fixed.status).toBe(201);
  });

  test('malformed keys are a 400 field error, and the guest room guard still answers first', async () => {
    const { store, fetchFn, orgId, owner, guest } = await setup();
    const roomId = seedRoom(store, orgId);
    for (const bad of ['', 'sys.x', 'x'.repeat(129), 'bad key!', 'a,b']) {
      const res = await post(fetchFn, owner, '/v1/calendar/events', eventBody(), bad);
      expect(res.status).toBe(400);
      const body = await errorOf(res);
      expect(body.error.code).toBe('invalid_request');
      expect(body.error.errors?.map((e) => e.field)).toContain('Idempotency-Key');
    }
    expect([...store.calendar.events.values()].some((e) => e.title === 'Idempotent sync')).toBe(false);

    // A 128-character key is the longest valid one.
    const longest = await post(fetchFn, owner, '/v1/calendar/events', eventBody(), 'k'.repeat(128));
    expect(longest.status).toBe(201);

    const guestRoom = await post(
      fetchFn, guest, '/v1/calendar/events',
      eventBody({ layer: 'rooms', roomId }),
      'sys.x'
    );
    expect(guestRoom.status).toBe(403);
    expect((await errorOf(guestRoom)).error.code).toBe('permission_denied');
  });

  test('an expired key may be reused for a fresh event', async () => {
    const { store, fetchFn, owner } = await setup();
    let now = Date.now();
    store.nowMs = () => now;

    const first = await post(fetchFn, owner, '/v1/calendar/events', eventBody(), 'ttl-key');
    expect(first.status).toBe(201);
    const firstId = ((await first.json()) as { id: string }).id;

    now += IDEMPOTENCY_TTL_MS - 1;
    const replay = await post(fetchFn, owner, '/v1/calendar/events', eventBody(), 'ttl-key');
    expect(replay.status).toBe(201);
    expect(((await replay.json()) as { id: string }).id).toBe(firstId);

    now += 1;
    const fresh = await post(fetchFn, owner, '/v1/calendar/events', eventBody(), 'ttl-key');
    expect(fresh.status).toBe(201);
    expect(((await fresh.json()) as { id: string }).id).not.toBe(firstId);
    expect([...store.calendar.events.values()].filter((e) => e.title === 'Idempotent sync')).toHaveLength(2);
  });

  test('a malformed rrule is refused before references are judged, even under a completed key', async () => {
    const { store, fetchFn, owner, member } = await setup();
    const first = await post(
      fetchFn, owner, '/v1/calendar/events',
      eventBody({ attendeeIds: [member.userId] }),
      'rrule-key'
    );
    expect(first.status).toBe(201);
    deactivate(store, member);

    // The attendee is deactivated now, but the 400 pass runs before any lookup: the malformed
    // rule answers 400, never a replay and never the stale-reference error.
    const malformed = await post(
      fetchFn, owner, '/v1/calendar/events',
      eventBody({ attendeeIds: [member.userId], rrule: 'FREQ=HOURLY' }),
      'rrule-key'
    );
    expect(malformed.status).toBe(400);
    const body = await errorOf(malformed);
    expect(body.error.errors?.map((e) => e.field)).toContain('/rrule');

    const replay = await post(
      fetchFn, owner, '/v1/calendar/events',
      eventBody({ attendeeIds: [member.userId] }),
      'rrule-key'
    );
    expect(replay.status).toBe(201);
  });
});

describe('demo team create with Idempotency-Key', () => {
  test('replays the first team for reordered members, writing no second team, member, Space or audit', async () => {
    const { store, fetchFn, owner, member, admin } = await setup();
    const body = teamBody({
      leadId: owner.userId,
      memberIds: [member.userId, admin.userId],
      autoSpace: true,
    });
    const first = await post(fetchFn, owner, '/v1/teams', body, 'team-key-1');
    expect(first.status).toBe(201);
    const firstId = ((await first.json()) as { id: string }).id;

    const replay = await post(
      fetchFn, owner, '/v1/teams',
      teamBody({
        leadId: owner.userId,
        memberIds: [admin.userId, owner.userId, member.userId],
        autoSpace: true,
      }),
      'team-key-1'
    );
    expect(replay.status).toBe(201);
    expect(((await replay.json()) as { id: string }).id).toBe(firstId);

    expect([...store.teams.values()].filter((t) => t.handle === 'platform')).toHaveLength(1);
    expect(store.teamMembers.filter((tm) => tm.teamId === firstId)).toHaveLength(3);
    expect([...store.workspace.spaces.values()].filter((s) => s.teamId === firstId)).toHaveLength(1);
    expect(store.auditLogs.filter((a) => a.action === 'team.created' && a.objectId === firstId)).toHaveLength(1);
  });

  test('the same key with a different body is a 409 conflict', async () => {
    const { store, fetchFn, owner } = await setup();
    const first = await post(
      fetchFn, owner, '/v1/teams', teamBody({ leadId: owner.userId, memberIds: [] }), 'team-key-2'
    );
    expect(first.status).toBe(201);

    const other = await post(
      fetchFn, owner, '/v1/teams',
      teamBody({ leadId: owner.userId, memberIds: [], name: 'Other' }),
      'team-key-2'
    );
    expect(other.status).toBe(409);
    const body = await errorOf(other);
    expect(body.error.code).toBe('conflict');
    expect(body.error.message).toBe('Idempotency-Key was already used for a different request.');
    expect([...store.teams.values()].some((t) => t.name === 'Other')).toBe(false);
  });

  test('keys scope by actor and organization', async () => {
    const { store, fetchFn, owner, admin, outsider } = await setup();
    const first = await post(
      fetchFn, owner, '/v1/teams', teamBody({ leadId: owner.userId, memberIds: [] }), 'scoped-key'
    );
    expect(first.status).toBe(201);
    const firstId = ((await first.json()) as { id: string }).id;

    const otherActor = await post(
      fetchFn, admin, '/v1/teams',
      teamBody({ handle: 'second', leadId: admin.userId, memberIds: [] }),
      'scoped-key'
    );
    expect(otherActor.status).toBe(201);
    expect(((await otherActor.json()) as { id: string }).id).not.toBe(firstId);

    const otherOrg = await post(
      fetchFn, outsider, '/v1/teams',
      teamBody({ leadId: outsider.userId, memberIds: [] }),
      'scoped-key'
    );
    expect(otherOrg.status).toBe(201);
    expect(((await otherOrg.json()) as { id: string }).id).not.toBe(firstId);
  });

  test('a replay still returns the team after its lead is deactivated', async () => {
    const { store, fetchFn, owner, member } = await setup();
    const body = teamBody({ leadId: member.userId, memberIds: [] });
    const first = await post(fetchFn, owner, '/v1/teams', body, 'lead-key');
    expect(first.status).toBe(201);
    const firstId = ((await first.json()) as { id: string }).id;

    deactivate(store, member);

    const replay = await post(fetchFn, owner, '/v1/teams', body, 'lead-key');
    expect(replay.status).toBe(201);
    expect(((await replay.json()) as { id: string }).id).toBe(firstId);
    expect([...store.teams.values()].filter((t) => t.handle === 'platform')).toHaveLength(1);
  });

  test('after the team is deleted, a matching replay is 404 and a mismatched one is 409', async () => {
    const { store, fetchFn, owner } = await setup();
    const body = teamBody({ leadId: owner.userId, memberIds: [] });
    const first = await post(fetchFn, owner, '/v1/teams', body, 'gone-key');
    expect(first.status).toBe(201);
    const firstId = ((await first.json()) as { id: string }).id;

    const removed = await del(fetchFn, owner, `/v1/teams/${firstId}`);
    expect(removed.status).toBe(204);
    expect(store.teams.has(firstId)).toBe(false);

    const replay = await post(fetchFn, owner, '/v1/teams', body, 'gone-key');
    expect(replay.status).toBe(404);
    expect((await errorOf(replay)).error.code).toBe('not_found');

    const mismatched = await post(
      fetchFn, owner, '/v1/teams', teamBody({ leadId: owner.userId, memberIds: [], name: 'Changed' }), 'gone-key'
    );
    expect(mismatched.status).toBe(409);
    expect((await errorOf(mismatched)).error.code).toBe('conflict');
  });

  test('a handle conflict or a refused body does not burn the key', async () => {
    const { fetchFn, owner, member, guest } = await setup();
    const seeded = await post(
      fetchFn, owner, '/v1/teams', teamBody({ leadId: owner.userId, memberIds: [] })
    );
    expect(seeded.status).toBe(201);

    const taken = await post(
      fetchFn, owner, '/v1/teams', teamBody({ leadId: owner.userId, memberIds: [] }), 'handle-key'
    );
    expect(taken.status).toBe(409);
    expect((await errorOf(taken)).error.code).toBe('conflict');

    const retried = await post(
      fetchFn, owner, '/v1/teams',
      teamBody({ handle: 'platform-two', leadId: owner.userId, memberIds: [] }),
      'handle-key'
    );
    expect(retried.status).toBe(201);

    const ineligible = await post(
      fetchFn, owner, '/v1/teams',
      teamBody({ handle: 'third', leadId: owner.userId, memberIds: [guest.userId] }),
      'eligibility-key'
    );
    expect(ineligible.status).toBe(400);

    const fixed = await post(
      fetchFn, owner, '/v1/teams',
      teamBody({ handle: 'third', leadId: owner.userId, memberIds: [member.userId] }),
      'eligibility-key'
    );
    expect(fixed.status).toBe(201);
  });

  test('a malformed key is a 400 field error for admins, but 403 still comes first for others', async () => {
    const { fetchFn, owner, member, guest } = await setup();
    const body = teamBody({ leadId: owner.userId, memberIds: [] });

    const malformed = await post(fetchFn, owner, '/v1/teams', body, 'sys.x');
    expect(malformed.status).toBe(400);
    const malformedBody = await errorOf(malformed);
    expect(malformedBody.error.code).toBe('invalid_request');
    expect(malformedBody.error.errors?.map((e) => e.field)).toContain('Idempotency-Key');

    const memberRes = await post(fetchFn, member, '/v1/teams', body, 'sys.x');
    expect(memberRes.status).toBe(403);
    expect((await errorOf(memberRes)).error.code).toBe('permission_denied');

    const guestRes = await post(fetchFn, guest, '/v1/teams', body, 'sys.x');
    expect(guestRes.status).toBe(403);
    expect((await errorOf(guestRes)).error.code).toBe('permission_denied');
  });

});
