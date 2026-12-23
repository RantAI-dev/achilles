import {
  cancelBlob,
  completeBlob,
  createAbortError,
  hashUploadFile,
  type UploadSource,
  type UploadTarget,
} from '../../../api/clients/blobs';
import { putBytesWithProgress } from '../../../api/clients/presignedPut';
import { type AssetResponse, attachWorkspaceFile, initWorkspaceUpload, setAssetThumbnail } from '../../../api/clients/workspaceFiles';
import { isApiError } from '../../../api/errors';
import { uploadRefusal, UNKNOWN_UPLOAD_LIMITS, type UploadLimits } from '../../../api/uploadLimits';
import type { FetchLike, Transport } from '../../../api/http';
import { isRasterImage, makeDriveThumbnail } from '../../../lib/driveThumbnail';
import { randomUuid } from '../../../lib/randomUuid';
import { isAbortError, isFinalError, UploadRefusedError } from './uploadErrors';
import { isRetryableThumbnailError, ThumbnailRetryGate } from './thumbnailRetry';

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
  /** True while a cancel asked during `attaching` waits for the attach answer (the panel shows Cancelling…). */
  cancelPending?: boolean;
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
  /** A cancel asked during `attaching` waits here for the attach answer instead of aborting it. */
  pendingAttachCancel: boolean;
  attachCancelTimer: ReturnType<typeof setTimeout> | null;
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
  /** How long a cancel during `attaching` waits for the attach answer before aborting (default 30 s). */
  attachCancelWaitMs?: number;
  /** How long a refused thumbnail waits before its next try (default: Retry-After or backoff). */
  thumbnailRetryDelayMs?: (error: unknown, retriesSoFar: number) => number;
  makeThumbnail?: (source: UploadSource) => Promise<Blob | null>;
}

/** At most three files upload at once; the rest wait their turn in the panel. */
const MAX_CONCURRENT_UPLOADS = 3;

/** The transport sets no deadline, so a cancel during `attaching` bounds its wait itself. */
const ATTACH_CANCEL_WAIT_MS = 30_000;

/**
 * The Drive upload queue: hash, init, PUT with progress, complete, attach, then a best-effort
 * thumbnail. Cancel aborts and best-effort deletes a pending blob, except during `attaching`,
 * where it waits for the attach answer first; retry resumes at the failed step with the same
 * blob (an expired PUT target is cancelled and started again instead).
 */
export class DriveUploadQueue {
  private items = new Map<string, InternalItem>();
  private order: string[] = [];
  private listeners = new Set<() => void>();
  private snapshot: UploadItem[] = [];
  private activeCount = 0;
  private readonly thumbnailRetries = new ThumbnailRetryGate();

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
        pendingAttachCancel: false,
        attachCancelTimer: null,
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
    // Once attached, cancelling cannot take the file back. A queue-wide abort still aborts
    // its controller; the row settles done from the attach that already landed.
    if (item.view.assetId !== null && !abortAttached) return;
    // A cancel asked while the attach is in flight waits for its answer: aborting now would race
    // the server's commit (DELETE answers 204, then the attach lands, and the row would say
    // cancelled for good). A failed attach sends the DELETE then; a queue-wide abort aborts at once.
    if (!abortAttached && item.running && item.view.status === 'attaching' && item.view.assetId === null) {
      if (item.pendingAttachCancel) return;
      item.pendingAttachCancel = true;
      item.view.cancelPending = true;
      item.attachCancelTimer = setTimeout(() => {
        item.attachCancelTimer = null;
        // No answer within the bound: abort, and let the run go on to the deferred DELETE.
        if (item.pendingAttachCancel) item.controller.abort();
      }, this.deps.attachCancelWaitMs ?? ATTACH_CANCEL_WAIT_MS);
      this.emit();
      return;
    }
    this.clearAttachCancelWait(item);
    // A settled-failed row keeps its payload for the cancel's answer: if the DELETE fails, the
    // row comes back as failed and Retry still attaches the same ready blob. A running row
    // settles from its own abort instead and never restores.
    const wasFailed = item.view.status === 'failed' && !item.running;
    // A failed row keeps its step, so a Cancel on a failed attach counts as attaching too.
    const wasAttaching = item.view.step === 'attaching';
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
          // A 409 at the attach step means the server already committed the attach: the file
          // is in the Drive, so the row ends done and the list refreshes.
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

  private clearAttachCancelWait(item: InternalItem): void {
    if (item.attachCancelTimer !== null) {
      clearTimeout(item.attachCancelTimer);
      item.attachCancelTimer = null;
    }
    item.pendingAttachCancel = false;
    item.view.cancelPending = false;
  }

  /**
   * The deferred cancel's DELETE, sent once the attach failed (or its wait ran out): 204 or
   * 404 ends cancelled, a 409 means the attach landed after all (done, list refreshes), and
   * any other failure brings the row back as failed so Retry or Cancel works again. Runs even
   * when dismissed meanwhile; bounded like the attach wait, as the run holds an upload slot.
   */
  private async finishAttachCancel(item: InternalItem): Promise<void> {
    if (item.blobId === null || item.cancelDeleteSent) {
      this.setStatus(item, 'cancelled');
      this.releasePayload(item);
      return;
    }
    item.cancelDeleteSent = true;
    // Its own timer: dismiss and cancelAll clear the attach wait, and must not lift this bound.
    const bound = AbortSignal.timeout(this.deps.attachCancelWaitMs ?? ATTACH_CANCEL_WAIT_MS);
    try {
      await cancelBlob(this.deps.transport, item.blobId, bound);
    } catch (err) {
      if (isApiError(err) && err.status === 404) {
        // Already gone: nothing is left to cancel, as a landed DELETE.
      } else if (isApiError(err) && err.status === 409) {
        item.attachedAfterCancel = true;
        item.view.error = null;
        item.view.message = null;
        this.setStatus(item, 'done');
        this.releasePayload(item);
        this.deps.onAttached?.();
        return;
      } else if (item.cancelled) {
        this.setStatus(item, 'cancelled');
        this.releasePayload(item);
        return;
      } else {
        item.cancelDeleteSent = false;
        item.view.error = null;
        item.view.message = 'Could not cancel this upload. Try again.';
        item.view.retryable = true;
        this.setStatus(item, 'failed');
        return;
      }
    }
    this.deps.onBlobCancelled?.();
    this.setStatus(item, 'cancelled');
    this.releasePayload(item);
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
    this.clearAttachCancelWait(item);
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
    // Detached thumbnail retries belong to the queue, not a row: ending the queue stops
    // them even when their row already settled done or was dismissed.
    this.thumbnailRetries.abortAll();
    for (const id of [...this.order]) this.cancelItem(id, true);
  }

  dismiss(id: string): void {
    if (!this.items.has(id)) return;
    this.cancel(id);
    const item = this.items.get(id);
    if (item?.pendingAttachCancel) {
      // Dismiss gives up the wait, not the cancel: stop the timer and abort now, and the
      // run still sends the deferred DELETE when the aborted attach fails.
      if (item.attachCancelTimer !== null) {
        clearTimeout(item.attachCancelTimer);
        item.attachCancelTimer = null;
      }
      item.controller.abort();
    }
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
      } else if (item.pendingAttachCancel && !item.cancelled) {
        // The attach failed under a waiting cancel: only now does its DELETE go out.
        await this.finishAttachCancel(item);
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
      this.clearAttachCancelWait(item);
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
        this.clearAttachCancelWait(item);
        this.emit();
        this.deps.onAttached?.();
        await this.tryThumbnail(item, asset);
        return;
      }
    }
  }

  /** A thumbnail failure never fails the upload: the first store is part of the row; refused retries run detached. */
  private async tryThumbnail(item: InternalItem, asset: AssetResponse): Promise<void> {
    try {
      const version = asset.currentVersion;
      if (!item.bytes || !item.source || !version) return;
      if (!isRasterImage(new Uint8Array(item.bytes, 0, Math.min(64, item.bytes.byteLength)))) return;
      // The picker's File is a Blob; only the thumbnail maker needs that wider shape.
      const make =
        this.deps.makeThumbnail ??
        ((source: UploadSource) => makeDriveThumbnail(source as unknown as Blob));
      const thumbnail = await make(item.source);
      if (!thumbnail) return;
      // The queue may have ended (unmount, epoch change) while the thumbnail was made.
      if (item.controller.signal.aborted) return;
      const put = () => setAssetThumbnail(this.deps.transport, asset.id, version.id, thumbnail, item.controller.signal);
      try {
        await put();
      } catch (error) {
        if (item.controller.signal.aborted || !isRetryableThumbnailError(error)) return;
        // Detached retries run on the queue gate: only ending the queue stops them,
        // and at most THUMBNAIL_RETRY_CONCURRENCY of their PUTs run at once.
        this.thumbnailRetries.launchRetry({
          put: (signal) => setAssetThumbnail(this.deps.transport, asset.id, version.id, thumbnail, signal),
          error,
          delayMs: this.deps.thumbnailRetryDelayMs,
          onStored: () => this.deps.onThumbnailStored?.(),
        });
        return;
      }
      // Inside this try, so a throwing refresh cannot fail the upload either.
      if (item.controller.signal.aborted) return;
      this.deps.onThumbnailStored?.();
    } catch {
      // The file is attached either way; a missing thumbnail only loses the preview copy.
    }
  }
}
