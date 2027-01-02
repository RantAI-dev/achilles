// Trash and storage on the demo door, past what the both-doors contract suites can see: the
// `asset_purged` audit metadata's `freedBytes` (assets/purge.rs counts the drop in
// active+trashed bytes), the 500-per-call Empty Trash cap, and the 2^53-1 limit clamp.
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';
import type { AssetRecord } from '../workspaceStore';

const ORG = orgFixture.id;
const ALEX_ID = usersFixture.find((u) => u.email === 'alex@rantai.test')!.id;

function demo(): { store: DemoStore; fetch: ReturnType<typeof createDemoFetchWithStore> } {
  const store = new DemoStore();
  return { store, fetch: createDemoFetchWithStore(store) };
}

type Fetch = ReturnType<typeof demo>['fetch'];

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

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const pdfBytes = (): Uint8Array => new TextEncoder().encode('%PDF-1.7 trash parity bytes\n');

/** Uploads bytes and attaches them in the caller's My Drive; returns the file asset. */
async function attachedFile(fetch: Fetch, cookie: string, bytes: Uint8Array): Promise<{ id: string }> {
  const created = await call(fetch, cookie, 'POST', '/v1/workspace/uploads', {
    filename: 'notes.pdf',
    contentType: 'application/pdf',
    sizeBytes: bytes.byteLength,
    sha256: await sha256Hex(bytes),
  });
  expect(created.status).toBe(201);
  const body = (await created.json()) as {
    blob: { id: string };
    upload: { url: string; headers: { name: string; value: string }[] };
  };
  const headers: Record<string, string> = {};
  for (const h of body.upload.headers) headers[h.name] = h.value;
  expect((await fetch(body.upload.url, { method: 'PUT', headers, body: bytes })).status).toBe(200);
  expect((await call(fetch, cookie, 'POST', `/v1/blobs/${body.blob.id}/complete`, {})).status).toBe(200);
  const attached = await call(fetch, cookie, 'POST', '/v1/workspace/files', { blobId: body.blob.id });
  expect(attached.status).toBe(201);
  return (await attached.json()) as { id: string };
}

async function trash(fetch: Fetch, cookie: string, id: string): Promise<void> {
  expect((await call(fetch, cookie, 'POST', `/v1/workspace/assets/${id}/trash`)).status).toBe(200);
}

async function purge(fetch: Fetch, cookie: string, id: string): Promise<void> {
  expect((await call(fetch, cookie, 'DELETE', `/v1/workspace/assets/${id}`)).status).toBe(204);
}

/** The metadata of every `workspace.asset_purged` audit row in the seed org, oldest first. */
function purgedMetadata(store: DemoStore): Record<string, unknown>[] {
  return store.auditLogs
    .filter((row) => row.orgId === ORG && row.action === 'workspace.asset_purged')
    .map((row) => row.metadata ?? {});
}

describe('workspace.asset_purged audit metadata', () => {
  test("carries the server's keys, with freedBytes the counted bytes the purge drops", async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const bytes = pdfBytes();
    const file = await attachedFile(fetch, alex, bytes);

    await trash(fetch, alex, file.id);
    await purge(fetch, alex, file.id);

    expect(purgedMetadata(store)).toEqual([
      { assetId: file.id, kind: 'file', reason: 'manual', freedBytes: bytes.byteLength },
    ]);
  });

  test('purging one of two assets sharing a blob frees nothing while the other lives', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const bytes = pdfBytes();
    const file = await attachedFile(fetch, alex, bytes);
    const duplicated = await call(fetch, alex, 'POST', `/v1/workspace/assets/${file.id}/duplicate`, {});
    expect(duplicated.status).toBe(201);
    const copy = (await duplicated.json()) as { id: string };

    await trash(fetch, alex, file.id);
    await purge(fetch, alex, file.id);
    await trash(fetch, alex, copy.id);
    await purge(fetch, alex, copy.id);

    expect(purgedMetadata(store)).toEqual([
      { assetId: file.id, kind: 'file', reason: 'manual', freedBytes: 0 },
      { assetId: copy.id, kind: 'file', reason: 'manual', freedBytes: bytes.byteLength },
    ]);
  });
});

describe('Empty Trash cap and storage limit', () => {
  test('Empty Trash purges at most 500 per call and reports hasMore until the rest go', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    for (let i = 0; i < 501; i += 1) {
      const record: AssetRecord = {
        id: crypto.randomUUID(),
        orgId: ORG,
        kind: 'file',
        title: `Trashed ${i}`,
        ownerId: ALEX_ID,
        spaceId: null,
        trashedAt: '2026-12-01T00:00:00.000Z',
        purgeAt: '2026-12-31T00:00:00.000Z',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      };
      store.workspace.assets.set(record.id, record);
    }

    const first = await call(fetch, alex, 'POST', '/v1/workspace/trash/empty', {});
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { nextCursor: string | null };
    expect(firstBody).toEqual({
      purgedCount: 500,
      skippedHeldCount: 0,
      skippedRefusedCount: 0,
      failedCount: 0,
      hasMore: true,
      nextCursor: expect.any(String),
    });

    const second = await call(fetch, alex, 'POST', `/v1/workspace/trash/empty?cursor=${encodeURIComponent(firstBody.nextCursor ?? '')}`, {});
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({
      purgedCount: 1,
      skippedHeldCount: 0,
      skippedRefusedCount: 0,
      failedCount: 0,
      hasMore: false,
      nextCursor: null,
    });
  });

  test('Empty Trash purges and its summary carry one call id, as the server stamps them', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    for (let i = 0; i < 2; i += 1) {
      const record: AssetRecord = {
        id: crypto.randomUUID(),
        orgId: ORG,
        kind: 'file',
        title: `Call Id ${i}`,
        ownerId: ALEX_ID,
        spaceId: null,
        trashedAt: '2026-12-01T00:00:00.000Z',
        purgeAt: '2026-12-31T00:00:00.000Z',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      };
      store.workspace.assets.set(record.id, record);
    }

    const res = await call(fetch, alex, 'POST', '/v1/workspace/trash/empty', {});
    expect(res.status).toBe(200);

    const purged = purgedMetadata(store);
    expect(purged).toHaveLength(2);
    const callId = purged[0]!.emptyTrashCallId;
    expect(typeof callId).toBe('string');
    expect(purged.every((row) => row.reason === 'empty_trash' && row.emptyTrashCallId === callId)).toBe(true);
    const summary = store.auditLogs.find((row) => row.orgId === ORG && row.action === 'workspace.trash_emptied');
    expect(summary?.metadata).toMatchObject({ purgedCount: 2, emptyTrashCallId: callId });
  });

  test('the storage limit clamps to the largest exact JSON integer', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    store.workspaceFiles.orgQuotaBytes.set(ORG, 2 ** 62);

    const res = await call(fetch, alex, 'GET', '/v1/workspace/storage');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { limitBytes: number };
    expect(body.limitBytes).toBe(9_007_199_254_740_991);
  });
});
