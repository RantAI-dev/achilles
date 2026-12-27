// The demo door of the file version routes: each route, and each refusal in the contract's order.
import { describe, expect, test } from 'bun:test';
import { cancelBlob } from '../../api/clients/blobs';
import {
  createFileVersion,
  getFileVersionDownload,
  initFileVersionUpload,
  listFileVersions,
  restoreFileVersion,
  setFileVersionPin,
} from '../../api/clients/fileVersions';
import {
  attachWorkspaceFile,
  getAssetDownload,
  getShareLinkDownload,
  setAssetThumbnail,
} from '../../api/clients/workspaceFiles';
import { createDemoFetchWithStore } from '../transport';
import { DemoStore } from '../store';
import { encodeWorkspaceCursor, listScope } from '../workspaceLists';
import {
  COMPANY_SPACE,
  ENGINEERING_SPACE,
  SEEDED_DOC,
  jpegBytes,
  newFile,
  newPhoto,
  newVersion,
  ORG,
  readyVersionBlob,
  refusal,
  refusedAs,
  world,
  type Person,
} from './fileVersionsHarness';

const UNKNOWN = '00000000-0000-4000-8000-00000000abcd';
const UPLOAD = { filename: 'a.pdf', contentType: 'application/pdf', sizeBytes: 3, sha256: 'a'.repeat(64) };

/** One valid request per route, against the given file. */
function everyRoute(person: Person, assetId: string): [string, () => Promise<unknown>][] {
  const t = person.transport;
  return [
    ['upload start', () => initFileVersionUpload(t, assetId, UPLOAD)],
    ['new version', () => createFileVersion(t, assetId, UNKNOWN)],
    ['list', () => listFileVersions(t, assetId)],
    ['restore', () => restoreFileVersion(t, assetId, UNKNOWN, UNKNOWN)],
    ['pin', () => setFileVersionPin(t, assetId, UNKNOWN, true)],
    ['download', () => getFileVersionDownload(t, assetId, UNKNOWN)],
  ];
}

async function expectEveryRoute(person: Person, assetId: string, expected: [number, string]): Promise<void> {
  for (const [name, send] of everyRoute(person, assetId)) {
    expect([name, ...(await refusedAs(send()))]).toEqual([name, ...expected]);
  }
}

async function twoVersions() {
  const w = world();
  const alex = await w.signIn('alex');
  const file = await newFile(alex, { filename: 'v1.pdf', text: 'one' });
  const second = await newVersion(alex, file.id, { filename: 'v2.pdf', text: 'two two' });
  const firstId = file.currentVersion!.id;
  return { ...w, alex, file, second, firstId };
}

describe('the order of refusals', () => {
  test('no session is 401 before anything else', async () => {
    const fetch = createDemoFetchWithStore(new DemoStore(), { browserSession: false });
    const res = await fetch(`/v1/workspace/assets/nope/versions`);
    expect(res.status).toBe(401);
  });

  test('a malformed id, body or query is 400 before the file is looked up', async () => {
    const alex = await world().signIn('alex');
    const t = alex.transport;
    const fields = async (promise: Promise<unknown>) => {
      const error = await refusal(promise);
      return [error.status, error.fieldErrors.map((f) => f.field)];
    };
    expect(await fields(listFileVersions(t, 'nope'))).toEqual([400, ['/assetId']]);
    expect(await fields(setFileVersionPin(t, UNKNOWN, 'nope', true))).toEqual([400, ['/versionId']]);
    expect(await fields(createFileVersion(t, UNKNOWN, 'nope'))).toEqual([400, ['/blobId']]);
    expect(await fields(restoreFileVersion(t, UNKNOWN, UNKNOWN, 'nope'))).toEqual([400, ['/expectedCurrentVersionId']]);
    expect(await fields(listFileVersions(t, UNKNOWN, { limit: 0 }))).toEqual([400, ['/limit']]);
    expect(await fields(listFileVersions(t, UNKNOWN, { cursor: 'junk' }))).toEqual([400, ['/cursor']]);
    expect(await fields(getFileVersionDownload(t, UNKNOWN, UNKNOWN, { variant: 'x' as 'file' }))).toEqual([400, ['/variant']]);
    expect((await refusal(initFileVersionUpload(t, UNKNOWN, { ...UPLOAD, sizeBytes: 0 }))).status).toBe(400);
  });

  test('every body refuses an unknown field', async () => {
    const { alex, file, firstId } = await twoVersions();
    const base = `/v1/workspace/assets/${file.id}/versions`;
    const bodies: [string, string, unknown][] = [
      ['POST', `${base}/uploads`, { ...UPLOAD, spaceId: null }],
      ['POST', base, { blobId: UNKNOWN, extra: 1 }],
      ['POST', `${base}/${firstId}/restore`, { expectedCurrentVersionId: UNKNOWN, extra: 1 }],
      ['PATCH', `${base}/${firstId}`, { isPinned: true, extra: 1 }],
    ];
    for (const [method, path, body] of bodies) {
      expect((await refusal(alex.transport.request({ method: method as 'POST', path, body }))).status).toBe(400);
    }
  });

  test('a file the caller cannot see is 404, a guest without access too', async () => {
    const w = world();
    const alex = await w.signIn('alex');
    const file = await newFile(alex, { text: 'private' });
    await expectEveryRoute(await w.signIn('jordan'), file.id, [404, 'not_found']);
    await expectEveryRoute(await w.signIn('taylor'), file.id, [404, 'not_found']);
  });

  test('a viewer is 403, something that is not a file 409 conflict, a trashed file 409 asset_trashed', async () => {
    const w = world();
    const alex = await w.signIn('alex');
    const handbook = await newFile(alex, { text: 'policy' }, COMPANY_SPACE);
    await expectEveryRoute(await w.signIn('jordan'), handbook.id, [403, 'permission_denied']);
    await expectEveryRoute(alex, SEEDED_DOC, [409, 'conflict']);
    await alex.transport.request({ method: 'POST', path: `/v1/workspace/assets/${handbook.id}/trash` });
    await expectEveryRoute(alex, handbook.id, [409, 'asset_trashed']);
  });
});

describe('a new version', () => {
  test('moves the file forward in time, also twice within one millisecond', async () => {
    const w = world();
    const now = Date.now();
    w.store.nowMs = () => now;
    const alex = await w.signIn('alex');
    const file = await newFile(alex, { filename: 'v1.pdf', text: 'one' });
    const times = [file.updatedAt];
    for (const text of ['two', 'three']) times.push((await newVersion(alex, file.id, { filename: 'next.pdf', text })).asset.updatedAt);
    expect(times.map((time) => Date.parse(time) - now)).toEqual([0, 1, 2]);
  });

  test('starts with no-store, becomes current and leaves the file where and whose it was', async () => {
    const w = world();
    const alex = await w.signIn('alex');
    const file = await newFile(alex, { filename: 'v1.pdf', text: 'one' }, ENGINEERING_SPACE);
    const started = await alex.fetch(`/v1/workspace/assets/${file.id}/versions/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(UPLOAD),
    });
    expect([started.status, started.headers.get('cache-control')]).toEqual([201, 'no-store']);

    const made = await newVersion(alex, file.id, { filename: 'v2.pdf', text: 'two two' });
    expect(made.version).toMatchObject({
      versionNumber: 2,
      filename: 'v2.pdf',
      sizeBytes: 7,
      isCurrent: true,
      isPinned: false,
      restoredFromVersion: null,
      supersededAt: null,
      keptUntil: null,
    });
    expect(made.asset).toMatchObject({ id: file.id, title: file.title, owner: file.owner, space: file.space });
    expect(made.asset.currentVersion).toMatchObject({ id: made.version.id, versionNumber: 2, filename: 'v2.pdf' });
  });

  test('two people both succeed, one after the other', async () => {
    const w = world();
    const alex = await w.signIn('alex');
    const jordan = await w.signIn('jordan');
    const file = await newFile(alex, { text: 'one' }, ENGINEERING_SPACE);
    const mine = await readyVersionBlob(alex, file.id, { text: 'from alex' });
    const theirs = await readyVersionBlob(jordan, file.id, { text: 'from jordan' });
    expect((await createFileVersion(jordan.transport, file.id, theirs)).version.versionNumber).toBe(2);
    expect((await createFileVersion(alex.transport, file.id, mine)).version.versionNumber).toBe(3);
    const { data } = await listFileVersions(alex.transport, file.id);
    expect(data.map((v) => v.createdBy?.displayName)).toEqual(['Alex Morgan', 'Jordan Lee', 'Alex Morgan']);
  });

  test('the same blob sent again answers 200 with the version it made', async () => {
    const { alex, file } = await twoVersions();
    const blobId = await readyVersionBlob(alex, file.id, { text: 'third' });
    const send = () =>
      alex.fetch(`/v1/workspace/assets/${file.id}/versions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ blobId }),
      });
    const first = await send();
    const again = await send();
    expect([first.status, again.status]).toEqual([201, 200]);
    expect((await again.json()).version.id).toBe((await first.json()).version.id);
    expect((await listFileVersions(alex.transport, file.id)).data).toHaveLength(3);
  });

  test("an unknown or another person's blob is 404; a pending or used one is 409", async () => {
    const w = world();
    const alex = await w.signIn('alex');
    const jordan = await w.signIn('jordan');
    const file = await newFile(alex, { text: 'one' }, ENGINEERING_SPACE);
    const theirs = await readyVersionBlob(jordan, file.id, { text: 'theirs' });
    const pending = (await initFileVersionUpload(alex.transport, file.id, UPLOAD)).blob.id;
    const used = await readyVersionBlob(alex, file.id, { text: 'attached elsewhere' });
    await attachWorkspaceFile(alex.transport, { blobId: used });
    expect(await refusedAs(createFileVersion(alex.transport, file.id, UNKNOWN))).toEqual([404, 'not_found']);
    expect(await refusedAs(createFileVersion(alex.transport, file.id, theirs))).toEqual([404, 'not_found']);
    expect(await refusedAs(createFileVersion(alex.transport, file.id, pending))).toEqual([409, 'conflict']);
    expect(await refusedAs(createFileVersion(alex.transport, file.id, used))).toEqual([409, 'conflict']);
    // The blob of the first upload is in use by this very file: no new-version request made it.
    const firstBlob = w.store.workspaceFiles.versionsByAsset.get(file.id)!.blobId;
    expect(await refusedAs(createFileVersion(alex.transport, file.id, firstBlob))).toEqual([409, 'conflict']);
  });

  test('no room refuses the upload start, reserves nothing and keeps the current version', async () => {
    const { alex, file, second, store } = await twoVersions();
    store.workspaceFiles.orgQuotaBytes.set(ORG, store.workspaceFiles.usedBytes(store, ORG));
    expect(await refusedAs(initFileVersionUpload(alex.transport, file.id, UPLOAD))).toEqual([409, 'workspace_storage_limit_reached']);
    expect(store.workspaceFiles.reservations.size).toBe(0);
    expect(store.workspaceFiles.versionsByAsset.get(file.id)!.id).toBe(second.version.id);
    const huge = { ...UPLOAD, sizeBytes: 200_000_000 };
    expect(await refusedAs(initFileVersionUpload(alex.transport, file.id, huge))).toEqual([413, 'payload_too_large']);
  });

  test('an unreserved blob with no room is 409 at the version', async () => {
    const { alex, file, store } = await twoVersions();
    const blobId = await readyVersionBlob(alex, file.id, { text: 'a long third version' });
    store.workspaceFiles.reservations.delete(blobId);
    store.workspaceFiles.orgQuotaBytes.set(ORG, store.workspaceFiles.usedBytes(store, ORG));
    expect(await refusedAs(createFileVersion(alex.transport, file.id, blobId))).toEqual([409, 'workspace_storage_limit_reached']);
  });
});

describe('the list', () => {
  test('is newest first, in pages, with the pinned count and limit', async () => {
    const { alex, file, firstId } = await twoVersions();
    await newVersion(alex, file.id, { text: 'three' });
    await setFileVersionPin(alex.transport, file.id, firstId, true);
    const first = await listFileVersions(alex.transport, file.id, { limit: 2 });
    expect(first.data.map((v) => v.versionNumber)).toEqual([3, 2]);
    expect([first.pinnedCount, first.pinLimit]).toEqual([1, 200]);
    const rest = await listFileVersions(alex.transport, file.id, { limit: 2, cursor: first.nextCursor });
    expect(rest.data.map((v) => v.versionNumber)).toEqual([1]);
    expect(rest.nextCursor).toBeNull();
    expect(first.data[1].supersededAt).not.toBeNull();
    const age = Date.parse(first.data[1].keptUntil!) - Date.parse(first.data[1].supersededAt!);
    expect(age).toBe(30 * 24 * 60 * 60 * 1000);
    expect(rest.data[0].keptUntil).toBeNull();
  });

  test('a well-formed cursor whose key is not a positive whole number is 400 on /cursor', async () => {
    const alex = await world().signIn('alex');
    const file = await newFile(alex, { text: 'one' });
    const scope = listScope({ list: 'file-versions', assetId: file.id });
    for (const k of [['junk'], ['2.5'], ['0'], []]) {
      const cursor = encodeWorkspaceCursor(scope, { k, id: file.currentVersion!.id });
      const error = await refusal(listFileVersions(alex.transport, file.id, { cursor }));
      expect([k, error.status, error.fieldErrors.map((f) => f.field)]).toEqual([k, 400, ['/cursor']]);
    }
  });

  test('a version of a deleted account names nobody', async () => {
    const { alex, file, store } = await twoVersions();
    store.workspaceFiles.history.of(file.id)[1].createdBy = UNKNOWN;
    expect((await listFileVersions(alex.transport, file.id)).data[1].createdBy).toBeNull();
  });
});

describe('restore', () => {
  test('makes a new current version with the old bytes and name, even with no room', async () => {
    const { alex, file, second, firstId, store } = await twoVersions();
    await setFileVersionPin(alex.transport, file.id, firstId, true);
    store.workspaceFiles.orgQuotaBytes.set(ORG, 0);
    const restored = await restoreFileVersion(alex.transport, file.id, firstId, second.version.id);
    expect(restored.version).toMatchObject({
      versionNumber: 3,
      filename: 'v1.pdf',
      sizeBytes: 3,
      restoredFromVersion: 1,
      isPinned: false,
      isCurrent: true,
      createdBy: { displayName: 'Alex Morgan' },
    });
    expect(restored.asset.currentVersion!.id).toBe(restored.version.id);
  });

  test('refuses the current one, an old expectation and a version that is gone', async () => {
    const { alex, file, second, firstId } = await twoVersions();
    const t = alex.transport;
    expect(await refusedAs(restoreFileVersion(t, file.id, second.version.id, second.version.id))).toEqual([409, 'conflict']);
    expect(await refusedAs(restoreFileVersion(t, file.id, firstId, firstId))).toEqual([409, 'conflict']);
    expect(await refusedAs(restoreFileVersion(t, file.id, UNKNOWN, second.version.id))).toEqual([404, 'not_found']);
  });
});

describe('pin', () => {
  test('pins any version, the current one too, and the same value again changes nothing', async () => {
    const { alex, file, second } = await twoVersions();
    const pinned = await setFileVersionPin(alex.transport, file.id, second.version.id, true);
    expect(pinned).toMatchObject({ pinnedCount: 1, pinLimit: 200, version: { isPinned: true, isCurrent: true } });
    expect(await setFileVersionPin(alex.transport, file.id, second.version.id, true)).toEqual(pinned);
    expect((await setFileVersionPin(alex.transport, file.id, second.version.id, false)).pinnedCount).toBe(0);
    expect(await refusedAs(setFileVersionPin(alex.transport, file.id, UNKNOWN, true))).toEqual([404, 'not_found']);
  });

  test('a file with 200 pinned versions takes no more', async () => {
    const { alex, file, store, firstId } = await twoVersions();
    const [current, first] = store.workspaceFiles.history.of(file.id);
    const copies = Array.from({ length: 200 }, () => ({ ...first, id: crypto.randomUUID(), isPinned: true }));
    store.workspaceFiles.history.past.set(file.id, [...copies, first]);
    expect(await refusedAs(setFileVersionPin(alex.transport, file.id, firstId, true))).toEqual([409, 'conflict']);
    expect(await refusedAs(setFileVersionPin(alex.transport, file.id, current.id, true))).toEqual([409, 'conflict']);
    expect((await setFileVersionPin(alex.transport, file.id, copies[0].id, false)).pinnedCount).toBe(199);
    expect((await setFileVersionPin(alex.transport, file.id, firstId, true)).pinnedCount).toBe(200);
  });
});

describe('downloads and names', () => {
  async function disposition(person: Person, url: string): Promise<string> {
    const res = await person.fetch(url);
    expect(res.status).toBe(200);
    return res.headers.get('content-disposition')!;
  }

  test('each download and a share link serve the version\'s own filename', async () => {
    const { alex, file, firstId } = await twoVersions();
    const t = alex.transport;
    const old = await getFileVersionDownload(t, file.id, firstId);
    expect([old.filename, old.sizeBytes]).toEqual(['v1.pdf', 3]);
    expect(await disposition(alex, old.url)).toContain('attachment; filename="v1.pdf"');
    expect((await getAssetDownload(t, file.id)).filename).toBe('v2.pdf');
    const link = await t.request<{ token: string }>({
      method: 'POST',
      path: `/v1/workspace/assets/${file.id}/share-links`,
      body: { role: 'viewer', audience: 'members' },
    });
    const shared = await getShareLinkDownload(t, { token: link.token });
    expect(shared.filename).toBe('v2.pdf');
    expect(await disposition(alex, shared.url)).toContain('v2.pdf');
    const answer = await alex.fetch(`/v1/workspace/assets/${file.id}/versions/${firstId}/download`);
    expect(answer.headers.get('cache-control')).toBe('no-store');
  });

  test('a version that shares an older blob is downloaded under its own name', async () => {
    const w = world();
    const alex = await w.signIn('alex');
    const file = await newFile(alex, { filename: 'draft.pdf', text: 'aaa' });
    await newVersion(alex, file.id, { filename: 'other.pdf', text: 'bbbbb' });
    const { version } = await newVersion(alex, file.id, { filename: 'final.pdf', text: 'aaa' });
    const [current, , first] = w.store.workspaceFiles.history.of(file.id);
    expect(current.blobId).toBe(first.blobId);
    const download = await getFileVersionDownload(alex.transport, file.id, version.id);
    expect(download.filename).toBe('final.pdf');
    expect(await disposition(alex, download.url)).toContain('filename="final.pdf"');
    expect((await getAssetDownload(alex.transport, file.id)).filename).toBe('final.pdf');
  });

  test('a thumbnail belongs to the current version and keeps its own name', async () => {
    const w = world();
    const alex = await w.signIn('alex');
    const t = alex.transport;
    const photo = await newPhoto(alex);
    const firstId = photo.currentVersion!.id;
    const picture = () => new Blob([jpegBytes(100, 100)], { type: 'image/jpeg' });
    await setAssetThumbnail(t, photo.id, firstId, picture());
    const made = await newVersion(alex, photo.id, { filename: 'b.jpg', text: jpegBytes(800, 500), contentType: 'image/jpeg' });
    expect(made.version.hasThumbnail).toBe(false);
    expect(await refusedAs(setAssetThumbnail(t, photo.id, firstId, picture()))).toEqual([409, 'conflict']);
    expect(await refusedAs(getFileVersionDownload(t, photo.id, made.version.id, { variant: 'thumbnail' }))).toEqual([404, 'not_found']);
    const thumbnail = await getFileVersionDownload(t, photo.id, firstId, { variant: 'thumbnail' });
    expect(thumbnail.filename).toBe('thumbnail.jpg');

    // A restored version shares the old thumbnail: replacing it must leave the old version's copy.
    const restored = await restoreFileVersion(t, photo.id, firstId, made.version.id);
    expect(restored.version.hasThumbnail).toBe(true);
    await setAssetThumbnail(t, photo.id, restored.version.id, new Blob([jpegBytes(90, 90)], { type: 'image/jpeg' }));
    const kept = await getFileVersionDownload(t, photo.id, firstId, { variant: 'thumbnail' });
    expect((await alex.fetch(kept.url)).status).toBe(200);
  });

  test('cancelling a blob a version holds is 409', async () => {
    const { alex, file, store } = await twoVersions();
    const [, first] = store.workspaceFiles.history.of(file.id);
    expect(await refusedAs(cancelBlob(alex.transport, first.blobId))).toEqual([409, 'conflict']);
  });
});
