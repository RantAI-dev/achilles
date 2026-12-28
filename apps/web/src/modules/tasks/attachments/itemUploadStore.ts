import { formatMutationError, isApiError } from '../../../api/errors';
import { registerStoreReset } from '../../../store/resetRegistry';
import type { DriveUploadQueue } from '../../workspace/uploads/useDriveUploads';
import { isSettled, type UploadItem } from '../../workspace/uploads/uploadQueueTypes';

export type LinkPhase = 'waiting' | 'linking' | 'linked' | 'link_failed';

export interface LinkShareResult {
  error: string | null;
  shareNotice?: string | null;
  shareWarning?: string | null;
}

export interface UploadFailureInfo {
  itemId: string;
  fileName: string;
  reason: string;
}

export function uploadFailureText(upload: Pick<UploadItem, 'message' | 'error'>): string {
  if (upload.message) return upload.message;
  if (isApiError(upload.error, 'workspace_storage_limit_reached')) {
    return 'Storage is full. Free space in Drive before uploading.';
  }
  if (isApiError(upload.error, 'payload_too_large')) {
    return 'This file is too large to upload.';
  }
  if (isApiError(upload.error) && upload.error.status === 503) {
    return 'Uploads are unavailable right now. Try again later.';
  }
  return formatMutationError(upload.error);
}

export interface TrackedItemUpload {
  id: string;
  itemId: string;
  share: boolean;
  linkPhase: LinkPhase;
  linkError: string | null;
  shareNotice: string | null;
  shareWarning: string | null;
  assetId: string | null;
  /** Set for direct Drive-file links tracked outside the Drive upload queue (e.g. Create work). */
  directFileName?: string;
}

export interface ShareWarningItem {
  id: string;
  text: string;
}

interface InternalBinding extends TrackedItemUpload {
  linkFn: (assetId: string, share: boolean) => Promise<LinkShareResult>;
  onFailure?: (info: UploadFailureInfo) => void;
  failedNotified?: boolean;
}

interface AttachedDriveHandle {
  queue: DriveUploadQueue;
  attach: () => () => void;
}

export interface ItemUploadSessionSnapshot {
  entries: readonly TrackedItemUpload[];
  warningsByItem: ReadonlyMap<string, readonly ShareWarningItem[]>;
}

interface ItemMutationQueue {
  chain: Promise<unknown>;
  version: number;
}

/**
 * Session-scoped store binding Drive uploads to their target work item, surviving panel close or
 * item switching so landed uploads always link and share, and serializing per-item link/unlink
 * operations on one version counter.
 */
class ItemUploadSessionStore {
  private bindings = new Map<string, InternalBinding>();
  private warnings = new Map<string, ShareWarningItem[]>();
  private listeners = new Set<() => void>();
  private linkingIds = new Set<string>();
  private driveHandle: AttachedDriveHandle | null = null;
  private driveDetach: (() => void) | null = null;
  private queueUnsub: (() => void) | null = null;
  private itemQueues = new Map<string, ItemMutationQueue>();
  private snapshotCache: ItemUploadSessionSnapshot = {
    entries: [],
    warningsByItem: new Map(),
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): ItemUploadSessionSnapshot => this.snapshotCache;

  private emit() {
    this.snapshotCache = {
      entries: [...this.bindings.values()].map(
        ({ linkFn: _, onFailure: __, failedNotified: ___, ...view }) => view,
      ),
      warningsByItem: new Map(
        [...this.warnings.entries()].map(([itemId, rows]) => [itemId, [...rows]]),
      ),
    };
    for (const listener of [...this.listeners]) listener();
  }

  private ensureDriveSubscribed(handle: AttachedDriveHandle) {
    if (this.driveHandle?.queue === handle.queue) return;
    this.releaseDrive();
    this.driveHandle = handle;
    this.queueUnsub = handle.queue.subscribe(() => this.onQueueChanged());
  }

  private updateHold() {
    if (!this.driveHandle) return;
    const uploadsById = new Map(
      this.driveHandle.queue.getSnapshot().map((upload) => [upload.id, upload]),
    );
    const hasActive = [...this.bindings.values()].some((binding) => {
      const upload = uploadsById.get(binding.id);
      if (!upload) return false;
      if (!isSettled(upload.status)) return true;
      // Keep the Drive session attached while any failed upload or failed link awaits Retry or
      // Dismiss so opening the item later still shows the failed row.
      if (upload.status === 'failed') return true;
      return (
        upload.status === 'done' &&
        (binding.linkPhase === 'waiting' ||
          binding.linkPhase === 'linking' ||
          binding.linkPhase === 'link_failed')
      );
    });
    if (hasActive && !this.driveDetach) {
      this.driveDetach = this.driveHandle.attach();
    } else if (!hasActive && this.driveDetach) {
      const detach = this.driveDetach;
      this.driveDetach = null;
      detach();
    }
  }

  private onQueueChanged() {
    if (!this.driveHandle) return;
    const uploads = this.driveHandle.queue.getSnapshot();
    for (const upload of uploads) {
      const binding = this.bindings.get(upload.id);
      if (!binding || binding.directFileName !== undefined) continue;
      if (upload.status === 'failed') {
        if (!binding.failedNotified) {
          binding.failedNotified = true;
          binding.onFailure?.({
            itemId: binding.itemId,
            fileName: upload.name,
            reason: uploadFailureText(upload),
          });
        }
        continue;
      }
      if (binding.failedNotified) {
        binding.failedNotified = false;
      }
      if (binding.linkPhase !== 'waiting') continue;
      if (upload.status === 'done' && upload.assetId) {
        void this.linkOne(upload.id, upload.assetId, upload.name);
      }
    }
    this.updateHold();
  }

  registerUploads(
    handle: AttachedDriveHandle,
    itemId: string,
    ids: readonly string[],
    share: boolean,
    linkFn: (assetId: string, share: boolean) => Promise<LinkShareResult>,
    onFailure?: (info: UploadFailureInfo) => void,
  ) {
    if (ids.length === 0) return;
    this.ensureDriveSubscribed(handle);
    for (const id of ids) {
      this.bindings.set(id, {
        id,
        itemId,
        share,
        linkPhase: 'waiting',
        linkError: null,
        shareNotice: null,
        shareWarning: null,
        assetId: null,
        linkFn,
        onFailure,
        failedNotified: false,
      });
    }
    this.updateHold();
    this.emit();
    // Check immediately in case an upload already settled synchronously.
    this.onQueueChanged();
  }

  /** Tracks and runs a direct Drive-file link so failures survive dialog close and offer Retry. */
  registerDirectLink(
    itemId: string,
    options: {
      assetId: string;
      fileName: string;
      share: boolean;
      linkFn: (assetId: string, share: boolean) => Promise<LinkShareResult>;
      onFailure?: (info: UploadFailureInfo) => void;
    },
  ): string {
    const id = `direct:${itemId}:${options.assetId}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    this.bindings.set(id, {
      id,
      itemId,
      share: options.share,
      linkPhase: 'waiting',
      linkError: null,
      shareNotice: null,
      shareWarning: null,
      assetId: options.assetId,
      directFileName: options.fileName,
      linkFn: options.linkFn,
      onFailure: options.onFailure,
    });
    this.emit();
    void this.linkOne(id, options.assetId, options.fileName);
    return id;
  }

  private async linkOne(uploadId: string, assetId: string, fileName?: string) {
    const binding = this.bindings.get(uploadId);
    if (!binding || this.linkingIds.has(uploadId)) return;
    this.linkingIds.add(uploadId);
    binding.assetId = assetId;
    binding.linkPhase = 'linking';
    binding.linkError = null;
    this.emit();
    try {
      const result = await binding.linkFn(assetId, binding.share);
      const latest = this.bindings.get(uploadId);
      if (!latest) return;
      if (result.error) {
        latest.linkPhase = 'link_failed';
        latest.linkError = result.error;
        const resolvedName =
          fileName ??
          latest.directFileName ??
          this.driveHandle?.queue.getSnapshot().find((u) => u.id === uploadId)?.name ??
          'file';
        latest.onFailure?.({
          itemId: latest.itemId,
          fileName: resolvedName,
          reason: result.error,
        });
      } else {
        latest.linkPhase = 'linked';
        latest.linkError = null;
        latest.shareNotice = result.shareNotice ?? null;
        latest.shareWarning = result.shareWarning ?? null;
        if (result.shareWarning) {
          this.addShareWarning(latest.itemId, assetId, result.shareWarning);
        }
      }
      this.emit();
    } finally {
      this.linkingIds.delete(uploadId);
      this.updateHold();
    }
  }

  retryLink(uploadId: string) {
    const binding = this.bindings.get(uploadId);
    if (!binding?.assetId) return;
    void this.linkOne(uploadId, binding.assetId, binding.directFileName);
  }

  dismiss(uploadId: string) {
    this.bindings.delete(uploadId);
    this.updateHold();
    this.emit();
  }

  addShareWarning(itemId: string, id: string, text: string) {
    const existing = this.warnings.get(itemId) ?? [];
    const filtered = existing.filter((entry) => entry.id !== id);
    this.warnings.set(itemId, [...filtered, { id, text }]);
    this.emit();
  }

  dismissShareWarning(itemId: string, id: string) {
    const existing = this.warnings.get(itemId);
    if (!existing) return;
    const next = existing.filter((entry) => entry.id !== id);
    if (next.length === 0) this.warnings.delete(itemId);
    else this.warnings.set(itemId, next);
    this.emit();
  }

  clearShareWarnings(itemId: string) {
    if (!this.warnings.has(itemId)) return;
    this.warnings.delete(itemId);
    this.emit();
  }

  /** Serializes link and unlink operations for one item, sharing and advancing one version counter. */
  enqueueItemOp<T>(
    itemId: string,
    knownVersion: number,
    op: (expectedVersion: number) => Promise<{ result: T; nextVersion: number }>,
  ): Promise<T> {
    let slot = this.itemQueues.get(itemId);
    if (!slot) {
      slot = { chain: Promise.resolve(), version: knownVersion };
      this.itemQueues.set(itemId, slot);
    } else if (knownVersion > slot.version) {
      slot.version = knownVersion;
    }
    const target = slot;
    const run = async (): Promise<T> => {
      const { result, nextVersion } = await op(target.version);
      if (nextVersion > target.version) target.version = nextVersion;
      return result;
    };
    const queued = target.chain.then(run, run);
    target.chain = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  syncItemVersion(itemId: string, version: number) {
    const slot = this.itemQueues.get(itemId);
    if (!slot) {
      this.itemQueues.set(itemId, { chain: Promise.resolve(), version });
    } else if (version > slot.version) {
      // A read that started before the last link can arrive after it; versions never go back.
      slot.version = version;
    }
  }

  private releaseDrive() {
    if (this.queueUnsub) {
      this.queueUnsub();
      this.queueUnsub = null;
    }
    if (this.driveDetach) {
      this.driveDetach();
      this.driveDetach = null;
    }
    this.driveHandle = null;
  }

  dispose() {
    this.releaseDrive();
    this.bindings.clear();
    this.warnings.clear();
    this.itemQueues.clear();
    this.linkingIds.clear();
    this.emit();
  }
}

const stores = new Map<string, ItemUploadSessionStore>();

export function itemUploadSessionStore(scopeKey: string): ItemUploadSessionStore {
  let store = stores.get(scopeKey);
  if (!store) {
    store = new ItemUploadSessionStore();
    stores.set(scopeKey, store);
  }
  return store;
}

registerStoreReset(() => {
  for (const store of stores.values()) store.dispose();
  stores.clear();
});
