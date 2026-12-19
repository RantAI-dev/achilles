import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  cancelBlob,
  completeBlob,
  createAbortError,
  hashUploadFile,
  type UploadSource,
  type UploadTarget,
} from '../../../api/clients/blobs';
import { putBytesWithProgress } from '../../../api/clients/presignedPut';
import { attachWorkspaceFile, initWorkspaceUpload, setAssetThumbnail } from '../../../api/clients/workspaceFiles';
import { useAccess } from '../../../api/AccessProvider';
import { isApiError } from '../../../api/errors';
import { uploadRefusal, UNKNOWN_UPLOAD_LIMITS, type UploadLimits } from '../../../api/uploadLimits';
import type { FetchLike, Transport } from '../../../api/http';
import { invalidateAssetReads, invalidateStorageReads, useWorkspaceQueryClient } from '../../../api/queries/workspaceKeys';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';
import { isRasterImage, makeDriveThumbnail } from '../../../lib/driveThumbnail';
import { randomUuid } from '../../../lib/randomUuid';
import { RefreshScheduler } from './refreshScheduler';

/** One step of an upload, in order. A failed item names the step it failed at. */
export type UploadStep = 'hashing' | 'starting' | 'uploading' | 'finishing' | 'attaching';
export type UploadStatus = UploadStep | 'done' | 'failed' | 'cancelled';

/** What the uploads panel shows for one file. */
export interface UploadItem {
  id: string;
  name: string;
  status: UploadStatus;
  /** The current step, or the step a failure stopped at. */
  step: UploadStep | null;
  /** Uploaded fraction 0..1 while uploading; 1 once the PUT has landed. */
  progress: number;
  error: unknown;
  /** Why the client itself refused this file before any request (over the limit, storage off). */
  message?: string | null;
  /** False only where retrying cannot help: the storage limit, or a file over the size limit. */
  retryable: boolean;
  spaceId: string | null;
  assetId: string | null;
}

interface InternalItem {
  view: UploadItem;
  /** Dropped once the item settles done or cancelled, or fails beyond retry; a retryable failure keeps it. */
  source: UploadSource | null;
  controller: AbortController;
  cancelled: boolean;
  cancelDeleteSent: boolean;
  attachedAfterCancel: boolean;
  queued: boolean;
  running: boolean;
  bytes: ArrayBuffer | null;
  sha256: string | null;
  blobId: string | null;
  upload: UploadTarget | null;
  resumeStep: UploadStep;
}

export interface UploadQueueDeps {
  transport: Transport;
  external: FetchLike;
  /** The session's upload limits, read again at every enqueue and before each start; unknown when not wired. */
  getUploadLimits?: () => UploadLimits;
  onAttached?: () => void;
  /** Called once a blob cancel lands: its reservation is released, so storage reads are stale. */
  onBlobCancelled?: () => void;
  /** Called once after a thumbnail is stored, so reads cached before the store can refresh. */
  onThumbnailStored?: () => void;
  makeThumbnail?: (source: UploadSource) => Promise<Blob | null>;
}

/** The session's limits refuse this file before its upload starts; `final` when no retry can help. */
class UploadRefusedError extends Error {
  constructor(
    message: string,
    readonly final: boolean
  ) {
    super(message);
  }
}

/** At most three files upload at once; the rest wait their turn in the panel. */
const MAX_CONCURRENT_UPLOADS = 3;

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/**
 * The storage limit and an over-limit file are final: retrying them cannot succeed. An init
 * refused 403 or 404 is final too: the same init would be refused again.
 */
function isFinalError(err: unknown, step: UploadStep | null): boolean {
  if (isApiError(err) && (err.code === 'workspace_storage_limit_reached' || err.status === 413)) {
    return true;
  }
  return step === 'starting' && isApiError(err) && (err.status === 403 || err.status === 404);
}

/**
 * The Drive upload queue: hash, init, PUT with progress, complete, attach, then a best-effort
 * thumbnail. Cancel aborts and best-effort deletes a pending blob; retry resumes at the failed
 * step with the same blob (an expired PUT target is cancelled and started again instead).
 */
export class DriveUploadQueue {
  private items = new Map<string, InternalItem>();
  private order: string[] = [];
  private listeners = new Set<() => void>();
  private snapshot: UploadItem[] = [];
  private activeCount = 0;

  constructor(private readonly deps: UploadQueueDeps) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): UploadItem[] => this.snapshot;

  private limits(): UploadLimits {
    return this.deps.getUploadLimits?.() ?? UNKNOWN_UPLOAD_LIMITS;
  }

  enqueue(sources: Iterable<UploadSource>, spaceId: string | null): string[] {
    const ids: string[] = [];
    const limits = this.limits();
    for (const source of sources) {
      const id = randomUuid();
      ids.push(id);
      this.order.push(id);
      // Refused here, before any request: the row settles failed with the reason and holds
      // no payload, while the rest of the same selection still uploads.
      const refusal = uploadRefusal(source, limits);
      this.items.set(id, {
        view: refusal
          ? {
              id,
              name: source.name,
              status: 'failed',
              step: null,
              progress: 0,
              error: null,
              message: refusal,
              retryable: false,
              spaceId,
              assetId: null,
            }
          : {
              id,
              name: source.name,
              status: 'hashing',
              step: 'hashing',
              progress: 0,
              error: null,
              retryable: true,
              spaceId,
              assetId: null,
            },
        source: refusal ? null : source,
        controller: new AbortController(),
        cancelled: false,
        cancelDeleteSent: false,
        attachedAfterCancel: false,
        queued: !refusal,
        running: false,
        bytes: null,
        sha256: null,
        blobId: null,
        upload: null,
        resumeStep: 'hashing',
      });
    }
    this.emit();
    this.pump();
    return ids;
  }

  cancel(id: string): void {
    this.cancelItem(id, false);
  }

  private cancelItem(id: string, abortAttached: boolean): void {
    const item = this.items.get(id);
    if (!item || item.view.status === 'done' || item.view.status === 'cancelled') return;
    // Once the file is attached it is in the Drive: cancelling cannot take it back. A queue-wide
    // abort (unmount, epoch change) still aborts its controller so in-flight thumbnail work
    // stops; the row keeps its status and settles done from the attach that already landed.
    if (item.view.assetId !== null && !abortAttached) return;
    // A settled-failed row keeps its payload for the cancel's answer: if the DELETE fails, the
    // row comes back as failed and Retry still attaches the same ready blob. A running row
    // settles from its own abort instead and never restores.
    const wasFailed = item.view.status === 'failed' && !item.running;
    const wasAttaching = item.view.status === 'attaching';
    const priorRetryable = item.view.retryable;
    item.cancelled = true;
    item.controller.abort();
    if (item.view.assetId === null && item.blobId !== null && !item.cancelDeleteSent) {
      // One DELETE per cancel: a second Cancel while it is under way sends no second one. A
      // pending blob's row goes; a ready unattached one's reservation is released and its
      // bytes are reclaimed in the background.
      item.cancelDeleteSent = true;
      const onGone = () => {
        this.deps.onBlobCancelled?.();
        const current = this.items.get(id);
        if (current && wasFailed && current.view.status === 'cancelled') {
          this.releasePayload(current);
          this.emit();
        }
      };
      void cancelBlob(this.deps.transport, item.blobId).then(
        onGone,
        (err) => {
          // Already reclaimed, or cancelled from another tab: nothing is left to cancel.
          if (isApiError(err) && err.status === 404) return onGone();
          // A 409 while attaching means the server already committed the attach this abort
          // raced: the file is in the Drive, so the row ends done and the list refreshes.
          // The asset id is unknown (its answer was lost); the panel's done wording needs
          // none and offers no open action for it.
          if (wasAttaching && isApiError(err) && err.status === 409) {
            const current = this.items.get(id);
            if (!current) return;
            current.attachedAfterCancel = true;
            current.view.error = null;
            current.view.message = null;
            this.setStatus(current, 'done');
            this.releasePayload(current);
            this.deps.onAttached?.();
            this.emit();
            return;
          }
          if (!wasFailed) return;
          const current = this.items.get(id);
          if (!current || current.view.status !== 'cancelled') return;
          current.cancelled = false;
          current.cancelDeleteSent = false;
          current.view.retryable = priorRetryable;
          current.view.message = 'Could not cancel this upload. Try again.';
          this.setStatus(current, 'failed');
          this.emit();
        }
      );
    }
    if (!item.running) {
      item.queued = false;
      this.setStatus(item, 'cancelled');
      const willDelete = item.view.assetId === null && item.blobId !== null;
      if (!wasFailed || !willDelete) this.releasePayload(item);
      this.emit();
      this.pump();
    }
  }

  /** Best-effort blob delete for the queue's own recoveries; a landed delete frees space. */
  private cancelBlobQuietly(blobId: string): void {
    void cancelBlob(this.deps.transport, blobId).then(
      () => this.deps.onBlobCancelled?.(),
      () => undefined
    );
  }

  retry(id: string): void {
    const item = this.items.get(id);
    if (!item || item.view.status !== 'failed' || !item.view.retryable) return;
    item.cancelled = false;
    item.cancelDeleteSent = false;
    item.attachedAfterCancel = false;
    item.controller = new AbortController();
    item.view.error = null;
    item.view.message = null;
    item.view.retryable = true;
    item.resumeStep = item.view.step ?? 'hashing';
    if (item.resumeStep === 'uploading' && item.upload !== null) {
      if (Date.parse(item.upload.expiresAt) <= Date.now()) {
        // The presigned URL is gone: cancel the old blob and start again under a new init.
        if (item.blobId !== null) {
          this.cancelBlobQuietly(item.blobId);
        }
        item.blobId = null;
        item.upload = null;
        item.resumeStep = 'starting';
      }
    }
    item.queued = true;
    this.setStatus(item, item.resumeStep);
    this.emit();
    this.pump();
  }

  /** Cancels every queued and running item (a session switch or unmount ends the queue). */
  cancelAll(): void {
    for (const id of [...this.order]) this.cancelItem(id, true);
  }

  dismiss(id: string): void {
    if (!this.items.has(id)) return;
    this.cancel(id);
    this.items.delete(id);
    this.order = this.order.filter((existing) => existing !== id);
    this.emit();
  }

  /** Drops the held bytes and source once an item settles: a done or cancelled row keeps neither. */
  private releasePayload(item: InternalItem): void {
    item.bytes = null;
    item.source = null;
  }

  private setStatus(item: InternalItem, status: UploadStatus): void {
    item.view.status = status;
    // A settled item (done, failed, cancelled) keeps the step it stopped at.
    if (status !== 'done' && status !== 'failed' && status !== 'cancelled') {
      item.view.step = status;
    }
  }

  private emit(): void {
    this.snapshot = this.order
      .map((id) => this.items.get(id)?.view)
      .filter((view): view is UploadItem => view !== undefined)
      .map((view) => ({ ...view }));
    for (const listener of this.listeners) listener();
  }

  private pump(): void {
    while (this.activeCount < MAX_CONCURRENT_UPLOADS) {
      const next = this.order
        .map((id) => this.items.get(id))
        .find((item) => item !== undefined && item.queued && !item.running);
      if (!next) return;
      next.queued = false;
      void this.run(next);
    }
  }

  private async run(item: InternalItem): Promise<void> {
    item.running = true;
    this.activeCount += 1;
    try {
      await this.execute(item);
      // An attach that answered after a cancel still landed in the Drive: settle done, never stuck.
      if (item.view.assetId !== null || item.attachedAfterCancel || (!item.cancelled && this.items.has(item.view.id))) {
        this.setStatus(item, 'done');
        this.releasePayload(item);
      } else if (item.cancelled && this.items.has(item.view.id)) {
        this.setStatus(item, 'cancelled');
        this.releasePayload(item);
      }
    } catch (err) {
      if (item.view.assetId !== null || item.attachedAfterCancel) {
        this.setStatus(item, 'done');
        this.releasePayload(item);
      } else if (item.cancelled || isAbortError(err)) {
        this.setStatus(item, 'cancelled');
        this.releasePayload(item);
      } else {
        const refused = err instanceof UploadRefusedError ? err : null;
        item.view.error = refused ? null : err;
        item.view.message = refused?.message ?? null;
        item.view.retryable = refused ? !refused.final : !isFinalError(err, item.view.step);
        this.setStatus(item, 'failed');
        // A final failure is never retried (the panel hides Retry), so its payload can go.
        if (!item.view.retryable) this.releasePayload(item);
      }
    } finally {
      item.running = false;
      this.activeCount -= 1;
      this.emit();
      this.pump();
    }
  }

  private async execute(item: InternalItem): Promise<void> {
    const { transport, external } = this.deps;
    const signal = () => item.controller.signal;
    let step: UploadStep = item.resumeStep;
    let finishingRecoveries = 0;
    for (;;) {
      if (signal().aborted) throw createAbortError();
      this.setStatus(item, step);
      this.emit();
      if (step === 'hashing' || step === 'starting') {
        // The limits may have changed while this file waited its turn or before its retry.
        const limits = this.limits();
        const refusal = uploadRefusal(item.source!, limits);
        if (refusal) throw new UploadRefusedError(refusal, limits.storageConfigured);
      }
      if (step === 'hashing') {
        const hashed = await hashUploadFile(item.source!, signal());
        item.bytes = hashed.bytes;
        item.sha256 = hashed.sha256;
        item.resumeStep = 'starting';
        step = 'starting';
      } else if (step === 'starting') {
        const created = await initWorkspaceUpload(
          transport,
          {
            filename: item.source!.name,
            contentType: item.source!.type || 'application/octet-stream',
            sizeBytes: item.source!.size,
            sha256: item.sha256!,
            ...(item.view.spaceId ? { spaceId: item.view.spaceId } : {}),
          },
          signal()
        );
        item.blobId = created.blob.id;
        item.upload = created.upload;
        if (signal().aborted) {
          // Cancel landed while init was in flight and saw no blob yet: delete the pending
          // blob this late answer just created. The loop-top abort check settles the row.
          this.cancelBlobQuietly(created.blob.id);
        }
        item.resumeStep = 'uploading';
        step = 'uploading';
      } else if (step === 'uploading') {
        item.view.progress = 0;
        await putBytesWithProgress(external, item.upload!, item.bytes!, {
          signal: signal(),
          onProgress: (fraction) => {
            item.view.progress = fraction;
            this.emit();
          },
        });
        item.view.progress = 1;
        item.resumeStep = 'finishing';
        step = 'finishing';
      } else if (step === 'finishing') {
        try {
          await completeBlob(transport, item.blobId!, signal());
        } catch (err) {
          // A 409 conflict means the PUT is missing or wrong: re-PUT while the target is
          // ahead, else cancel and start again, instead of retrying complete forever. One
          // automatic recovery per run; a second conflict fails at the step retry resumes from.
          if (!isApiError(err, 'conflict')) throw err;
          const uploadAhead =
            item.upload !== null && Date.parse(item.upload.expiresAt) > Date.now();
          if (finishingRecoveries >= 1) {
            item.resumeStep = uploadAhead ? 'uploading' : 'starting';
            item.view.step = item.resumeStep;
            if (!uploadAhead && item.blobId !== null) {
              this.cancelBlobQuietly(item.blobId);
              item.blobId = null;
              item.upload = null;
            }
            throw err;
          }
          finishingRecoveries += 1;
          if (uploadAhead) {
            item.resumeStep = 'uploading';
            step = 'uploading';
          } else {
            if (item.blobId !== null) {
              this.cancelBlobQuietly(item.blobId);
            }
            item.blobId = null;
            item.upload = null;
            item.resumeStep = 'starting';
            step = 'starting';
          }
          continue;
        }
        item.resumeStep = 'attaching';
        step = 'attaching';
      } else {
        const asset = await attachWorkspaceFile(
          transport,
          {
            blobId: item.blobId!,
            ...(item.view.spaceId ? { spaceId: item.view.spaceId } : {}),
          },
          signal()
        );
        item.view.assetId = asset.id;
        this.emit();
        this.deps.onAttached?.();
        await this.tryThumbnail(item, asset.id);
        return;
      }
    }
  }

  /** A thumbnail failure never fails the upload: it is made and stored best effort. */
  private async tryThumbnail(item: InternalItem, assetId: string): Promise<void> {
    try {
      if (!item.bytes || !item.source) return;
      if (!isRasterImage(new Uint8Array(item.bytes, 0, Math.min(64, item.bytes.byteLength)))) return;
      // The picker's File is a Blob; only the thumbnail maker needs that wider shape.
      const make =
        this.deps.makeThumbnail ??
        ((source: UploadSource) => makeDriveThumbnail(source as unknown as Blob));
      const thumbnail = await make(item.source);
      if (!thumbnail) return;
      // The queue may have ended (unmount, epoch change) while the thumbnail was made.
      if (item.controller.signal.aborted) return;
      await setAssetThumbnail(this.deps.transport, assetId, thumbnail, item.controller.signal);
      // The attach refresh already read the asset without its thumbnail; read once more now
      // that the thumbnail is stored, unless the queue ended in the meantime. Inside this
      // try, so a throwing refresh cannot fail the upload either.
      if (item.controller.signal.aborted) return;
      this.deps.onThumbnailStored?.();
    } catch {
      // The file is attached either way; a missing thumbnail only loses the preview copy.
    }
  }
}

/**
 * The Drive's upload queue on the workspace door. Attaches and stored thumbnails ask a
 * scheduler to refresh the asset reads: the first landing after an idle period refreshes at
 * once, later landings while busy share at most one refresh per window, and emptying the
 * queue (or unmounting) flushes a pending refresh at once. A row settles only after its
 * thumbnail store answered, so the settle flush already sees the last thumbnail. The queue
 * and its scheduler belong to one session epoch and refresh that epoch only, so a discarded
 * queue never refreshes the next persona's reads; a persona switch cancels both and starts
 * fresh ones, and unmount cancels the queue after flushing.
 */
export function useDriveUploads() {
  const transport = useFeatureTransport('workspace');
  const external = useRuntime().router.external('workspace');
  const { uploadLimits } = useAccess();
  const uploadLimitsRef = useRef(uploadLimits);
  uploadLimitsRef.current = uploadLimits;
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();
  const queueStateRef = useRef<{
    epoch: number;
    queue: DriveUploadQueue;
    scheduler: RefreshScheduler;
  } | null>(null);
  if (queueStateRef.current === null || queueStateRef.current.epoch !== epoch) {
    queueStateRef.current?.queue.cancelAll();
    queueStateRef.current?.scheduler.dispose(false);
    const scheduler = new RefreshScheduler(() => {
      void invalidateAssetReads(queryClient, epoch);
      void invalidateStorageReads(queryClient, epoch);
    });
    queueStateRef.current = {
      epoch,
      scheduler,
      queue: new DriveUploadQueue({
        transport,
        external,
        getUploadLimits: () => uploadLimitsRef.current,
        onAttached: () => scheduler.request(),
        onBlobCancelled: () => scheduler.request(),
        onThumbnailStored: () => scheduler.request(),
      }),
    };
  }
  const queue = queueStateRef.current.queue;
  useEffect(() => {
    queueStateRef.current?.scheduler.activate();
    return () => {
      const state = queueStateRef.current;
      // Flush the pending refresh before cancelling: an attach landing after this still
      // requests on the disposed scheduler and refreshes at once, as an unmerged callback did.
      state?.scheduler.dispose();
      state?.queue.cancelAll();
    };
  }, []);
  const uploads = useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  // The queue emptied (every row settled): a pending refresh runs now instead of waiting
  // out its window, and the next batch's first landing leads again.
  useEffect(() => {
    if (uploads.every((u) => u.status === 'done' || u.status === 'failed' || u.status === 'cancelled')) {
      queueStateRef.current?.scheduler.settle();
    }
  }, [uploads]);
  // Dismissal is per failed row: enqueueing more files never brings the banner back for a row
  // already dismissed, while a new storage-limit failure raises it again.
  const [dismissedQuotaRows, setDismissedQuotaRows] = useState<ReadonlySet<string>>(new Set());
  const quotaReached = uploads.some(
    (u) =>
      u.status === 'failed' &&
      isApiError(u.error, 'workspace_storage_limit_reached') &&
      !dismissedQuotaRows.has(u.id)
  );
  return {
    uploads,
    quotaReached,
    dismissQuotaBanner: () => {
      const ids = uploads
        .filter((u) => u.status === 'failed' && isApiError(u.error, 'workspace_storage_limit_reached'))
        .map((u) => u.id);
      setDismissedQuotaRows((previous) => new Set([...previous, ...ids]));
    },
    enqueue: (files: Iterable<UploadSource>, spaceId: string | null) => queue.enqueue(files, spaceId),
    cancel: (id: string) => queue.cancel(id),
    retry: (id: string) => queue.retry(id),
    dismiss: (id: string) => queue.dismiss(id),
    queue,
  };
}

export type DriveUploadsHandle = ReturnType<typeof useDriveUploads>;
