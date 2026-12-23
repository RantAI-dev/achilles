import {
  completeBlob,
  createAbortError,
  hashUploadFile,
  type UploadSource,
} from '../../../api/clients/blobs';
import { putBytesWithProgress } from '../../../api/clients/presignedPut';
import { attachWorkspaceFile, initWorkspaceUpload } from '../../../api/clients/workspaceFiles';
import { isApiError } from '../../../api/errors';
import { uploadRefusal, UNKNOWN_UPLOAD_LIMITS, type UploadLimits } from '../../../api/uploadLimits';
import { randomUuid } from '../../../lib/randomUuid';
import { isAbortError, isFinalError, UploadRefusedError } from './uploadErrors';
import { ThumbnailRetryGate } from './thumbnailRetry';
import { cancelBlobQuietly, cancelItem, clearAttachCancelWait, finishAttachCancel, type CancelHost } from './uploadCancel';
import {
  doorOf,
  releasePayload,
  setStatus,
  type InternalItem,
  type UploadItem,
  type UploadQueueDeps,
  type UploadStatus,
  type UploadStep,
} from './uploadQueueTypes';
import { storeUploadThumbnail } from './uploadThumbnail';
import { VersionUpload, type VersionTarget } from './versionUpload';

export type { UploadItem, UploadQueueDeps, UploadStatus, UploadStep };

/** At most three files upload at once; the rest wait their turn in the panel. */
const MAX_CONCURRENT_UPLOADS = 3;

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
  private readonly cancelHost: CancelHost;

  constructor(private readonly deps: UploadQueueDeps) {
    this.cancelHost = { deps, items: this.items, emit: () => this.emit(), pump: () => this.pump() };
  }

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
    const ids = [...sources].map((source) => this.add(source, spaceId, null));
    this.emit();
    this.pump();
    return ids;
  }

  /** Uploads `source` as the next version of a file. It shows as a row like any other upload. */
  enqueueVersion(source: UploadSource, target: VersionTarget): string {
    const version = new VersionUpload(this.deps.versionDoor ?? this.deps, target, this.deps.versionAnswerLimitMs);
    const id = this.add(source, null, version);
    this.emit();
    this.pump();
    return id;
  }

  private add(source: UploadSource, spaceId: string | null, version: VersionUpload | null): string {
    const id = randomUuid();
    this.order.push(id);
    // Refused here, before any request: the row settles failed with the reason and holds
    // no payload, while the rest of the same selection still uploads.
    const refusal = uploadRefusal(source, this.limits());
    this.items.set(id, {
      view: {
        id,
        name: source.name,
        status: refusal ? 'failed' : 'hashing',
        step: refusal ? null : 'hashing',
        progress: 0,
        error: null,
        ...(refusal ? { message: refusal } : {}),
        retryable: !refusal,
        spaceId,
        assetId: null,
        ...(version ? { versionOf: version.assetId } : {}),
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
      version,
    });
    return id;
  }

  cancel(id: string): void {
    cancelItem(this.cancelHost, id, false);
  }

  retry(id: string): void {
    const item = this.items.get(id);
    if (!item || item.view.status !== 'failed' || !item.view.retryable) return;
    item.cancelled = false;
    item.cancelDeleteSent = false;
    item.attachedAfterCancel = false;
    clearAttachCancelWait(item);
    item.controller = new AbortController();
    item.view.error = null;
    item.view.message = null;
    item.view.offersTrash = false;
    item.view.retryable = true;
    item.resumeStep = item.view.step ?? 'hashing';
    if (item.resumeStep === 'uploading' && item.upload !== null) {
      if (Date.parse(item.upload.expiresAt) <= Date.now()) {
        // The presigned URL is gone: cancel the old blob and start again under a new init.
        if (item.blobId !== null) {
          cancelBlobQuietly(this.deps, item, item.blobId);
        }
        item.blobId = null;
        item.upload = null;
        item.resumeStep = 'starting';
      }
    }
    item.queued = true;
    setStatus(item, item.resumeStep);
    this.emit();
    this.pump();
  }

  /** Cancels every queued and running item (a session switch or unmount ends the queue). */
  cancelAll(): void {
    // Detached thumbnail retries belong to the queue, not a row: ending the queue stops
    // them even when their row already settled done or was dismissed.
    this.thumbnailRetries.abortAll();
    for (const id of [...this.order]) cancelItem(this.cancelHost, id, true);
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
        setStatus(item, 'done');
        releasePayload(item);
      } else if (item.cancelled && this.items.has(item.view.id)) {
        setStatus(item, 'cancelled');
        releasePayload(item);
      }
    } catch (err) {
      if (item.view.assetId !== null || item.attachedAfterCancel) {
        setStatus(item, 'done');
        releasePayload(item);
      } else if (item.pendingAttachCancel && !item.cancelled) {
        // The attach failed under a waiting cancel: only now does its DELETE go out.
        await finishAttachCancel(this.deps, item);
      } else if (item.cancelled || isAbortError(err)) {
        setStatus(item, 'cancelled');
        releasePayload(item);
      } else {
        const refused = err instanceof UploadRefusedError ? err : null;
        const forVersion = item.version?.refusal(err, item.view.step) ?? null;
        item.view.error = refused ? null : err;
        item.view.message = forVersion?.message ?? refused?.message ?? null;
        item.view.offersTrash = forVersion?.offersTrash ?? false;
        item.view.retryable = forVersion ? forVersion.retryable : refused ? !refused.final : !isFinalError(err, item.view.step);
        if (item.version) this.deps.onStale?.();
        setStatus(item, 'failed');
        // A final failure is never retried (the panel hides Retry), so its payload can go.
        if (!item.view.retryable) releasePayload(item);
      }
    } finally {
      clearAttachCancelWait(item);
      item.running = false;
      this.activeCount -= 1;
      this.emit();
      this.pump();
    }
  }

  private async execute(item: InternalItem): Promise<void> {
    const { transport, external } = doorOf(this.deps, item);
    const signal = () => item.controller.signal;
    let step: UploadStep = item.resumeStep;
    let finishingRecoveries = 0;
    for (;;) {
      if (signal().aborted) throw createAbortError();
      setStatus(item, step);
      // Marked before the row is shown, so no Cancel is offered for a request that is going out.
      if (step === 'attaching' && item.version) {
        item.version.sent = true;
        item.view.noCancel = true;
      }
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
        const file = {
          filename: item.source!.name,
          contentType: item.source!.type || 'application/octet-stream',
          sizeBytes: item.source!.size,
          sha256: item.sha256!,
        };
        const created = item.version
          ? await item.version.start(file, signal())
          : await initWorkspaceUpload(
              transport,
              { ...file, ...(item.view.spaceId ? { spaceId: item.view.spaceId } : {}) },
              signal()
            );
        item.blobId = created.blob.id;
        item.upload = created.upload;
        if (signal().aborted) {
          // Cancel landed while init was in flight and saw no blob yet: delete the pending
          // blob this late answer just created. The loop-top abort check settles the row.
          cancelBlobQuietly(this.deps, item, created.blob.id);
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
              cancelBlobQuietly(this.deps, item, item.blobId);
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
              cancelBlobQuietly(this.deps, item, item.blobId);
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
      } else if (item.version) {
        const made = await item.version.send(item.blobId!, signal());
        item.view.note = made.note;
        this.landed(item, made.assetId);
        await this.tryThumbnail(item, made.assetId, made.versionId);
        return;
      } else {
        const asset = await attachWorkspaceFile(
          transport,
          {
            blobId: item.blobId!,
            ...(item.view.spaceId ? { spaceId: item.view.spaceId } : {}),
          },
          signal()
        );
        this.landed(item, asset.id);
        if (asset.currentVersion) await this.tryThumbnail(item, asset.id, asset.currentVersion.id);
        return;
      }
    }
  }

  private landed(item: InternalItem, assetId: string): void {
    item.view.assetId = assetId;
    clearAttachCancelWait(item);
    this.emit();
    this.deps.onAttached?.();
  }

  private async tryThumbnail(item: InternalItem, assetId: string, versionId: string): Promise<void> {
    if (!item.bytes || !item.source) return;
    await storeUploadThumbnail({
      transport: doorOf(this.deps, item).transport,
      bytes: item.bytes,
      source: item.source,
      assetId,
      versionId,
      signal: item.controller.signal,
      retries: this.thumbnailRetries,
      delayMs: this.deps.thumbnailRetryDelayMs,
      make: this.deps.makeThumbnail,
      onStored: () => this.deps.onThumbnailStored?.(),
    });
  }
}
