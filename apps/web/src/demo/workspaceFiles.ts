import { FileVersionsStore, type FileVersionRecord } from './fileVersionsStore';
import { MultipartStore } from './multipartStore';
import type { DemoStore } from './store';

export type { FileVersionRecord };

/** The per-org Workspace storage quota a demo org starts with, in bytes. */
export const WORKSPACE_ORG_QUOTA_BYTES = 53_687_091_200;

/** One image registered on a Doc or Slide, as a `workspace_asset_images` row holds it. */
export interface AssetImageRecord {
  orgId: string;
  width: number;
  height: number;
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
  readonly history = new FileVersionsStore();
  /** Each file's current version, by asset id. */
  readonly versionsByAsset = this.history.current;
  reservations = new Map<string, UploadReservationRecord>();
  /** Registered images: asset id, then blob id. A registration alone never counts against quota. */
  imagesByAsset = new Map<string, Map<string, AssetImageRecord>>();
  /** Per-org quota in bytes; mutable so tests can force the storage-limit refusal. */
  orgQuotaBytes = new Map<string, number>();
  /**
   * Per-org ledger counters the derived figures do not know, added on top of them. The contract
   * hook plants them the way its SQL sets the server's `workspace_org_storage` row, so a suite can
   * put an org exactly at its limit; a prune of a planted expired reservation takes its bytes back
   * out of `reservedBytes`, as the server's prune moves the counter.
   */
  ledgerAdjustments = new Map<string, { activeBytes: number; trashedBytes: number; reservedBytes: number }>();
  /** Per-org blob.reclaim scheduling counts, keyed `${orgId}:${blobId}`, as the server's job rows count. */
  reclaimCounts = new Map<string, number>();
  readonly multipart = new MultipartStore();

  reset(): void {
    this.multipart.reset();
    this.history.reset();
    this.reservations.clear();
    this.imagesByAsset.clear();
    this.orgQuotaBytes.clear();
    this.ledgerAdjustments.clear();
    this.reclaimCounts.clear();
  }

  /** Schedules one blob.reclaim for a blob whose last reference went away. */
  recordReclaim(orgId: string, blobId: string): void {
    const key = `${orgId}:${blobId}`;
    this.reclaimCounts.set(key, (this.reclaimCounts.get(key) ?? 0) + 1);
  }

  reclaimCount(orgId: string, blobId: string): number {
    return this.reclaimCounts.get(`${orgId}:${blobId}`) ?? 0;
  }

  addImage(assetId: string, blobId: string, image: AssetImageRecord): void {
    const images = this.imagesByAsset.get(assetId) ?? new Map<string, AssetImageRecord>();
    this.imagesByAsset.set(assetId, images.set(blobId, image));
  }

  imageRegistered(orgId: string, blobId: string): boolean {
    for (const images of this.imagesByAsset.values()) {
      if (images.get(blobId)?.orgId === orgId) return true;
    }
    return false;
  }

  /** A duplicated Doc or Slide keeps the source's images. */
  copyImages(fromAssetId: string, toAssetId: string): void {
    const images = this.imagesByAsset.get(fromAssetId);
    if (images) this.imagesByAsset.set(toAssetId, new Map(images));
  }

  /**
   * Drops the org's expired reservations, as the server's prune does after a quota refusal
   * (storage/retry.rs): each one schedules a blob.reclaim and gives its planted bytes back to the
   * reserved counter. Returns the bytes the prune freed from that counter.
   */
  pruneExpiredReservations(orgId: string): number {
    const now = Date.now();
    let freed = 0;
    for (const [blobId, reservation] of this.reservations) {
      if (reservation.orgId !== orgId || reservation.expiresAtMs > now) continue;
      this.reservations.delete(blobId);
      this.recordReclaim(orgId, blobId);
      const adjustment = this.ledgerAdjustments.get(orgId);
      if (adjustment) {
        const before = adjustment.reservedBytes;
        adjustment.reservedBytes = Math.max(0, before - reservation.sizeBytes);
        freed += before - adjustment.reservedBytes;
      }
    }
    return freed;
  }

  quotaFor(orgId: string): number {
    return this.orgQuotaBytes.get(orgId) ?? WORKSPACE_ORG_QUOTA_BYTES;
  }

  /** The version whose content this blob is. An upload whose bytes were shared is free again, as on the server. */
  versionForBlob(orgId: string, blobId: string): FileVersionRecord | undefined {
    for (const version of this.history.all()) {
      if (version.orgId === orgId && version.blobId === blobId) return version;
    }
    return undefined;
  }

  /** Whether any version of any file still holds the blob, as its content or as its thumbnail. */
  holds(orgId: string, blobId: string): boolean {
    for (const version of this.history.all()) {
      if (version.orgId === orgId && (version.blobId === blobId || version.thumbnailBlobId === blobId)) return true;
    }
    return false;
  }

  /**
   * The org's ledger partition, as the server's live-wins rule counts it: a blob any live asset
   * references counts once in `activeBytes`; a blob only trashed assets reference counts once in
   * `trashBytes`; each live reservation not yet attached counts in `reservedBytes`. An expired
   * reservation counts nothing here; the server counts it until a refusal or its sweep prunes it.
   */
  storageFigures(store: DemoStore, orgId: string): { activeBytes: number; trashBytes: number; reservedBytes: number } {
    const raw = this.rawFigures(store, orgId);
    const adjustment = this.ledgerAdjustments.get(orgId);
    if (!adjustment) return raw;
    return {
      activeBytes: raw.activeBytes + adjustment.activeBytes,
      trashBytes: raw.trashBytes + adjustment.trashedBytes,
      reservedBytes: raw.reservedBytes + adjustment.reservedBytes,
    };
  }

  /** The ledger partition derived from versions and reservations alone, before any planted adjustment. */
  rawFigures(store: DemoStore, orgId: string): { activeBytes: number; trashBytes: number; reservedBytes: number } {
    const live = new Set<string>();
    const trashed = new Set<string>();
    for (const version of this.history.all()) {
      if (version.orgId !== orgId) continue;
      const asset = store.workspace.assets.get(version.assetId);
      const bucket = asset !== undefined && asset.trashedAt !== null ? trashed : live;
      for (const blobId of [version.blobId, version.thumbnailBlobId]) {
        if (blobId !== null) bucket.add(blobId);
      }
    }
    let activeBytes = 0;
    for (const blobId of live) activeBytes += store.chat.blobs.get(blobId)?.sizeBytes ?? 0;
    let trashBytes = 0;
    for (const blobId of trashed) {
      if (!live.has(blobId)) trashBytes += store.chat.blobs.get(blobId)?.sizeBytes ?? 0;
    }
    let reservedBytes = 0;
    const now = Date.now();
    for (const reservation of this.reservations.values()) {
      if (reservation.orgId !== orgId || live.has(reservation.blobId) || trashed.has(reservation.blobId)) continue;
      // The reservation's own expiry counts, not the blob's upload TTL: complete extends it.
      if (reservation.expiresAtMs <= now) continue;
      reservedBytes += reservation.sizeBytes;
    }
    return { activeBytes, trashBytes, reservedBytes };
  }

  /** Distinct work item image blobs not already counted by Drive versions or live reservations. */
  workImageBytes(store: DemoStore, orgId: string): number {
    const work = store.work.get(orgId);
    if (!work || work.images.size === 0) return 0;
    const counted = new Set<string>();
    const now = Date.now();
    let total = 0;
    for (const byItem of work.images.values()) {
      for (const blobId of byItem.keys()) {
        if (counted.has(blobId)) continue;
        counted.add(blobId);
        if (this.holds(orgId, blobId)) continue;
        const reservation = this.reservations.get(blobId);
        if (reservation && reservation.orgId === orgId && reservation.expiresAtMs > now) continue;
        total += store.chat.blobs.get(blobId)?.sizeBytes ?? 0;
      }
    }
    return total;
  }

  /** The bytes the storage ledger counts for one org, plus work item image contributors. */
  usedBytes(store: DemoStore, orgId: string): number {
    const figures = this.storageFigures(store, orgId);
    return figures.activeBytes + figures.trashBytes + figures.reservedBytes + this.workImageBytes(store, orgId);
  }

  /** Whether `sizeBytes` more fits inside the org quota beside what already counts. */
  fits(store: DemoStore, orgId: string, sizeBytes: number): boolean {
    return this.usedBytes(store, orgId) + sizeBytes <= this.quotaFor(orgId);
  }

  /**
   * The server's quota order (storage/retry.rs `retry_after_prune`): judge first, and only a
   * refusal prunes the org's expired reservations and judges once more when the prune freed bytes.
   */
  fitsAfterPrune(store: DemoStore, orgId: string, sizeBytes: number): boolean {
    if (this.fits(store, orgId, sizeBytes)) return true;
    return this.pruneExpiredReservations(orgId) > 0 && this.fits(store, orgId, sizeBytes);
  }

  /** Whether a new non-file asset is admitted: the org is below its limit, judged in the same order. */
  admitsAssetAfterPrune(store: DemoStore, orgId: string): boolean {
    const belowLimit = () => this.usedBytes(store, orgId) < this.quotaFor(orgId);
    return belowLimit() || (this.pruneExpiredReservations(orgId) > 0 && belowLimit());
  }
}
