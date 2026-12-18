import type { DemoStore } from './store';

/** The per-org Workspace storage quota a demo org starts with, in bytes. */
export const WORKSPACE_ORG_QUOTA_BYTES = 53_687_091_200;

/** One Drive file's current version: its bytes blob, its thumbnail blob, the version id assets carry. */
export interface FileVersionRecord {
  id: string;
  orgId: string;
  assetId: string;
  versionNumber: number;
  blobId: string;
  thumbnailBlobId: string | null;
  createdBy: string;
  createdAt: string;
}

/** Quota set aside by a Workspace upload-init until the blob attaches or expires. */
export interface UploadReservationRecord {
  orgId: string;
  blobId: string;
  sizeBytes: number;
  /** When the reservation stops counting; complete extends it (see handlers/blobs.ts). */
  expiresAtMs: number;
}

/**
 * Door 1's file versions, Workspace upload reservations and per-org quota. Uploaded bytes live
 * only in the demo store's memory (the chat blob store), so a reload loses every uploaded file
 * and its reservation with it.
 */
export class WorkspaceFilesStore {
  versionsByAsset = new Map<string, FileVersionRecord>();
  reservations = new Map<string, UploadReservationRecord>();
  /** Per-org quota in bytes; mutable so tests can force the storage-limit refusal. */
  orgQuotaBytes = new Map<string, number>();

  reset(): void {
    this.versionsByAsset.clear();
    this.reservations.clear();
    this.orgQuotaBytes.clear();
  }

  quotaFor(orgId: string): number {
    return this.orgQuotaBytes.get(orgId) ?? WORKSPACE_ORG_QUOTA_BYTES;
  }

  versionForBlob(orgId: string, blobId: string): FileVersionRecord | undefined {
    for (const version of this.versionsByAsset.values()) {
      if (version.orgId === orgId && version.blobId === blobId) return version;
    }
    return undefined;
  }

  /**
   * The bytes the storage ledger counts for one org: each referenced blob once (a duplicated
   * file shares its blob, so it counts once), plus each live reservation not yet attached.
   * An expired reservation counts nothing, as the server's prune would have removed it.
   */
  usedBytes(store: DemoStore, orgId: string): number {
    const counted = new Set<string>();
    let used = 0;
    for (const version of this.versionsByAsset.values()) {
      if (version.orgId !== orgId) continue;
      for (const blobId of [version.blobId, version.thumbnailBlobId]) {
        if (blobId === null || counted.has(blobId)) continue;
        counted.add(blobId);
        used += store.chat.blobs.get(blobId)?.sizeBytes ?? 0;
      }
    }
    const now = Date.now();
    for (const reservation of this.reservations.values()) {
      if (reservation.orgId !== orgId || counted.has(reservation.blobId)) continue;
      // The reservation's own expiry counts, not the blob's upload TTL: complete extends it.
      if (reservation.expiresAtMs <= now) continue;
      counted.add(reservation.blobId);
      used += reservation.sizeBytes;
    }
    return used;
  }

  /** Whether `sizeBytes` more fits inside the org quota beside what already counts. */
  fits(store: DemoStore, orgId: string, sizeBytes: number): boolean {
    return this.usedBytes(store, orgId) + sizeBytes <= this.quotaFor(orgId);
  }
}
