// What file versions cost in storage, and what the demo's retention rule deletes.
import { describe, expect, test } from 'bun:test';
import { cancelBlob } from '../../api/clients/blobs';
import { createFileVersion, getFileVersionDownload, listFileVersions, restoreFileVersion, setFileVersionPin } from '../../api/clients/fileVersions';
import { newFile, newPhoto, newVersion, ORG, readyVersionBlob, world, jpegBytes, refusedAs } from './fileVersionsHarness';

const DAY = 24 * 60 * 60 * 1000;

async function threeSizes() {
  const w = world();
  const alex = await w.signIn('alex');
  // 3, 5 and 7 bytes: each sum names exactly which versions it counted.
  const file = await newFile(alex, { filename: 'first.pdf', text: 'aaa' });
  const second = await newVersion(alex, file.id, { filename: 'second.pdf', text: 'bbbbb' });
  const third = await newVersion(alex, file.id, { filename: 'third.pdf', text: 'ccccccc' });
  const figures = () => {
    const { activeBytes, trashBytes, reservedBytes } = w.store.workspaceFiles.storageFigures(w.store, ORG);
    return [activeBytes, trashBytes, reservedBytes];
  };
  return { ...w, alex, file, figures, firstId: file.currentVersion!.id, second, third };
}

describe('storage', () => {
  test('old versions count, and a restore adds nothing', async () => {
    const { alex, file, figures, firstId, third } = await threeSizes();
    expect(figures()).toEqual([15, 0, 0]);
    await restoreFileVersion(alex.transport, file.id, firstId, third.version.id);
    expect(figures()).toEqual([15, 0, 0]);
  });

  test('a restore is audited as one, with the number it came from', async () => {
    const { alex, file, firstId, third, store } = await threeSizes();
    await restoreFileVersion(alex.transport, file.id, firstId, third.version.id);
    const actions = store.auditLogs.filter((row) => row.action.startsWith('workspace.file_version_'));
    expect(actions.map((row) => row.action.slice('workspace.file_version_'.length))).toEqual(['created', 'created', 'created', 'restored']);
    expect(actions[3].metadata).toMatchObject({ versionNumber: 4, restoredFromVersion: 1 });
  });

  test('keeping a version and letting it go are audited with its number, bytes and size', async () => {
    const { alex, file, firstId, store } = await threeSizes();
    await setFileVersionPin(alex.transport, file.id, firstId, true);
    await setFileVersionPin(alex.transport, file.id, firstId, false);
    const rows = store.auditLogs.filter((row) => row.action.endsWith('pinned'));
    const facts = { versionNumber: 1, blobId: expect.any(String), sizeBytes: 3 };
    expect(rows.map((row) => [row.action, row.metadata])).toEqual([
      ['workspace.file_version_pinned', facts],
      ['workspace.file_version_unpinned', facts],
    ]);
  });

  test('an upload whose bytes were shared can become another file, and counts there', async () => {
    const { alex, file, figures } = await threeSizes();
    const other = await newFile(alex, { filename: 'other.pdf', text: 'dd' });
    const blobId = await readyVersionBlob(alex, file.id, { filename: 'again.pdf', text: 'aaa' });
    await createFileVersion(alex.transport, file.id, blobId);
    expect(figures()).toEqual([17, 0, 0]);
    const made = await createFileVersion(alex.transport, other.id, blobId);
    expect(made.version).toMatchObject({ versionNumber: 2, filename: 'again.pdf', sizeBytes: 3 });
    expect(figures()).toEqual([20, 0, 0]);
  });

  test('the bytes of every version of a trashed file count as trashed, and purge drops them', async () => {
    const { alex, file, figures } = await threeSizes();
    const asset = `/v1/workspace/assets/${file.id}`;
    await alex.transport.request({ method: 'POST', path: `${asset}/trash` });
    expect(figures()).toEqual([0, 15, 0]);
    await alex.fetch(asset, { method: 'DELETE' });
    expect(figures()).toEqual([0, 0, 0]);
  });

  test('a duplicate starts again at 1, unpinned, with the current name and no history', async () => {
    const { alex, file, figures, third, store } = await threeSizes();
    await setFileVersionPin(alex.transport, file.id, third.version.id, true);
    const copy = await alex.transport.request<{ id: string }>({
      method: 'POST',
      path: `/v1/workspace/assets/${file.id}/duplicate`,
      body: {},
    });
    const { data, pinnedCount } = await listFileVersions(alex.transport, copy.id);
    expect(data).toEqual([
      expect.objectContaining({ versionNumber: 1, filename: 'third.pdf', isPinned: false, restoredFromVersion: null }),
    ]);
    expect(pinnedCount).toBe(0);
    expect(figures()).toEqual([15, 0, 0]);
    expect(store.workspaceFiles.history.past.has(copy.id)).toBe(false);
  });

  test('the same bytes add nothing: the new row points at the older blob', async () => {
    const { alex, file, figures, store } = await threeSizes();
    const blobId = await readyVersionBlob(alex, file.id, { filename: 'again.pdf', text: 'aaa' });
    expect(figures()).toEqual([15, 0, 3]);
    const made = await createFileVersion(alex.transport, file.id, blobId);
    expect(figures()).toEqual([15, 0, 0]);
    expect(made.version).toMatchObject({ versionNumber: 4, filename: 'again.pdf', sizeBytes: 3 });
    const rows = store.workspaceFiles.history.of(file.id);
    expect(rows[0].blobId).toBe(rows[3].blobId);
    expect(store.workspaceFiles.reclaimCount(ORG, blobId)).toBe(1);
    // A repeat of the request still finds its version, and a cancel of the upload takes nothing.
    expect((await createFileVersion(alex.transport, file.id, blobId)).version.id).toBe(made.version.id);
    await cancelBlob(alex.transport, blobId);
    expect(store.workspaceFiles.reclaimCount(ORG, blobId)).toBe(1);
    expect(figures()).toEqual([15, 0, 0]);
  });

  test('the same bytes need no room', async () => {
    const { alex, file, store } = await threeSizes();
    const blobId = await readyVersionBlob(alex, file.id, { text: 'bbbbb' });
    store.workspaceFiles.reservations.delete(blobId);
    store.workspaceFiles.orgQuotaBytes.set(ORG, 0);
    expect((await createFileVersion(alex.transport, file.id, blobId)).version.versionNumber).toBe(4);
  });

  test('a thumbnail counts once however many versions point at it', async () => {
    const w = world();
    const alex = await w.signIn('alex');
    const photo = await newPhoto(alex);
    const picture = jpegBytes(100, 100);
    await alex.fetch(`/v1/workspace/assets/${photo.id}/thumbnail`, {
      method: 'PUT',
      headers: { 'content-type': 'image/jpeg' },
      body: picture,
    });
    const before = w.store.workspaceFiles.usedBytes(w.store, ORG);
    const made = await newVersion(alex, photo.id, { text: jpegBytes(800, 500), contentType: 'image/jpeg' });
    await restoreFileVersion(alex.transport, photo.id, photo.currentVersion!.id, made.version.id);
    expect(w.store.workspaceFiles.usedBytes(w.store, ORG)).toBe(before + jpegBytes(800, 500).byteLength);
  });
});

describe('retention', () => {
  const numbers = async (alex: { transport: Parameters<typeof listFileVersions>[0] }, assetId: string) =>
    (await listFileVersions(alex.transport, assetId, { limit: 100 })).data.map((v) => v.versionNumber);

  test('an old version goes 30 days after it was superseded, with its bytes; current and pinned stay', async () => {
    const { alex, file, figures, firstId, store } = await threeSizes();
    await setFileVersionPin(alex.transport, file.id, firstId, true);
    const start = Date.now();
    store.nowMs = () => start + 29 * DAY;
    expect(await numbers(alex, file.id)).toEqual([3, 2, 1]);
    store.nowMs = () => start + 31 * DAY;
    expect(await numbers(alex, file.id)).toEqual([3, 1]);
    expect(figures()).toEqual([10, 0, 0]);
  });

  test('an aged version is not served: the download applies the rule first', async () => {
    const { alex, file, figures, firstId, store } = await threeSizes();
    const start = Date.now();
    store.nowMs = () => start + 31 * DAY;
    expect(await refusedAs(getFileVersionDownload(alex.transport, file.id, firstId))).toEqual([404, 'not_found']);
    expect(figures()).toEqual([7, 0, 0]);
  });

  test('an upload starts when the rule frees the room it needs', async () => {
    const { alex, file, figures, store } = await threeSizes();
    store.workspaceFiles.orgQuotaBytes.set(ORG, 15);
    const start = Date.now();
    store.nowMs = () => start + 31 * DAY;
    await readyVersionBlob(alex, file.id, { text: 'dddd' });
    expect(figures()).toEqual([7, 0, 4]);
  });

  test('each file the rule deletes from gets one audit row with what it freed', async () => {
    const { alex, file, firstId, third, store } = await threeSizes();
    await restoreFileVersion(alex.transport, file.id, firstId, third.version.id);
    const other = await newFile(alex, { filename: 'other.pdf', text: 'dd' });
    await newVersion(alex, other.id, { filename: 'other.pdf', text: 'eeee' });
    const start = Date.now();
    store.nowMs = () => start + 31 * DAY;
    for (const id of [file.id, other.id, file.id]) await listFileVersions(alex.transport, id);
    const rows = store.auditLogs.filter((row) => row.action === 'workspace.file_versions_thinned');
    // The restored version still holds the first one's bytes, so they are not freed.
    expect(rows.map((row) => [row.objectId, row.metadata])).toEqual([
      [file.id, { versionNumbers: [1, 2, 3], count: 3, freedBytes: 12 }],
      [other.id, { versionNumbers: [1], count: 1, freedBytes: 2 }],
    ]);
  });

  test('a version unpinned less than 24 hours ago stays', async () => {
    const { alex, file, firstId, store } = await threeSizes();
    await setFileVersionPin(alex.transport, file.id, firstId, true);
    const start = Date.now();
    store.nowMs = () => start + 40 * DAY;
    const { version } = await setFileVersionPin(alex.transport, file.id, firstId, false);
    expect(Date.parse(version.keptUntil!)).toBe(start + 41 * DAY);
    store.nowMs = () => start + 40 * DAY + DAY - 1000;
    expect(await numbers(alex, file.id)).toEqual([3, 1]);
    store.nowMs = () => start + 41 * DAY;
    expect(await numbers(alex, file.id)).toEqual([3]);
  });

  test('only the 100 newest unpinned old versions stay', async () => {
    const { alex, file, store } = await threeSizes();
    const [current, previous] = store.workspaceFiles.history.of(file.id);
    const filler = (versionNumber: number, isPinned = false) => ({
      ...previous,
      id: crypto.randomUUID(),
      versionNumber,
      isPinned,
    });
    // One pinned row beneath 101 unpinned ones: it takes no place among the 100.
    const old = [filler(1, true), ...Array.from({ length: 101 }, (_, index) => filler(index + 2))];
    store.workspaceFiles.history.past.set(file.id, old);
    current.versionNumber = 103;
    const kept = store.workspaceFiles.history;
    await listFileVersions(alex.transport, file.id);
    expect(kept.of(file.id)).toHaveLength(102);
    expect(kept.of(file.id).map((v) => v.versionNumber).slice(-2)).toEqual([3, 1]);
  });

  test('a trashed file loses no version', async () => {
    const { alex, file, figures, store } = await threeSizes();
    await alex.transport.request({ method: 'POST', path: `/v1/workspace/assets/${file.id}/trash` });
    const start = Date.now();
    store.nowMs = () => start + 60 * DAY;
    await listFileVersions(alex.transport, file.id).catch(() => undefined);
    expect(figures()).toEqual([0, 15, 0]);
  });
});
