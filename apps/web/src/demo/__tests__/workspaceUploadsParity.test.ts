// Parity with the Rust server for Drive uploads (crates/achilles-server/src/workspace/files.rs
// and downloads.rs, crates/achilles-workspace/src/files). Each test names the contract case in
// tests/contract/workspace-files.contract.test.ts or workspace-downloads.contract.test.ts it
// copies; the status and code follow the server, so a block fails while the demo answers otherwise.
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ORG = orgFixture.id;
const COMPANY_SPACE = '7a1e0000-0000-4000-8000-000000000001';
const LEADERSHIP_SPACE = '7a1e0000-0000-4000-8000-000000000002';
const ENGINEERING_SPACE = '00637132-63b1-519f-89a2-5521e22275b6';

function setup() {
  const store = new DemoStore();
  return { store, fetch: createDemoFetchWithStore(store) };
}
type Fetch = ReturnType<typeof setup>['fetch'];

interface CreatedUpload {
  blob: { id: string; status: string };
  upload: { method: string; url: string; headers: { name: string; value: string }[]; expiresAt: string };
}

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

async function codeOf(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const pdfBytes = (): Uint8Array => new TextEncoder().encode('%PDF-1.7\nparity bytes\n');

function jpegBytes(width: number, height: number, total?: number): Uint8Array {
  const header = [
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ];
  const bytes = new Uint8Array(total ?? header.length);
  bytes.set(header);
  return bytes;
}

/** A minimal MP3 header the sniff recognises as audio/mpeg (copies workspace-downloads mp3Bytes). */
function mp3Bytes(): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0x49, 0x44, 0x33], 0);
  return bytes;
}

function oggBytes(): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set(new TextEncoder().encode('OggS'), 0);
  return bytes;
}

function wavBytes(): Uint8Array {
  const bytes = new Uint8Array(44);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  bytes.set(new TextEncoder().encode('WAVE'), 8);
  return bytes;
}

function m4aBytes(): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0, 0, 0, 24], 0);
  bytes.set(new TextEncoder().encode('ftyp'), 4);
  bytes.set(new TextEncoder().encode('M4A '), 8);
  return bytes;
}

function pngBytes(width: number, height: number): Uint8Array {
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    (width >> 24) & 0xff, (width >> 16) & 0xff, (width >> 8) & 0xff, width & 0xff,
    (height >> 24) & 0xff, (height >> 16) & 0xff, (height >> 8) & 0xff, height & 0xff,
    0x08, 0x02, 0x00, 0x00, 0x00,
  ]);
}

interface UploadInit {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
  spaceId?: string;
}

async function initUpload(fetch: Fetch, cookie: string, init: UploadInit): Promise<Response> {
  return call(fetch, cookie, 'POST', '/v1/workspace/uploads', {
    filename: init.filename,
    contentType: init.contentType,
    sizeBytes: init.bytes.byteLength,
    sha256: await sha256Hex(init.bytes),
    ...(init.spaceId ? { spaceId: init.spaceId } : {}),
  });
}

/** Init, PUT the bytes to the presigned URL, and complete: a ready blob. */
async function readyBlob(fetch: Fetch, cookie: string, init: UploadInit): Promise<string> {
  const created = await initUpload(fetch, cookie, init);
  expect(created.status).toBe(201);
  const body = (await created.json()) as CreatedUpload;
  const headers: Record<string, string> = {};
  for (const h of body.upload.headers) headers[h.name] = h.value;
  const put = await fetch(body.upload.url, { method: 'PUT', headers, body: init.bytes });
  expect(put.status).toBe(200);
  const done = await call(fetch, cookie, 'POST', `/v1/blobs/${body.blob.id}/complete`, {});
  expect(done.status).toBe(200);
  return body.blob.id;
}

async function attachedFile(
  fetch: Fetch,
  cookie: string,
  init: UploadInit
): Promise<{ blobId: string; asset: { id: string; currentVersion: { hasThumbnail: boolean } | null } }> {
  const blobId = await readyBlob(fetch, cookie, init);
  const attached = await call(fetch, cookie, 'POST', '/v1/workspace/files', {
    blobId,
    ...(init.spaceId ? { spaceId: init.spaceId } : {}),
  });
  expect(attached.status).toBe(201);
  return { blobId, asset: (await attached.json()) as { id: string; currentVersion: { hasThumbnail: boolean } | null } };
}

describe('POST /v1/workspace/uploads (copies workspace-files 15)', () => {
  test('My Drive upload-init answers like POST /v1/blobs and reserves the declared size', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const res = await initUpload(fetch, alex, { filename: 'notes.pdf', contentType: 'application/pdf', bytes: pdfBytes() });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as CreatedUpload;
    expect(body.blob.status).toBe('pending');
    expect(body.upload.url).toContain('blobs.demo.invalid/demo-uploads/');
    expect(body.upload.headers.map((h) => h.name)).toEqual(['Content-Type', 'Content-Disposition', 'x-amz-checksum-sha256']);
  });

  test('upload-init in a Space the caller edits succeeds and reserves', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const res = await initUpload(fetch, alex, {
      filename: 'plan.pdf',
      contentType: 'application/pdf',
      bytes: pdfBytes(),
      spaceId: ENGINEERING_SPACE,
    });
    expect(res.status).toBe(201);
  });

  test('upload-init in a Space the caller only views is 403 permission_denied and reserves nothing', async () => {
    const { store, fetch } = setup();
    const jordan = await login(fetch, 'jordan@rantai.test');
    const res = await initUpload(fetch, jordan, {
      filename: 'plan.pdf',
      contentType: 'application/pdf',
      bytes: pdfBytes(),
      spaceId: COMPANY_SPACE,
    });
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('permission_denied');
    expect(store.workspaceFiles.reservations.size).toBe(0);
  });

  test('upload-init in a Space the caller cannot see is 404 not_found', async () => {
    const { fetch } = setup();
    const jordan = await login(fetch, 'jordan@rantai.test');
    const res = await initUpload(fetch, jordan, {
      filename: 'plan.pdf',
      contentType: 'application/pdf',
      bytes: pdfBytes(),
      spaceId: LEADERSHIP_SPACE,
    });
    expect(res.status).toBe(404);
    expect(await codeOf(res)).toBe('not_found');
  });

  test('a guest with neither spaceId nor assetId is 403 permission_denied', async () => {
    const { fetch } = setup();
    const taylor = await login(fetch, 'taylor@northstar.test');
    const res = await initUpload(fetch, taylor, { filename: 'notes.pdf', contentType: 'application/pdf', bytes: pdfBytes() });
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('permission_denied');
  });

  test('complete extends the reservation to at least an hour and quota counts by it, not the upload TTL', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const bytes = pdfBytes();
    store.workspaceFiles.orgQuotaBytes.set(ORG, bytes.byteLength);
    const created = await initUpload(fetch, alex, { filename: 'notes.pdf', contentType: 'application/pdf', bytes });
    expect(created.status).toBe(201);
    const body = (await created.json()) as CreatedUpload;
    const before = store.workspaceFiles.reservations.get(body.blob.id)!;
    expect(before).toBeTruthy();
    const beforeExpiresAtMs = before.expiresAtMs;

    const headers: Record<string, string> = {};
    for (const h of body.upload.headers) headers[h.name] = h.value;
    expect((await fetch(body.upload.url, { method: 'PUT', headers, body: bytes })).status).toBe(200);
    const completedAt = Date.now();
    expect((await call(fetch, alex, 'POST', `/v1/blobs/${body.blob.id}/complete`, {})).status).toBe(200);

    const after = store.workspaceFiles.reservations.get(body.blob.id)!;
    expect(after.expiresAtMs).toBeGreaterThanOrEqual(completedAt + 3600_000 - 5_000);
    expect(after.expiresAtMs).toBeGreaterThan(beforeExpiresAtMs);

    // The 15-minute upload TTL passing must not free the quota: the reservation still counts.
    store.chat.blobs.get(body.blob.id)!.expiresAtMs = Date.now() - 1_000;
    expect(store.workspaceFiles.fits(store, ORG, 1)).toBe(false);
    expect(store.workspaceFiles.usedBytes(store, ORG)).toBe(bytes.byteLength);
  });

  test('an org at its limit is 409 workspace_storage_limit_reached and reserves nothing', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    store.workspaceFiles.orgQuotaBytes.set(ORG, 3);
    const res = await initUpload(fetch, alex, { filename: 'notes.pdf', contentType: 'application/pdf', bytes: pdfBytes() });
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe('workspace_storage_limit_reached');
    expect(store.workspaceFiles.reservations.size).toBe(0);
  });
});

describe('POST /v1/workspace/files (copies workspace-files 16)', () => {
  test('attaching a pending blob is 409 conflict, and completing it then attaches', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const bytes = pdfBytes();
    const created = await initUpload(fetch, alex, { filename: 'notes.pdf', contentType: 'application/pdf', bytes });
    expect(created.status).toBe(201);
    const body = (await created.json()) as CreatedUpload;

    const pending = await call(fetch, alex, 'POST', '/v1/workspace/files', { blobId: body.blob.id });
    expect(pending.status).toBe(409);
    expect(await codeOf(pending)).toBe('conflict');

    const headers: Record<string, string> = {};
    for (const h of body.upload.headers) headers[h.name] = h.value;
    expect((await fetch(body.upload.url, { method: 'PUT', headers, body: bytes })).status).toBe(200);
    expect((await call(fetch, alex, 'POST', `/v1/blobs/${body.blob.id}/complete`, {})).status).toBe(200);

    const attached = await call(fetch, alex, 'POST', '/v1/workspace/files', { blobId: body.blob.id });
    expect(attached.status).toBe(201);
  });

  test('attaching the same blob twice is 409 conflict the second time', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { blobId } = await attachedFile(fetch, alex, { filename: 'a.pdf', contentType: 'application/pdf', bytes: pdfBytes() });
    const again = await call(fetch, alex, 'POST', '/v1/workspace/files', { blobId });
    expect(again.status).toBe(409);
    expect(await codeOf(again)).toBe('conflict');
  });

  test("attaching another person's blob is 404 not_found (its owner still can)", async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const blobId = await readyBlob(fetch, jordan, { filename: 'j.pdf', contentType: 'application/pdf', bytes: pdfBytes() });
    const stolen = await call(fetch, alex, 'POST', '/v1/workspace/files', { blobId });
    expect(stolen.status).toBe(404);
    expect(await codeOf(stolen)).toBe('not_found');
    const own = await call(fetch, jordan, 'POST', '/v1/workspace/files', { blobId });
    expect(own.status).toBe(201);
  });
});

describe('PUT thumbnail (copies workspace-files 18)', () => {
  async function photoFile(fetch: Fetch, cookie: string) {
    return attachedFile(fetch, cookie, {
      filename: 'photo.jpg',
      contentType: 'image/jpeg',
      bytes: jpegBytes(1200, 900),
    });
  }

  function putThumbnail(fetch: Fetch, cookie: string, assetId: string, declared: string, bytes: Uint8Array, query = '') {
    return fetch(`/v1/workspace/assets/${assetId}/thumbnail${query}`, {
      method: 'PUT',
      headers: { cookie, 'content-type': declared },
      body: bytes,
    });
  }

  test('a PNG thumbnail is 400 invalid_request on /body', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await photoFile(fetch, alex);
    const res = await putThumbnail(fetch, alex, asset.id, 'image/png', pngBytes(100, 80));
    expect(res.status).toBe(400);
    const error = ((await res.json()) as { error: { code: string; errors: { field: string }[] } }).error;
    expect(error.code).toBe('invalid_request');
    expect(error.errors).toEqual([expect.objectContaining({ field: '/body' })]);
  });

  test('a thumbnail wider than 400px is 400 invalid_request on /body', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await photoFile(fetch, alex);
    const res = await putThumbnail(fetch, alex, asset.id, 'image/jpeg', jpegBytes(401, 100));
    expect(res.status).toBe(400);
    expect(await codeOf(res)).toBe('invalid_request');
  });

  test('a thumbnail over the byte limit is 413 payload_too_large', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await photoFile(fetch, alex);
    const res = await putThumbnail(fetch, alex, asset.id, 'image/jpeg', jpegBytes(100, 100, 262_145));
    expect(res.status).toBe(413);
    expect(await codeOf(res)).toBe('payload_too_large');
  });

  test('a thumbnail on a non-image file is 409 conflict', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await attachedFile(fetch, alex, { filename: 'doc.pdf', contentType: 'application/pdf', bytes: pdfBytes() });
    const res = await putThumbnail(fetch, alex, asset.id, 'image/jpeg', jpegBytes(100, 100));
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe('conflict');
  });

  test('an editor sets a JPEG thumbnail at the 400px boundary', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await photoFile(fetch, alex);
    const res = await putThumbnail(fetch, alex, asset.id, 'image/jpeg', jpegBytes(400, 400));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { currentVersion: { hasThumbnail: boolean } | null };
    expect(body.currentVersion?.hasThumbnail).toBe(true);
  });

  test('a versionId that is not the current version is 409 conflict (copies workspace-file-versions)', async () => {
    const { fetch, store } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await photoFile(fetch, alex);
    const current = store.workspaceFiles.versionsByAsset.get(asset.id)!.id;
    const put = (versionId: string) =>
      putThumbnail(fetch, alex, asset.id, 'image/jpeg', jpegBytes(100, 100), `?versionId=${versionId}`);
    const other = await put(crypto.randomUUID());
    expect(other.status).toBe(409);
    expect(await codeOf(other)).toBe('conflict');
    expect((await put(current)).status).toBe(200);
  });

  test('without a versionId a file past version 1 is 409 conflict (files/thumbnail.rs)', async () => {
    const { fetch, store } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await photoFile(fetch, alex);
    // The demo door cannot upload a second version yet, so the row is aged in the store.
    store.workspaceFiles.versionsByAsset.get(asset.id)!.versionNumber = 2;
    const res = await putThumbnail(fetch, alex, asset.id, 'image/jpeg', jpegBytes(100, 100));
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe('conflict');
  });

  test('a version replaced while the body is read is 409 conflict and stores nothing (commit_thumbnail)', async () => {
    const { fetch, store } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await photoFile(fetch, alex);
    const version = store.workspaceFiles.versionsByAsset.get(asset.id)!;
    const blobs = store.chat.blobs.size;
    // No highWaterMark, so the pull runs only when the handler reads, after its first checks.
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          store.workspaceFiles.versionsByAsset.set(asset.id, { ...version, id: crypto.randomUUID() });
          controller.enqueue(jpegBytes(100, 100));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const res = await fetch(`/v1/workspace/assets/${asset.id}/thumbnail`, {
      method: 'PUT',
      headers: { cookie: alex, 'content-type': 'image/jpeg' },
      body,
    });
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe('conflict');
    expect(store.chat.blobs.size).toBe(blobs);
    expect(store.workspaceFiles.versionsByAsset.get(asset.id)!.thumbnailBlobId).toBeNull();
    expect(store.workspaceFiles.reclaimCounts.size).toBe(0);
  });

  test('the owner of an image in a Space they can now only view is 403 permission_denied (files/thumbnail.rs)', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const made = await call(fetch, alex, 'POST', '/v1/workspace/spaces', {
      name: 'Launch',
      visibility: 'company',
      defaultAccess: 'edit',
    });
    expect(made.status).toBe(201);
    const spaceId = ((await made.json()) as { id: string }).id;
    const { asset } = await attachedFile(fetch, jordan, {
      filename: 'photo.jpg',
      contentType: 'image/jpeg',
      bytes: jpegBytes(1200, 900),
      spaceId,
    });
    expect((await call(fetch, alex, 'PATCH', `/v1/workspace/spaces/${spaceId}`, { defaultAccess: 'view' })).status).toBe(200);

    const res = await putThumbnail(fetch, jordan, asset.id, 'image/jpeg', jpegBytes(100, 100));
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('permission_denied');
    expect(store.workspaceFiles.versionsByAsset.get(asset.id)!.thumbnailBlobId).toBeNull();
  });
});

describe('GET download (copies workspace-downloads)', () => {
  test('the owner and a viewer each get the presigned JSON answer with no-store', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const { asset } = await attachedFile(fetch, alex, {
      filename: 'shared.pdf',
      contentType: 'application/pdf',
      bytes: pdfBytes(),
      spaceId: COMPANY_SPACE,
    });

    const owner = await call(fetch, alex, 'GET', `/v1/workspace/assets/${asset.id}/download`);
    expect(owner.status).toBe(200);
    expect(owner.headers.get('cache-control')).toBe('no-store');
    const body = (await owner.json()) as { url: string; filename: string; contentType: string };
    expect(body.filename).toBe('shared.pdf');
    expect(body.url).toContain('blobs.demo.invalid/demo-downloads/');

    const viewer = await call(fetch, jordan, 'GET', `/v1/workspace/assets/${asset.id}/download`);
    expect(viewer.status).toBe(200);
  });

  test('no access is 404 not_found', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const { asset } = await attachedFile(fetch, alex, {
      filename: 'private.pdf',
      contentType: 'application/pdf',
      bytes: pdfBytes(),
      spaceId: LEADERSHIP_SPACE,
    });
    const res = await call(fetch, maya, 'GET', `/v1/workspace/assets/${asset.id}/download`);
    expect(res.status).toBe(404);
    expect(await codeOf(res)).toBe('not_found');
  });

  test('a doc is 409 conflict', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const doc = await call(fetch, alex, 'POST', '/v1/workspace/assets', { kind: 'base', title: 'Plain doc' });
    expect(doc.status).toBe(201);
    const { id } = (await doc.json()) as { id: string };
    store.workspace.assets.get(id)!.kind = 'doc';
    const res = await call(fetch, alex, 'GET', `/v1/workspace/assets/${id}/download`);
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe('conflict');
  });

  test('an HTML file answers its declared type in the JSON and octet-stream at the URL, attachment even when inline is asked (copies workspace-downloads HTML cases)', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const bytes = new TextEncoder().encode('<!doctype html><html><body>hi</body></html>');
    const { asset } = await attachedFile(fetch, alex, { filename: 'page.html', contentType: 'text/html', bytes });

    const plain = await call(fetch, alex, 'GET', `/v1/workspace/assets/${asset.id}/download`);
    expect(plain.status).toBe(200);
    const plainBody = (await plain.json()) as { url: string; contentType: string };
    expect(plainBody.contentType).toBe('text/html');
    const plainServed = await fetch(plainBody.url);
    expect(plainServed.status).toBe(200);
    expect(plainServed.headers.get('content-type')).toBe('application/octet-stream');
    expect(plainServed.headers.get('content-disposition') ?? '').toMatch(/^attachment/);

    const inline = await call(fetch, alex, 'GET', `/v1/workspace/assets/${asset.id}/download?disposition=inline`);
    const inlineBody = (await inline.json()) as { url: string; contentType: string };
    expect(inlineBody.contentType).toBe('text/html');
    const inlineServed = await fetch(inlineBody.url);
    expect(inlineServed.headers.get('content-type')).toBe('application/octet-stream');
    expect(inlineServed.headers.get('content-disposition') ?? '').toMatch(/^attachment/);
  });

  test('upload-init for a type outside the storage list targets the PUT as octet-stream while the blob keeps its declared type (service.rs storage_content_type)', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const bytes = new TextEncoder().encode('<!doctype html><html><body>hi</body></html>');
    const res = await initUpload(fetch, alex, { filename: 'page.html', contentType: 'text/html', bytes });
    expect(res.status).toBe(201);
    const body = (await res.json()) as CreatedUpload & { blob: { id: string; contentType: string } };
    expect(body.blob.contentType).toBe('text/html');
    expect(body.upload.headers.find((h) => h.name === 'Content-Type')?.value).toBe('application/octet-stream');
  });

  test('a PNG asked for inline stays inline signed as image/png (copies workspace-downloads inline cases)', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await attachedFile(fetch, alex, {
      filename: 'shot.png',
      contentType: 'image/png',
      bytes: pngBytes(10, 10),
    });
    const res = await call(fetch, alex, 'GET', `/v1/workspace/assets/${asset.id}/download?disposition=inline`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { url: string; contentType: string };
    expect(body.contentType).toBe('image/png');
    const served = await fetch(body.url);
    expect(served.headers.get('content-type')).toBe('image/png');
    expect(served.headers.get('content-disposition') ?? '').toMatch(/^inline/);
  });

  test('audio files asked for inline stay inline signed as their audio type (copies workspace-downloads MP3 case)', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    for (const opts of [
      { filename: 'song.mp3', contentType: 'audio/mpeg', bytes: mp3Bytes() },
      { filename: 'sound.ogg', contentType: 'audio/ogg', bytes: oggBytes() },
      { filename: 'note.wav', contentType: 'audio/wav', bytes: wavBytes() },
      { filename: 'clip.m4a', contentType: 'audio/mp4', bytes: m4aBytes() },
    ]) {
      const { asset } = await attachedFile(fetch, alex, opts);
      const res = await call(fetch, alex, 'GET', `/v1/workspace/assets/${asset.id}/download?disposition=inline`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { url: string; contentType: string };
      expect(body.contentType).toBe(opts.contentType);
      const served = await fetch(body.url);
      expect(served.headers.get('content-type')).toBe(opts.contentType);
      expect(served.headers.get('content-disposition') ?? '').toMatch(/^inline/);
    }
  });

  test('a PDF asked for inline is attachment with the PDF type signed (copies workspace-downloads PDF case)', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await attachedFile(fetch, alex, {
      filename: 'slides.pdf',
      contentType: 'application/pdf',
      bytes: pdfBytes(),
    });
    const res = await call(fetch, alex, 'GET', `/v1/workspace/assets/${asset.id}/download?disposition=inline`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { url: string; contentType: string };
    expect(body.contentType).toBe('application/pdf');
    const served = await fetch(body.url);
    expect(served.headers.get('content-type')).toBe('application/pdf');
    expect(served.headers.get('content-disposition') ?? '').toMatch(/^attachment/);
  });

  test('an unknown variant is 400 invalid_request', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await attachedFile(fetch, alex, { filename: 'a.pdf', contentType: 'application/pdf', bytes: pdfBytes() });
    const res = await call(fetch, alex, 'GET', `/v1/workspace/assets/${asset.id}/download?variant=banana`);
    expect(res.status).toBe(400);
    expect(await codeOf(res)).toBe('invalid_request');
  });
});

describe('currentVersion (copies workspace-files: GET carries the version and list rows carry null)', () => {
  test('list rows carry null and GET carries the version', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await attachedFile(fetch, alex, { filename: 'versioned.pdf', contentType: 'application/pdf', bytes: pdfBytes() });

    const list = await call(fetch, alex, 'GET', '/v1/workspace/assets?view=my_drive&limit=100');
    expect(list.status).toBe(200);
    const rows = ((await list.json()) as {
      data: { id: string; currentVersion: unknown; fileSummary: { currentVersionId: string } | null }[];
    }).data;
    expect(rows.find((r) => r.id === asset.id)?.currentVersion).toBeNull();

    const single = await call(fetch, alex, 'GET', `/v1/workspace/assets/${asset.id}`);
    expect(single.status).toBe(200);
    const body = (await single.json()) as { currentVersion: { id: string; versionNumber: number; filename: string } | null };
    expect(body.currentVersion).toMatchObject({ versionNumber: 1, filename: 'versioned.pdf' });
    // The list row's file summary names the same current version the single read carries.
    expect(rows.find((r) => r.id === asset.id)?.fileSummary?.currentVersionId).toBe(body.currentVersion?.id);
  });
});

describe('rules a removal must break (copies workspace-files and workspace-downloads)', () => {
  test('DELETE /v1/blobs/{id} releases a Workspace reservation (copies workspace-files cancel)', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const bytes = pdfBytes();
    store.workspaceFiles.orgQuotaBytes.set(ORG, bytes.byteLength);

    const first = await initUpload(fetch, alex, { filename: 'one.pdf', contentType: 'application/pdf', bytes });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as CreatedUpload;

    const blocked = await initUpload(fetch, alex, { filename: 'two.pdf', contentType: 'application/pdf', bytes });
    expect(blocked.status).toBe(409);
    expect(await codeOf(blocked)).toBe('workspace_storage_limit_reached');

    const deleted = await call(fetch, alex, 'DELETE', `/v1/blobs/${firstBody.blob.id}`);
    expect(deleted.status).toBe(204);
    expect(store.workspaceFiles.reservations.has(firstBody.blob.id)).toBe(false);

    const again = await initUpload(fetch, alex, { filename: 'two.pdf', contentType: 'application/pdf', bytes });
    expect(again.status).toBe(201);
  });

  test('DELETE of a ready unattached blob releases its reservation, keeps the row, and repeats as 204 (W4-41)', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const bytes = pdfBytes();
    store.workspaceFiles.orgQuotaBytes.set(ORG, bytes.byteLength);

    const blobId = await readyBlob(fetch, alex, { filename: 'orphan.pdf', contentType: 'application/pdf', bytes });
    expect(store.workspaceFiles.reservations.has(blobId)).toBe(true);

    const deleted = await call(fetch, alex, 'DELETE', `/v1/blobs/${blobId}`);
    expect(deleted.status).toBe(204);
    expect(store.workspaceFiles.reservations.has(blobId)).toBe(false);
    expect(store.workspaceFiles.reclaimCount(ORG, blobId)).toBeGreaterThanOrEqual(1);

    // The row stays readable until the reclaim the server schedules would run.
    const got = await call(fetch, alex, 'GET', `/v1/blobs/${blobId}`);
    expect(got.status).toBe(200);
    expect(((await got.json()) as { blob: { status: string } }).blob.status).toBe('ready');

    const repeated = await call(fetch, alex, 'DELETE', `/v1/blobs/${blobId}`);
    expect(repeated.status).toBe(204);
    // A repeat cancel writes nothing while its reclaim already waits: one reclaim, one audit row.
    expect(store.workspaceFiles.reclaimCount(ORG, blobId)).toBe(1);
    expect(
      store.auditLogs.filter((row) => row.action === 'blob.cancelled' && row.objectId === blobId).length
    ).toBe(1);

    const again = await initUpload(fetch, alex, { filename: 'two.pdf', contentType: 'application/pdf', bytes });
    expect(again.status).toBe(201);
  });

  test('DELETE of an attached ready blob is 409 conflict (W4-41)', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { blobId } = await attachedFile(fetch, alex, {
      filename: 'kept.pdf',
      contentType: 'application/pdf',
      bytes: pdfBytes(),
    });

    const res = await call(fetch, alex, 'DELETE', `/v1/blobs/${blobId}`);
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe('conflict');
    expect((await call(fetch, alex, 'GET', `/v1/blobs/${blobId}`)).status).toBe(200);
  });

  test('download of a trashed asset is 409 asset_trashed (copies workspace-downloads trashed case)', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await attachedFile(fetch, alex, { filename: 'gone.pdf', contentType: 'application/pdf', bytes: pdfBytes() });
    store.workspace.assets.get(asset.id)!.trashedAt = new Date().toISOString();

    const res = await call(fetch, alex, 'GET', `/v1/workspace/assets/${asset.id}/download`);
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe('asset_trashed');
  });

  test('a guest attaching to My Drive is 403 permission_denied (copies workspace-files guest attach)', async () => {
    const { fetch } = setup();
    const taylor = await login(fetch, 'taylor@northstar.test');
    const bytes = pdfBytes();
    const created = await call(fetch, taylor, 'POST', '/v1/blobs', {
      filename: 'guest.pdf',
      contentType: 'application/pdf',
      sizeBytes: bytes.byteLength,
      sha256: await sha256Hex(bytes),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as CreatedUpload;
    const headers: Record<string, string> = {};
    for (const h of body.upload.headers) headers[h.name] = h.value;
    expect((await fetch(body.upload.url, { method: 'PUT', headers, body: bytes })).status).toBe(200);
    expect((await call(fetch, taylor, 'POST', `/v1/blobs/${body.blob.id}/complete`, {})).status).toBe(200);

    const res = await call(fetch, taylor, 'POST', '/v1/workspace/files', { blobId: body.blob.id });
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('permission_denied');
  });

  test('a thumbnail variant with no thumbnail is 404 not_found (copies workspace-downloads thumbnail case)', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const { asset } = await attachedFile(fetch, alex, {
      filename: 'photo.jpg',
      contentType: 'image/jpeg',
      bytes: jpegBytes(1200, 900),
    });

    const res = await call(fetch, alex, 'GET', `/v1/workspace/assets/${asset.id}/download?variant=thumbnail`);
    expect(res.status).toBe(404);
    expect(await codeOf(res)).toBe('not_found');
  });
});
