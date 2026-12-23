// Door 1's example version histories: a contract, a budget and a photo, edited by different people.
// The server's seed-dev does not read them.
import { roomMediaFixtureUrl } from './calendarRoomMediaStore';
import { NEW_VERSION_FACTS } from './fileVersionsStore';
import seeds from './fixtures/fileVersions.json';
import orgFixture from './fixtures/org.json';
import type { DemoStore } from './store';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Adds the seeded files and their histories to `store`, dated back from its clock. */
export function seedFileVersions(store: DemoStore): void {
  const nowMs = store.nowMs();
  const at = (daysAgo: number) => new Date(nowMs - daysAgo * DAY_MS).toISOString();
  const orgId = orgFixture.id;
  for (const file of seeds) {
    store.workspace.assets.set(file.assetId, {
      id: file.assetId,
      orgId,
      kind: 'file',
      title: file.title,
      ownerId: file.ownerId,
      spaceId: file.spaceId,
      trashedAt: null,
      purgeAt: null,
      createdAt: at(file.versions[0].daysAgo),
      updatedAt: at(file.versions[file.versions.length - 1].daysAgo),
      aiExcluded: false,
    });
    file.versions.forEach((seed, index) => {
      const text = 'text' in seed ? seed.text : undefined;
      const bytes = text === undefined ? null : new TextEncoder().encode(text);
      const createdAt = at(seed.daysAgo);
      store.chat.blobs.set(seed.blobId, {
        id: seed.blobId,
        orgId,
        ownerUserId: seed.createdBy,
        filename: seed.filename,
        contentType: seed.contentType,
        sizeBytes: bytes?.byteLength ?? ('sizeBytes' in seed ? seed.sizeBytes! : 0),
        sha256: seed.sha256,
        status: 'ready',
        createdAt,
        uploadedAt: createdAt,
        expiresAt: createdAt,
        expiresAtMs: Date.parse(createdAt),
        stagedBytes: null,
        finalBytes: bytes,
        detectedType: bytes === null ? seed.contentType : null,
        // A photo's bytes load on its first download, as the room photos do.
        sourceUrl: 'photo' in seed && seed.photo ? roomMediaFixtureUrl(seed.photo) : null,
      });
      store.workspaceFiles.history.push({
        ...NEW_VERSION_FACTS,
        id: seed.id,
        orgId,
        assetId: file.assetId,
        versionNumber: index + 1,
        blobId: seed.blobId,
        thumbnailBlobId: null,
        filename: seed.filename,
        createdBy: seed.createdBy,
        createdAt,
        isPinned: seed.isPinned,
        uploadedBlobId: seed.blobId,
      });
    });
  }
}
