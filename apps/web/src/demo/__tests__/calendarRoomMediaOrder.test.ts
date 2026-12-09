// Attach error order in handleAttachRoomMedia must match the server: the owner-checked blob lookup
// in the handler, then the service's archived, limit, type and size, duplicate order.
import { describe, expect, test } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const CHRIS = usersFixture.find((u) => u.email === 'chris@rantai.test')!;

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

function signature(kind: string): number[] {
  if (kind === 'image/png') return [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (kind === 'image/jpeg') return [0xff, 0xd8, 0xff, 0xe0];
  return [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a];
}

let uploadN = 0;

/** Uploads `kind` bytes declared as `contentType` through the blob flow as `who`. */
async function upload(fetch: Fetch, who: string, kind: string, contentType: string): Promise<string> {
  const bytes = new Uint8Array(2048);
  bytes.set(signature(kind));
  bytes.set(new TextEncoder().encode(`tail ${++uploadN} ${crypto.randomUUID()}`).subarray(0, 32), signature(kind).length);
  const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  const created = (await (
    await call(fetch, who, 'POST', '/v1/blobs', { filename: 'room.png', contentType, sizeBytes: bytes.length, sha256 })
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

async function attach(fetch: Fetch, cookie: string, roomId: string, blobId: string): Promise<Response> {
  return call(fetch, cookie, 'POST', `/v1/calendar/rooms/${roomId}/media`, { blobId });
}

describe('room media attach error order on the demo store', () => {
  test('an archived room plus another user\'s blob answers not_found', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const chris = await login(fetch, CHRIS.email);
    const room = await createRoom(fetch, alex);
    expect((await call(fetch, alex, 'POST', `/v1/calendar/rooms/${room.id}/archive`)).status).toBe(200);

    const foreignBlob = await upload(fetch, chris, 'image/jpeg', 'image/jpeg');
    const res = await attach(fetch, alex, room.id, foreignBlob);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('not_found');
  });

  test('a full room plus a PDF blob answers room_media_limit_reached', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const room = await createRoom(fetch, alex);
    for (let i = 0; i < 10; i++) {
      const blobId = await upload(fetch, alex, 'image/png', 'image/png');
      expect((await attach(fetch, alex, room.id, blobId)).status).toBe(201);
    }

    const pdfBlob = await upload(fetch, alex, 'application/pdf', 'image/png');
    const res = await attach(fetch, alex, room.id, pdfBlob);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('room_media_limit_reached');
  });
});

describe('room media body checks run before the room lookup on the demo store', () => {
  async function codeOf(res: Response): Promise<string> {
    return ((await res.json()) as { error: { code: string } }).error.code;
  }

  test('attach and reorder with a bad body on a room that does not exist answer invalid_request', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const missingRoom = crypto.randomUUID();

    const attachRes = await call(fetch, alex, 'POST', `/v1/calendar/rooms/${missingRoom}/media`, { blobId: 'not-a-uuid' });
    expect(attachRes.status).toBe(400);
    expect(await codeOf(attachRes)).toBe('invalid_request');

    const reorderRes = await call(fetch, alex, 'POST', `/v1/calendar/rooms/${missingRoom}/media/reorder`, { mediaIds: 'nope' });
    expect(reorderRes.status).toBe(400);
    expect(await codeOf(reorderRes)).toBe('invalid_request');
  });

  test('a valid body on a room that does not exist still answers not_found', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const alex = await login(fetch, ALEX.email);
    const missingRoom = crypto.randomUUID();
    const blobId = await upload(fetch, alex, 'image/png', 'image/png');

    const attachRes = await attach(fetch, alex, missingRoom, blobId);
    expect(attachRes.status).toBe(404);
    expect(await codeOf(attachRes)).toBe('not_found');

    const reorderRes = await call(fetch, alex, 'POST', `/v1/calendar/rooms/${missingRoom}/media/reorder`, { mediaIds: [] });
    expect(reorderRes.status).toBe(404);
    expect(await codeOf(reorderRes)).toBe('not_found');
  });
});
