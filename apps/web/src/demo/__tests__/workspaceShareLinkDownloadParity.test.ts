// Parity with the Rust server for the share-link Drive download
// (POST /v1/workspace/share-links/download): crates/achilles-server/src/workspace/downloads.rs
// download_share_link_file and crates/achilles-workspace/src/files/download.rs
// resolve_link_download. Each test names the contract case in
// tests/contract/workspace-downloads.contract.test.ts it copies; the status and code follow
// the server, so a block fails while the demo answers otherwise.
import { describe, expect, test } from 'bun:test';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

function setup() {
  const store = new DemoStore();
  return { store, fetch: createDemoFetchWithStore(store) };
}
type Fetch = ReturnType<typeof setup>['fetch'];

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

async function fieldOf(res: Response): Promise<string[]> {
  const body = (await res.json()) as { error: { errors?: { field: string }[] } };
  return (body.error.errors ?? []).map((e) => e.field);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

interface UploadInit {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}

/** Init, PUT the bytes to the presigned URL, complete, and attach: a Drive file asset id. */
async function attachedFile(fetch: Fetch, cookie: string, init: UploadInit): Promise<string> {
  const created = await call(fetch, cookie, 'POST', '/v1/workspace/uploads', {
    filename: init.filename,
    contentType: init.contentType,
    sizeBytes: init.bytes.byteLength,
    sha256: await sha256Hex(init.bytes),
  });
  expect(created.status).toBe(201);
  const body = (await created.json()) as {
    blob: { id: string };
    upload: { url: string; headers: { name: string; value: string }[] };
  };
  const headers: Record<string, string> = {};
  for (const h of body.upload.headers) headers[h.name] = h.value;
  expect((await fetch(body.upload.url, { method: 'PUT', headers, body: init.bytes })).status).toBe(200);
  expect((await call(fetch, cookie, 'POST', `/v1/blobs/${body.blob.id}/complete`, {})).status).toBe(200);
  const attached = await call(fetch, cookie, 'POST', '/v1/workspace/files', { blobId: body.blob.id });
  expect(attached.status).toBe(201);
  return ((await attached.json()) as { id: string }).id;
}

async function makeLink(fetch: Fetch, cookie: string, assetId: string, audience?: string) {
  const res = await call(fetch, cookie, 'POST', `/v1/workspace/assets/${assetId}/share-links`, {
    role: 'viewer',
    ...(audience ? { audience } : {}),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; token: string };
}

const linkDownload = (fetch: Fetch, cookie: string, body: unknown) =>
  call(fetch, cookie, 'POST', '/v1/workspace/share-links/download', body);

function jpegBytes(width: number, height: number): Uint8Array {
  const header = [
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ];
  return Uint8Array.from(header);
}
const photoFile = () => ({ filename: 'photo.jpg', contentType: 'image/jpeg', bytes: jpegBytes(800, 600) });
function putThumbnail(fetch: Fetch, cookie: string, assetId: string, bytes: Uint8Array) {
  return fetch(`/v1/workspace/assets/${assetId}/thumbnail`, { method: 'PUT', headers: { cookie, 'content-type': 'image/jpeg' }, body: bytes });
}

const textFile = () => ({ filename: 'linked.txt', contentType: 'text/plain', bytes: new TextEncoder().encode('linked bytes') });

function useRows(store: DemoStore, linkId: string): number {
  return store.workspace.shareLinkUses.filter((use) => use.linkId === linkId).length;
}

const ownerOf = (store: DemoStore, email: string): string => [...store.users.values()].find((u) => u.email === email)!.id;

function issuedForLink(store: DemoStore, linkId: string): number {
  return store.auditLogs.filter(
    (row) => row.action === 'blob.download_issued' && row.metadata?.shareLinkId === linkId
  ).length;
}

describe('POST /v1/workspace/share-links/download (copies workspace-downloads share-link cases)', () => {
  test('a token download answers the presigned JSON, serves the bytes, records the use and audits the link', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const assetId = await attachedFile(fetch, alex, textFile());
    const link = await makeLink(fetch, alex, assetId);

    const res = await linkDownload(fetch, jordan, { token: link.token });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { url: string; filename: string; contentType: string; sizeBytes: number };
    expect(body.filename).toBe('linked.txt');
    expect(body.contentType).toBe('text/plain');
    expect(body.url).toContain('blobs.demo.invalid/demo-downloads/');
    expect(new TextDecoder().decode(await (await fetch(body.url)).arrayBuffer())).toBe('linked bytes');
    expect(useRows(store, link.id)).toBe(1);
    expect(issuedForLink(store, link.id)).toBe(1);

    // The same member may download by link id; a member who never opened the link may not.
    const byId = await linkDownload(fetch, jordan, { linkId: link.id });
    expect(byId.status).toBe(200);
    await byId.text();
    const maya = await login(fetch, 'maya@rantai.test');
    const stranger = await linkDownload(fetch, maya, { linkId: link.id });
    expect(stranger.status).toBe(404);
    expect(await codeOf(stranger)).toBe('not_found');
  });

  test('both token and linkId, or neither, is 400 invalid_request; an empty token and a bad linkId name their field', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const assetId = await attachedFile(fetch, alex, textFile());
    const link = await makeLink(fetch, alex, assetId);

    const both = await linkDownload(fetch, jordan, { token: link.token, linkId: link.id });
    expect(both.status).toBe(400);
    expect(await codeOf(both)).toBe('invalid_request');

    const neither = await linkDownload(fetch, jordan, {});
    expect(neither.status).toBe(400);
    expect(await codeOf(neither)).toBe('invalid_request');

    const empty = await linkDownload(fetch, jordan, { token: '' });
    expect(empty.status).toBe(400);
    expect(await fieldOf(empty)).toContain('/token');

    const badId = await linkDownload(fetch, jordan, { linkId: 'not-a-uuid' });
    expect(badId.status).toBe(400);
    expect(await fieldOf(badId)).toContain('/linkId');
  });

  test('an unknown variant or disposition is 400 before the link is even opened', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const assetId = await attachedFile(fetch, alex, textFile());
    const link = await makeLink(fetch, alex, assetId);
    await call(fetch, alex, 'DELETE', `/v1/workspace/assets/${assetId}/share-links/${link.id}`);

    const variant = await linkDownload(fetch, jordan, { token: link.token, variant: 'banana' });
    expect(variant.status).toBe(400);
    expect(await codeOf(variant)).toBe('invalid_request');
    const dispositionRes = await linkDownload(fetch, jordan, { token: link.token, disposition: 'banana' });
    expect(dispositionRes.status).toBe(400);
    expect(await codeOf(dispositionRes)).toBe('invalid_request');
    expect(store.workspace.shareLinkUses).toHaveLength(0);
  });

  test('a revoked link is 404 share_link_revoked and an expired link is 404 share_link_expired', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const assetId = await attachedFile(fetch, alex, textFile());

    const revoked = await makeLink(fetch, alex, assetId);
    expect((await call(fetch, alex, 'DELETE', `/v1/workspace/assets/${assetId}/share-links/${revoked.id}`)).status).toBe(204);
    const revokedRes = await linkDownload(fetch, jordan, { token: revoked.token });
    expect(revokedRes.status).toBe(404);
    expect(await codeOf(revokedRes)).toBe('share_link_revoked');

    const expired = await makeLink(fetch, alex, assetId);
    store.workspace.shareLinks.find((l) => l.id === expired.id)!.expiresAt = new Date(Date.now() - 1000).toISOString();
    const expiredRes = await linkDownload(fetch, jordan, { token: expired.token });
    expect(expiredRes.status).toBe(404);
    expect(await codeOf(expiredRes)).toBe('share_link_expired');
  });

  test('an unknown token, a guest on a members link and a trashed asset are all 404 not_found through a link', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const assetId = await attachedFile(fetch, alex, textFile());
    const link = await makeLink(fetch, alex, assetId);

    const unknown = await linkDownload(fetch, jordan, { token: 'A'.repeat(43) });
    expect(unknown.status).toBe(404);
    expect(await codeOf(unknown)).toBe('not_found');

    const guest = await linkDownload(fetch, taylor, { token: link.token });
    expect(guest.status).toBe(404);
    expect(await codeOf(guest)).toBe('not_found');

    store.workspace.assets.get(assetId)!.trashedAt = new Date().toISOString();
    const trashed = await linkDownload(fetch, jordan, { token: link.token });
    expect(trashed.status).toBe(404);
    expect(await codeOf(trashed)).toBe('not_found');
    expect(useRows(store, link.id)).toBe(0);
  });

  test('a share link on a doc is 409 conflict and records no link use', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const doc = await call(fetch, alex, 'POST', '/v1/workspace/assets', { kind: 'base', title: 'Plan' });
    expect(doc.status).toBe(201);
    const { id } = (await doc.json()) as { id: string };
    store.workspace.assets.get(id)!.kind = 'doc';
    const link = await makeLink(fetch, alex, id);

    const res = await linkDownload(fetch, jordan, { token: link.token });
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe('conflict');
    expect(useRows(store, link.id)).toBe(0);
    expect(issuedForLink(store, link.id)).toBe(0);
  });

  test('a thumbnail variant through a link on a file without one is 404 and records no use', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const assetId = await attachedFile(fetch, alex, textFile());
    const link = await makeLink(fetch, alex, assetId);

    const res = await linkDownload(fetch, jordan, { token: link.token, variant: 'thumbnail' });
    expect(res.status).toBe(404);
    expect(await codeOf(res)).toBe('not_found');
    expect(useRows(store, link.id)).toBe(0);
    expect(issuedForLink(store, link.id)).toBe(0);
  });

  test('after a link is revoked, downloading by link id is 404 share_link_revoked and issues nothing new', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const assetId = await attachedFile(fetch, alex, textFile());
    const link = await makeLink(fetch, alex, assetId);

    expect((await linkDownload(fetch, jordan, { token: link.token })).status).toBe(200);
    expect(issuedForLink(store, link.id)).toBe(1);
    expect((await call(fetch, alex, 'DELETE', `/v1/workspace/assets/${assetId}/share-links/${link.id}`)).status).toBe(204);

    const res = await linkDownload(fetch, jordan, { linkId: link.id });
    expect(res.status).toBe(404);
    expect(await codeOf(res)).toBe('share_link_revoked');
    expect(issuedForLink(store, link.id)).toBe(1);
  });

  test('a linkId download adds exactly one issued row carrying the shareLinkId, and no use row', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const assetId = await attachedFile(fetch, alex, textFile());
    const link = await makeLink(fetch, alex, assetId);

    const opened = await linkDownload(fetch, jordan, { token: link.token });
    expect(opened.status).toBe(200);
    await opened.text();
    expect(issuedForLink(store, link.id)).toBe(1);
    expect(useRows(store, link.id)).toBe(1);
    // A linkId open records no use (link_access_by_id), so the row's last use keeps this sentinel.
    const use = store.workspace.shareLinkUses.find((u) => u.linkId === link.id)!;
    use.lastUsedAt = '2000-01-01T00:00:00.000Z';

    const byId = await linkDownload(fetch, jordan, { linkId: link.id });
    expect(byId.status).toBe(200);
    await byId.text();
    expect(issuedForLink(store, link.id)).toBe(2);
    expect(useRows(store, link.id)).toBe(1);
    expect(use.lastUsedAt).toBe('2000-01-01T00:00:00.000Z');
  });

  test('a link whose creator was deactivated is 404 share_link_revoked with no use or issued row', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const assetId = await attachedFile(fetch, alex, textFile());
    const link = await makeLink(fetch, alex, assetId);

    const membership = store.findMembership(store.workspace.assets.get(assetId)!.orgId, ownerOf(store, 'alex@rantai.test'))!;
    membership.deactivatedAt = new Date().toISOString();
    const res = await linkDownload(fetch, jordan, { token: link.token });
    expect(res.status).toBe(404);
    expect(await codeOf(res)).toBe('share_link_revoked');
    expect(useRows(store, link.id)).toBe(0);
    expect(issuedForLink(store, link.id)).toBe(0);
  });

  test('after an earlier open, linkId is 404 share_link_expired once expired and 404 not_found once trashed, with no new issued rows', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');

    const expiredAsset = await attachedFile(fetch, alex, textFile());
    const expiredLink = await makeLink(fetch, alex, expiredAsset);
    const openedExpired = await linkDownload(fetch, jordan, { token: expiredLink.token });
    expect(openedExpired.status).toBe(200);
    await openedExpired.text();
    store.workspace.shareLinks.find((l) => l.id === expiredLink.id)!.expiresAt = new Date(Date.now() - 1000).toISOString();
    const expiredRes = await linkDownload(fetch, jordan, { linkId: expiredLink.id });
    expect(expiredRes.status).toBe(404);
    expect(await codeOf(expiredRes)).toBe('share_link_expired');
    expect(issuedForLink(store, expiredLink.id)).toBe(1);

    const trashedAsset = await attachedFile(fetch, alex, textFile());
    const trashedLink = await makeLink(fetch, alex, trashedAsset);
    const openedTrashed = await linkDownload(fetch, jordan, { token: trashedLink.token });
    expect(openedTrashed.status).toBe(200);
    await openedTrashed.text();
    store.workspace.assets.get(trashedAsset)!.trashedAt = new Date().toISOString();
    const trashedRes = await linkDownload(fetch, jordan, { linkId: trashedLink.id });
    expect(trashedRes.status).toBe(404);
    expect(await codeOf(trashedRes)).toBe('not_found');
    expect(issuedForLink(store, trashedLink.id)).toBe(1);
  });

  test('no session is 401 on both download routes', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const assetId = await attachedFile(fetch, alex, textFile());
    const link = await makeLink(fetch, alex, assetId);

    // A session cookie the store does not know is no session (a bare fetch falls back to a persona).
    const none = 'achilles_session=not-a-session';
    const byAsset = await fetch(`/v1/workspace/assets/${assetId}/download`, { headers: { cookie: none } });
    expect(byAsset.status).toBe(401);
    expect(await codeOf(byAsset)).toBe('unauthenticated');
    const byLink = await fetch('/v1/workspace/share-links/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: none },
      body: JSON.stringify({ token: link.token }),
    });
    expect(byLink.status).toBe(401);
    expect(await codeOf(byLink)).toBe('unauthenticated');
  });

  test('a thumbnail variant on a trashed file through a link is 404 not_found with no use or issued row (copies workspace-downloads 403)', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const assetId = await attachedFile(fetch, alex, photoFile());
    expect((await putThumbnail(fetch, alex, assetId, jpegBytes(100, 80))).status).toBe(200);
    const link = await makeLink(fetch, alex, assetId);
    store.workspace.assets.get(assetId)!.trashedAt = new Date().toISOString();

    const res = await linkDownload(fetch, jordan, { token: link.token, variant: 'thumbnail' });
    expect(res.status).toBe(404);
    expect(await codeOf(res)).toBe('not_found');
    expect(useRows(store, link.id)).toBe(0);
    expect(issuedForLink(store, link.id)).toBe(0);
  });

  test('a thumbnail variant inline through a link serves the thumbnail and audits the thumbnail blob (copies workspace-downloads 668)', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const assetId = await attachedFile(fetch, alex, photoFile());
    const thumb = jpegBytes(200, 150);
    expect((await putThumbnail(fetch, alex, assetId, thumb)).status).toBe(200);
    const version = store.workspaceFiles.versionsByAsset.get(assetId)!;
    const link = await makeLink(fetch, alex, assetId);

    const res = await linkDownload(fetch, jordan, { token: link.token, variant: 'thumbnail', disposition: 'inline' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { url: string; filename: string; sizeBytes: number };
    expect(body.filename).toBe('thumbnail.jpg');
    expect(body.sizeBytes).toBe(thumb.byteLength);
    const signed = store.chat.downloadTokens.get(new URL(body.url).searchParams.get('token')!)!;
    expect(signed.disposition).toBe('inline');
    expect(signed.responseContentType).toBe('image/jpeg');
    const issuedBlobs = store.auditLogs
      .filter((row) => row.action === 'blob.download_issued' && row.metadata?.shareLinkId === link.id)
      .map((row) => row.objectId);
    expect(issuedBlobs).toEqual([version.thumbnailBlobId!]);
  });

  test('a guest downloads through a members-and-guests link', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const assetId = await attachedFile(fetch, alex, textFile());
    const link = await makeLink(fetch, alex, assetId, 'members_and_guests');

    const res = await linkDownload(fetch, taylor, { token: link.token });
    expect(res.status).toBe(200);
    await res.text();
    expect(useRows(store, link.id)).toBe(1);
    expect(issuedForLink(store, link.id)).toBe(1);
  });
});
