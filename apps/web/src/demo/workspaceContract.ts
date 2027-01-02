import { randomUuid } from '../lib/randomUuid';
import type { DemoStore } from './store';
import { guestSpaceKey, starKey } from './workspaceStore';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The setup the workspace contract suites do behind the API, for the demo target (tests/contract/
 * workspace-fixtures.ts). Each method writes the demo store the way the server's SQL writes its tables.
 */
export function createWorkspaceContractHook(store: DemoStore) {
  const ws = store.workspace;
  return {
    /** The demo derives every org's access from memberships when it reads, so there is nothing to sync. */
    syncOrgTuples(_orgId: string): void {},
    /** Sets the trash pair; like the SQL, it leaves updatedAt alone. */
    trashAsset(assetId: string): void {
      const asset = ws.assets.get(assetId);
      if (!asset) throw new Error(`no asset ${assetId} to trash`);
      const now = Date.now();
      asset.trashedAt = new Date(now).toISOString();
      asset.purgeAt = new Date(now + THIRTY_DAYS_MS).toISOString();
    },
    starAssetBehindApi(orgId: string, userId: string, assetId: string): void {
      ws.stars.add(starKey(orgId, userId, assetId));
    },
    setAssetsUpdatedAt(assetIds: string[], isoTime: string): void {
      for (const assetId of assetIds) {
        const asset = ws.assets.get(assetId);
        if (!asset) throw new Error(`no asset ${assetId} to date`);
        asset.updatedAt = isoTime;
      }
    },
    /** Sets one trashed asset's trash timestamps, so a suite can order the Trash view exactly. */
    setTrashedAt(assetId: string, isoTime: string): void {
      const asset = ws.assets.get(assetId);
      if (!asset) throw new Error(`no asset ${assetId} to date`);
      asset.trashedAt = isoTime;
      asset.purgeAt = new Date(Date.parse(isoTime) + THIRTY_DAYS_MS).toISOString();
    },
    /** Deletes one Space row, leaving its assets pointing at nothing, as a deleted Space would. */
    deleteSpace(spaceId: string): void {
      if (!ws.spaces.delete(spaceId)) throw new Error(`no space ${spaceId} to delete`);
    },
    /** Sets one link's expiry; like the SQL, it leaves everything else alone. */
    setShareLinkExpiresAt(linkId: string, isoTime: string): void {
      const link = ws.shareLinks.find((row) => row.id === linkId);
      if (!link) throw new Error(`no share link ${linkId} to date`);
      link.expiresAt = isoTime;
    },
    /** The org's ledger counters, derived the way the server's rows count them. */
    orgStorage(orgId: string): { activeBlobBytes: number; trashedBlobBytes: number; reservedBytes: number } {
      const figures = store.workspaceFiles.storageFigures(store, orgId);
      return { activeBlobBytes: figures.activeBytes, trashedBlobBytes: figures.trashBytes, reservedBytes: figures.reservedBytes };
    },
    /** Plants the org's counters exactly, as the suite's SQL writes the storage row. */
    setOrgStorage(orgId: string, activeBlobBytes: number, trashedBlobBytes: number, reservedBytes: number): void {
      const raw = store.workspaceFiles.rawFigures(store, orgId);
      store.workspaceFiles.ledgerAdjustments.set(orgId, {
        activeBytes: activeBlobBytes - raw.activeBytes,
        trashedBytes: trashedBlobBytes - raw.trashBytes,
        reservedBytes: reservedBytes - raw.reservedBytes,
      });
    },
    /** Makes a stored blob claim `sizeBytes`, as a lowered limit or a multipart upload would leave it. */
    setBlobSize(blobId: string, sizeBytes: number): void {
      const blob = store.chat.blobs.get(blobId);
      if (!blob) throw new Error(`no blob ${blobId} to size`);
      blob.sizeBytes = sizeBytes;
    },
    /** The reserved size for one blob, or null when it has no reservation row. */
    reservationSize(orgId: string, blobId: string): number | null {
      const reservation = store.workspaceFiles.reservations.get(blobId);
      return reservation && reservation.orgId === orgId ? reservation.sizeBytes : null;
    },
    /** Plants an already-expired reservation, as a crashed upload would leave behind. */
    insertExpiredReservation(orgId: string, blobId: string, sizeBytes: number): void {
      store.workspaceFiles.reservations.set(blobId, { orgId, blobId, sizeBytes, expiresAtMs: Date.now() - 60_000 });
    },
    /** Reservations still held for ready thumbnail blobs (filename `thumbnail.*`) in the org. */
    thumbnailReservationCount(orgId: string): number {
      let count = 0;
      for (const reservation of store.workspaceFiles.reservations.values()) {
        if (reservation.orgId !== orgId) continue;
        if (store.chat.blobs.get(reservation.blobId)?.filename.startsWith('thumbnail.')) count += 1;
      }
      return count;
    },
    /** Ready thumbnail blobs (`thumbnail.*` filenames) in the org. */
    thumbnailBlobCount(orgId: string): number {
      let count = 0;
      for (const blob of store.chat.blobs.values()) {
        if (blob.orgId === orgId && blob.filename.startsWith('thumbnail.')) count += 1;
      }
      return count;
    },
    /** The refs row for one blob, or null when no live or trashed version references it. */
    refsRow(orgId: string, blobId: string): { sizeBytes: number; liveRefCount: number; trashedRefCount: number } | null {
      let liveRefCount = 0;
      let trashedRefCount = 0;
      for (const version of store.workspaceFiles.history.all()) {
        if (version.orgId !== orgId) continue;
        const referenced = version.blobId === blobId || version.thumbnailBlobId === blobId;
        if (!referenced) continue;
        const asset = ws.assets.get(version.assetId);
        if (asset && asset.trashedAt !== null) trashedRefCount += 1;
        else liveRefCount += 1;
      }
      if (liveRefCount === 0 && trashedRefCount === 0) return null;
      const blob = store.chat.blobs.get(blobId);
      if (!blob) throw new Error(`no blob ${blobId} to count references for`);
      return { sizeBytes: blob.sizeBytes, liveRefCount, trashedRefCount };
    },
    /** Every file version of one asset, in insertion order. */
    fileVersionsOf(orgId: string, assetId: string) {
      return store.workspaceFiles.history
        .of(assetId)
        .filter((version) => version.orgId === orgId)
        .reverse()
        .map((version) => ({
          id: version.id,
          versionNumber: version.versionNumber,
          blobId: version.blobId,
          thumbnailBlobId: version.thumbnailBlobId,
          isPinned: version.isPinned,
          createdBy: version.createdBy,
        }));
    },
    /** The asset's current file version id, or null for a non-file asset. */
    assetCurrentVersionId(assetId: string): string | null {
      return store.workspaceFiles.versionsByAsset.get(assetId)?.id ?? null;
    },
    /** How many blob.reclaim jobs name this blob in this org. */
    reclaimJobCount(orgId: string, blobId: string): number {
      return store.workspaceFiles.reclaimCount(orgId, blobId);
    },
    /** Writes one conversation grant row, as a chat-created document's grant would leave it. */
    grantConversation(orgId: string, assetId: string, conversationId: string, role: 'viewer' | 'commenter' | 'editor', grantedBy: string): void {
      ws.grants.push({
        id: randomUuid(),
        orgId,
        assetId,
        subjectType: 'conversation',
        subjectId: conversationId,
        role,
        grantedBy,
        createdAt: new Date().toISOString(),
        seq: store.nextSeq(),
      });
    },
    /** Gives a guest viewer and editor tuples on one Space, as a space membership grant would. */
    grantGuestSpaceAccess(orgId: string, spaceId: string, guestUserId: string): void {
      ws.guestSpaceAccess.set(guestSpaceKey(orgId, spaceId, guestUserId), { viewer: true, editor: true });
    },
    /** Gives a guest one viewer or editor tuple on one Space. */
    grantGuestSpaceRelation(orgId: string, spaceId: string, guestUserId: string, relation: 'viewer' | 'editor'): void {
      const key = guestSpaceKey(orgId, spaceId, guestUserId);
      const held = ws.guestSpaceAccess.get(key) ?? { viewer: false, editor: false };
      ws.guestSpaceAccess.set(key, { ...held, [relation]: true });
    },
    /** The metadata of every workspace.file_version_created audit row in the org, oldest first. */
    fileVersionCreatedAudit(orgId: string): { blobId: string | null; versionNumber: string | null; sizeBytes: string | null }[] {
      return store.auditLogs
        .filter((row) => row.orgId === orgId && row.action === 'workspace.file_version_created')
        .map((row) => ({
          blobId: (row.metadata?.blobId as string | undefined) ?? null,
          versionNumber: row.metadata?.versionNumber === undefined ? null : String(row.metadata.versionNumber),
          sizeBytes: row.metadata?.sizeBytes === undefined ? null : String(row.metadata.sizeBytes),
        }));
    },
    /** Every blob.download_issued audit row for one blob: its actor and shareLinkId, oldest first. */
    downloadIssuedRows(orgId: string, blobId: string): { actorId: string | null; shareLinkId: string | null }[] {
      return store.auditLogs
        .filter((row) => row.orgId === orgId && row.action === 'blob.download_issued' && row.objectId === blobId)
        .map((row) => ({
          actorId: row.actorId ?? null,
          shareLinkId: (row.metadata?.shareLinkId as string | undefined) ?? null,
        }));
    },
    /** How many use rows a share link holds for one caller. */
    shareLinkUseCount(linkId: string, userId: string): number {
      return ws.shareLinkUses.filter((use) => use.linkId === linkId && use.userId === userId).length;
    },
  };
}
