import type { UploadSource } from '../../../api/clients/blobs';
import { uploadRefusal, UNKNOWN_UPLOAD_LIMITS, type UploadLimits } from '../../../api/uploadLimits';
import { randomUuid } from '../../../lib/randomUuid';
import { stopLargeUploads } from './signOutCancel';
import { runSingleUpload, type RunHost } from './singleUpload';
import { isAbortError, isFinalError, UploadRefusedError } from './uploadErrors';
import { ThumbnailRetryGate } from './thumbnailRetry';
import { cancelMultipart } from './multipartCancel';
import { driveUploadRefusal, goesInParts, MULTIPART_MESSAGES } from './multipartRules';
import { newMultipartState, type MultipartHost } from './multipartState';
import { runMultipartUpload } from './multipartRun';
import { claimUpload, type ResumeRecord } from './resumeRecords';
import { cancelBlobQuietly, cancelItem, clearAttachCancelWait, finishAttachCancel, type CancelHost } from './uploadCancel';
import {
  releasePayload,
  setStatus,
  type InternalItem,
  type UploadItem,
  type UploadQueueDeps,
  type UploadStatus,
  type UploadStep,
} from './uploadQueueTypes';
import { systemUploadClock } from './uploadWaits';
import { VersionUpload, type VersionTarget } from './versionUpload';

export type { UploadItem, UploadQueueDeps, UploadStatus, UploadStep };

/** At most three files upload at once; the rest wait their turn in the panel. */
const MAX_CONCURRENT_UPLOADS = 3;

/** A new row's internal state, idle until its caller queues it. */
function newItem(view: UploadItem, source: UploadSource | null, version: VersionUpload | null): InternalItem {
  return {
    view,
    source,
    controller: new AbortController(),
    cancelled: false,
    cancelDeleteSent: false,
    attachedAfterCancel: false,
    pendingAttachCancel: false,
    attachCancelTimer: null,
    queued: false,
    running: false,
    bytes: null,
    sha256: null,
    blobId: null,
    upload: null,
    resumeStep: 'hashing',
    version,
    multipart: null,
  };
}

/**
 * The Drive upload queue: hash, init, PUT with progress, complete, attach, then a best-effort
 * thumbnail; a large new file goes in parts instead (multipartRun). Cancel aborts and best-effort deletes a pending blob, except during `attaching`,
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
  /** Large uploads outlive the Drive screen, and so do their thumbnail retries. */
  private readonly largeRetries = new ThumbnailRetryGate();
  private readonly lifetime = new AbortController();
  private readonly cutOff = new AbortController();
  private readonly cancelHost: CancelHost;
  private readonly runHost: RunHost;
  private readonly multipartHost: MultipartHost;

  constructor(private readonly deps: UploadQueueDeps) {
    this.cancelHost = { deps, items: this.items, emit: () => this.emit(), pump: () => this.pump() };
    this.runHost = {
      deps,
      thumbnailRetries: this.thumbnailRetries,
      limits: () => this.limits(),
      emit: () => this.emit(),
    };
    this.multipartHost = {
      ...this.cancelHost,
      retries: this.largeRetries,
      clock: deps.clock ?? systemUploadClock,
      lifetime: this.lifetime.signal,
      discards: new Set(),
      cutOff: this.cutOff.signal,
      limits: () => this.limits(),
    };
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
    // no payload, while the rest of the same selection still uploads. A new version goes in
    // one request, so it keeps the single limit.
    const limits = this.limits();
    const refusal = version ? uploadRefusal(source, limits) : driveUploadRefusal(source, limits);
    const large = !version && !refusal && source.slice !== undefined && goesInParts(source.size, limits);
    const step = large ? 'starting' : 'hashing';
    const item = newItem(
      {
        id,
        name: source.name,
        status: refusal ? 'failed' : step,
        step: refusal ? null : step,
        progress: 0,
        error: null,
        ...(refusal ? { message: refusal } : {}),
        retryable: !refusal,
        spaceId,
        assetId: null,
        ...(version ? { versionOf: version.assetId } : {}),
        ...(large ? { large, sizeBytes: source.size, sentBytes: 0 } : {}),
      },
      refusal ? null : source,
      version
    );
    if (large) item.multipart = newMultipartState(this.multipartHost.clock.now(), source.lastModified ?? null);
    item.resumeStep = step;
    item.queued = !refusal;
    this.items.set(id, item);
    return id;
  }

  cancel(id: string): void {
    const item = this.items.get(id);
    if (item?.multipart) cancelMultipart(this.multipartHost, item);
    else cancelItem(this.cancelHost, id, false);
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
    // A large upload asks what storage has first: a part it holds is never sent again.
    if (item.multipart && (item.resumeStep === 'uploading' || item.resumeStep === 'finishing')) {
      item.multipart.first = 'refresh';
      item.resumeStep = 'uploading';
    }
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

  /** Goes on with an interrupted upload from the file the person chose again. */
  resume(id: string, file: UploadSource): void {
    const item = this.items.get(id);
    if (!item?.multipart || item.view.status !== 'interrupted') return;
    if (file.name !== item.view.name || file.size !== item.view.sizeBytes || !file.slice) {
      item.view.message = MULTIPART_MESSAGES.notSameFile;
      this.emit();
      return;
    }
    item.source = file;
    item.view.message = null;
    item.multipart.first = 'match';
    item.resumeStep = 'hashing';
    item.queued = true;
    setStatus(item, 'hashing');
    this.emit();
    this.pump();
  }

  /** The rows of uploads a reload left behind; one another tab holds is left to it. */
  async restore(spaceRecords: ResumeRecord[]): Promise<void> {
    for (const record of spaceRecords) {
      const release = await claimUpload(record.blobId);
      if (!release) continue;
      if (this.lifetime.signal.aborted || [...this.items.values()].some((i) => i.blobId === record.blobId)) {
        release();
        continue;
      }
      const id = randomUuid();
      const item = newItem(
        {
          id,
          name: record.name,
          status: 'hashing',
          step: 'uploading',
          progress: 0,
          error: null,
          retryable: true,
          spaceId: record.spaceId,
          assetId: null,
          large: true,
          sizeBytes: record.size,
          sentBytes: 0,
        },
        null,
        null
      );
      item.blobId = record.blobId;
      item.multipart = {
        ...newMultipartState(record.startedAt, record.lastModified),
        partSizeBytes: record.partSizeBytes,
        digests: record.digests,
        first: 'restore',
        release,
      };
      item.queued = true;
      this.items.set(id, item);
      this.order.push(id);
      this.emit();
      this.pump();
    }
  }

  /** A live message says a check ended; without an id (a resync) every waiting upload asks again. */
  wake(blobId?: string): void {
    for (const item of this.items.values()) {
      const state = item.multipart;
      if (!state || (blobId !== undefined && item.blobId !== blobId)) continue;
      if (state.wake) state.wake();
      else state.woken = true;
    }
  }

  /** Whether closing the tab now would lose part of a large file. */
  isSendingLarge(): boolean {
    return [...this.items.values()].some(
      (item) =>
        item.multipart !== null &&
        (item.queued || item.running) &&
        !item.cancelled &&
        item.view.assetId === null &&
        (item.view.step === 'starting' || item.view.step === 'uploading' || item.view.step === 'finishing')
    );
  }

  /** Leaving the Drive stops the single-request uploads and drops their rows; large ones go on. */
  leave(): void {
    this.thumbnailRetries.abortAll();
    for (const id of [...this.order]) {
      if (this.items.get(id)?.multipart) continue;
      cancelItem(this.cancelHost, id, true);
      this.remove(id);
    }
    this.emit();
    this.pump();
  }

  /** Before a sign-out, while the server still takes the caller's DELETE. Ends the queue's requests. */
  stopForSignOut(signal: AbortSignal): Promise<unknown> | null {
    signal.addEventListener('abort', () => this.cutOff.abort());
    const sent = stopLargeUploads(this.multipartHost, signal);
    this.lifetime.abort();
    // A cancel made a moment ago may still be asking: its DELETE gets the same chance as ours.
    const { discards } = this.multipartHost;
    return discards.size > 0 ? Promise.allSettled([sent, ...discards]) : sent;
  }

  /** Cancels every queued and running item (a session switch ends the queue). */
  cancelAll(): void {
    // Detached thumbnail retries belong to the queue, not a row: ending the queue stops
    // them even when their row already settled done or was dismissed.
    this.thumbnailRetries.abortAll();
    this.largeRetries.abortAll();
    for (const item of this.items.values()) item.queued = false;
    for (const id of [...this.order]) {
      const item = this.items.get(id);
      if (item?.multipart) cancelMultipart(this.multipartHost, item, true);
      else cancelItem(this.cancelHost, id, true);
    }
  }

  /** Ends the queue for good (sign-out, another person): everything cancelled, no row left. */
  destroy(): void {
    this.cancelAll();
    // After the first DELETEs: asking on is no use, the next session cannot see these uploads.
    this.lifetime.abort();
    this.items.clear();
    this.order = [];
    this.emit();
  }

  /** What a reload of the page does to the queue: requests and locks go, the server keeps all. */
  drop(): void {
    this.lifetime.abort();
    this.thumbnailRetries.abortAll();
    this.largeRetries.abortAll();
    for (const item of this.items.values()) {
      item.queued = false;
      item.cancelled = true;
      item.controller.abort();
      item.multipart?.release?.();
    }
    this.items.clear();
    this.order = [];
    this.emit();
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
    this.remove(id);
    this.emit();
  }

  private remove(id: string): void {
    this.items.delete(id);
    this.order = this.order.filter((existing) => existing !== id);
  }

  private emit(): void {
    this.snapshot = this.order
      .map((id) => this.items.get(id)?.view)
      .filter((view): view is UploadItem => view !== undefined)
      .map((view) => ({ ...view }));
    for (const listener of this.listeners) listener();
  }

  /** Whether this row's turn has come: three small files at once, and one large file sending. */
  private canStart(item: InternalItem): boolean {
    if (!item.queued || item.running) return false;
    if (!item.multipart) return this.activeCount < MAX_CONCURRENT_UPLOADS;
    const sends = item.multipart.first !== 'restore' && item.multipart.first !== 'match' &&
      (item.resumeStep === 'starting' || item.resumeStep === 'uploading' || item.resumeStep === 'finishing');
    return !sends || ![...this.items.values()].some((other) => other.multipart?.holdsSlot);
  }

  private pump(): void {
    for (;;) {
      const next = this.order.map((id) => this.items.get(id)).find((item) => item && this.canStart(item));
      if (!next) return;
      next.queued = false;
      void (next.multipart ? this.runLarge(next) : this.run(next));
    }
  }

  private async runLarge(item: InternalItem): Promise<void> {
    const state = item.multipart!;
    item.running = true;
    state.holdsSlot =
      state.first !== 'restore' && state.first !== 'match' &&
      (item.resumeStep === 'starting' || item.resumeStep === 'uploading' || item.resumeStep === 'finishing');
    try {
      await runMultipartUpload(this.multipartHost, item);
    } finally {
      // A cancelled row may still wait for the server's check, and goes on saying so.
      if (!item.cancelled) clearAttachCancelWait(item);
      item.running = false;
      state.holdsSlot = false;
      this.emit();
      this.pump();
    }
  }

  private async run(item: InternalItem): Promise<void> {
    item.running = true;
    this.activeCount += 1;
    try {
      await runSingleUpload(this.runHost, item);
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
}
