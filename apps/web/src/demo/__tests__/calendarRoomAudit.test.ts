// Room audit rows on the demo door match the server: a room media or room booking row names the room
// a `meeting_room` (never `room`), and a guest's blocked booking records the room the body names, or
// no object (the nil UUID, read as null) when the body names none a parser accepts.
import { describe, expect, test } from 'bun:test';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

type Fetch = ReturnType<typeof createDemoFetchWithStore>;
type Fixtures = ReturnType<DemoStore['contractFixtures']>;
type AuditRow = { action: string; objectType: string | null; objectId: string | null };

const TIMED = { isAllDay: false, startLocal: '2026-12-15T09:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 };

async function login(fetch: Fetch, email: string, password: string): Promise<string> {
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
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

function signature(kind: string): number[] {
  if (kind === 'image/jpeg') return [0xff, 0xd8, 0xff, 0xe0];
  return [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
}

let uploadN = 0;

/** Uploads `kind` bytes through the demo blob flow, so attach has a ready blob of its own. */
async function upload(fetch: Fetch, who: string, kind: string): Promise<string> {
  const bytes = new Uint8Array(2048);
  bytes.set(signature(kind));
  bytes.set(new TextEncoder().encode(`tail ${++uploadN} ${crypto.randomUUID()}`).subarray(0, 32), signature(kind).length);
  const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  const created = (await (
    await call(fetch, who, 'POST', '/v1/blobs', { filename: 'room.png', contentType: kind, sizeBytes: bytes.length, sha256 })
  ).json()) as { blob: { id: string }; upload: { url: string; headers: { name: string; value: string }[] } };
  const headers: Record<string, string> = {};
  for (const h of created.upload.headers) headers[h.name] = h.value;
  expect((await fetch(created.upload.url, { method: 'PUT', headers, body: bytes })).status).toBe(200);
  expect((await call(fetch, who, 'POST', `/v1/blobs/${created.blob.id}/complete`)).status).toBe(200);
  return created.blob.id;
}

async function createRoom(fetch: Fetch, cookie: string): Promise<{ id: string }> {
  const res = await call(fetch, cookie, 'POST', '/v1/calendar/rooms', { name: `Huddle ${crypto.randomUUID().slice(-8)}`, capacity: 6 });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

function rowsOf(rows: AuditRow[], action: string): AuditRow[] {
  return rows.filter((row) => row.action === action);
}

describe('room media audit rows name the room a meeting_room', () => {
  test('add, reorder and remove each write one meeting_room row with the room id', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const fx: Fixtures = store.contractFixtures();
    const orgId = await fx.createOrg();
    const admin = await fx.createUser({ orgId, role: 'admin' });
    const cookie = await login(fetch, admin.email, admin.password);
    const room = await createRoom(fetch, cookie);

    const blobId = await upload(fetch, cookie, 'image/png');
    expect((await call(fetch, cookie, 'POST', `/v1/calendar/rooms/${room.id}/media`, { blobId })).status).toBe(201);
    const page = (await (
      await call(fetch, cookie, 'GET', `/v1/calendar/rooms/${room.id}/media`)
    ).json()) as { data: { id: string }[] };
    const ids = page.data.map((item) => item.id);
    expect(ids).toHaveLength(1);
    expect((await call(fetch, cookie, 'POST', `/v1/calendar/rooms/${room.id}/media/reorder`, { mediaIds: ids })).status).toBe(200);
    expect((await call(fetch, cookie, 'DELETE', `/v1/calendar/rooms/${room.id}/media/${ids[0]}`)).status).toBe(204);

    const rows = (await fx.auditRows(orgId)).filter((row) => row.action.startsWith('calendar.room_media_'));
    expect(rows).toEqual([
      { action: 'calendar.room_media_added', objectType: 'meeting_room', objectId: room.id },
      { action: 'calendar.room_media_reordered', objectType: 'meeting_room', objectId: room.id },
      { action: 'calendar.room_media_removed', objectType: 'meeting_room', objectId: room.id },
    ]);
  });
});

describe('a guest booking a room records the room the body names', () => {
  test('a valid roomId names the room; anything else records no object', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const fx: Fixtures = store.contractFixtures();
    const orgId = await fx.createOrg();
    const admin = await fx.createUser({ orgId, role: 'admin' });
    const guest = await fx.createUser({ orgId, role: 'guest' });
    const adminCookie = await login(fetch, admin.email, admin.password);
    const guestCookie = await login(fetch, guest.email, guest.password);
    const room = await createRoom(fetch, adminCookie);

    const blocked: Record<string, unknown>[] = [
      { title: 'Partner sync', roomId: room.id, ...TIMED },
      { title: 'Partner sync', roomId: 'not-a-uuid', ...TIMED },
      { title: 'Partner sync', layer: 'rooms', ...TIMED },
    ];
    for (const body of blocked) {
      const res = await call(fetch, guestCookie, 'POST', '/v1/calendar/events', body);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('permission_denied');
    }

    const rows = rowsOf(await fx.auditRows(orgId), 'calendar.room_booking_blocked');
    expect(rows).toHaveLength(3);
    expect(rows[0].objectType).toBe('meeting_room');
    expect(rows[0].objectId).toBe(room.id);
    for (const row of rows.slice(1)) {
      expect(row.objectType).toBe('meeting_room');
      expect(row.objectId).toBeNull();
    }
  });

  test('a room booking conflict also names the room a meeting_room', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const fx: Fixtures = store.contractFixtures();
    const orgId = await fx.createOrg();
    const admin = await fx.createUser({ orgId, role: 'admin' });
    const cookie = await login(fetch, admin.email, admin.password);
    const room = await createRoom(fetch, cookie);
    const body = { title: 'Standup', roomId: room.id, ...TIMED };
    expect((await call(fetch, cookie, 'POST', '/v1/calendar/events', body)).status).toBe(201);
    expect((await call(fetch, cookie, 'POST', '/v1/calendar/events', body)).status).toBe(409);

    const rows = rowsOf(await fx.auditRows(orgId), 'calendar.room_booking_conflict');
    expect(rows).toEqual([{ action: 'calendar.room_booking_conflict', objectType: 'meeting_room', objectId: room.id }]);
  });
});

describe('room lifecycle audit rows name the room a meeting_room', () => {
  test('create, update, archive and unarchive each write one meeting_room row', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const fx: Fixtures = store.contractFixtures();
    const orgId = await fx.createOrg();
    const admin = await fx.createUser({ orgId, role: 'admin' });
    const cookie = await login(fetch, admin.email, admin.password);
    const room = await createRoom(fetch, cookie);

    expect((await call(fetch, cookie, 'PATCH', `/v1/calendar/rooms/${room.id}`, { capacity: 10 })).status).toBe(200);
    expect((await call(fetch, cookie, 'POST', `/v1/calendar/rooms/${room.id}/archive`)).status).toBe(200);
    expect((await call(fetch, cookie, 'POST', `/v1/calendar/rooms/${room.id}/unarchive`)).status).toBe(200);

    const rows = (await fx.auditRows(orgId)).filter((row) => row.objectId === room.id);
    expect(rows).toEqual([
      { action: 'calendar.room_created', objectType: 'meeting_room', objectId: room.id },
      { action: 'calendar.room_updated', objectType: 'meeting_room', objectId: room.id },
      { action: 'calendar.room_archived', objectType: 'meeting_room', objectId: room.id },
      { action: 'calendar.room_unarchived', objectType: 'meeting_room', objectId: room.id },
    ]);
  });
});
