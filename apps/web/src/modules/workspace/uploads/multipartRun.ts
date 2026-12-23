// One large file from start to the Drive: start, send the parts, complete, wait for the check,
// attach. It settles its own row, so the queue only has to give it its turn.
import { createAbortError } from '../../../api/clients/blobs';
import {
  completeMultipartUpload,
  getMultipartUpload,
  startMultipartUpload,
  type MultipartUpload,
} from '../../../api/clients/multipartUploads';
import { attachWorkspaceFile } from '../../../api/clients/workspaceFiles';
import { isApiError } from '../../../api/errors';
import { isSecureContextError } from '../../../lib/subtleCrypto';
import { discardUpload } from './multipartCancel';
import {
  CHECK_POLL_MS,
  CHECK_SLOW_AFTER_MS,
  CHECK_SLOW_POLL_MS,
  driveUploadRefusal,
  MULTIPART_MESSAGES,
  UPLOAD_LIFETIME_MS,
} from './multipartRules';
import {
  countProgress,
  forgetUpload,
  sameEtag,
  saveRecord,
  storedParts,
  type MultipartHost,
} from './multipartState';
import { claimUpload } from './resumeRecords';
import { digestOfSlice, sendParts, sliceOfPart, UploadMoved } from './sendParts';
import { clearAttachCancelWait, finishAttachCancel } from './uploadCancel';
import { isFinalError, UploadRefusedError } from './uploadErrors';
import { setStatus, type InternalItem, type UploadStep } from './uploadQueueTypes';
import { storeUploadThumbnail } from './uploadThumbnail';
import { holdWaiting, isOffline, lostWaitMs, pause, withConnection } from './uploadWaits';

/** The record is older than the server keeps an upload, or the server no longer has it. */
function expire(host: MultipartHost, item: InternalItem): void {
  item.view.message = MULTIPART_MESSAGES.expired;
  item.view.error = null;
  item.view.retryable = false;
  setStatus(item, 'expired');
  forgetUpload(host.deps.records, item);
}

/** The row's words are ours: no text from the server or from storage reaches it. */
function fail(host: MultipartHost, item: InternalItem, err: unknown): void {
  let message: string = MULTIPART_MESSAGES.failed;
  let final = isFinalError(err, item.view.step);
  if (err instanceof UploadRefusedError) {
    message = err.message;
    final = err.final;
  } else if (isSecureContextError(err)) message = err.message;
  else if (isApiError(err, 'workspace_storage_limit_reached')) message = MULTIPART_MESSAGES.storageFull;
  else if (isApiError(err) && err.status === 413) message = MULTIPART_MESSAGES.tooLarge;
  else if (isApiError(err) && err.status === 429 && item.view.step === 'starting') message = MULTIPART_MESSAGES.tooMany;
  else if (isApiError(err) && err.status === 503) message = MULTIPART_MESSAGES.unavailable;
  item.view.error = err instanceof UploadRefusedError ? null : err;
  item.view.message = message;
  item.view.retryable = !final;
  setStatus(item, 'failed');
  if (final) forgetUpload(host.deps.records, item);
}

async function readUpload(host: MultipartHost, item: InternalItem): Promise<MultipartUpload> {
  const signal = item.controller.signal;
  try {
    const answer = await withConnection({ clock: host.clock, item, emit: host.emit }, () =>
      getMultipartUpload(host.deps.transport, item.blobId!, signal)
    );
    return answer.upload;
  } catch (err) {
    if (isApiError(err, 'not_found')) throw new UploadMoved('gone');
    throw err;
  }
}

/** The server calls an upload open until its clean-up comes by; only `expiresAt` tells. */
function refuseExpired(host: MultipartHost, upload: MultipartUpload): void {
  if (Date.parse(upload.expiresAt) <= host.clock.now()) throw new UploadMoved('gone');
}

/** The upload as far as the server has it, which must still be open. */
async function readOpenUpload(host: MultipartHost, item: InternalItem): Promise<MultipartUpload> {
  const upload = await readUpload(host, item);
  if (upload.state !== 'open') throw new UploadMoved(upload.state);
  refuseExpired(host, upload);
  item.multipart!.partSizeBytes = upload.partSizeBytes;
  return upload;
}

async function start(host: MultipartHost, item: InternalItem): Promise<void> {
  const state = item.multipart!;
  const source = item.source!;
  const signal = item.controller.signal;
  // The limits may have changed while this file waited its turn or before its retry.
  const limits = host.limits();
  const refusal = driveUploadRefusal(source, limits);
  if (refusal) throw new UploadRefusedError(refusal, limits.storageConfigured);
  // Only an offline start waits: a start whose answer was lost may have reserved the space.
  let release: (() => void) | null = null;
  try {
    for (let lost = 0; isOffline(); lost += 1) {
      release ??= holdWaiting(item, host.emit);
      await pause(host.clock, lostWaitMs(lost), signal);
    }
  } finally {
    release?.();
  }
  // Only the queue's end aborts it: a cancel must still learn the id of what it has to delete.
  const { upload } = await startMultipartUpload(
    host.deps.transport,
    {
      filename: source.name,
      contentType: source.type || 'application/octet-stream',
      sizeBytes: source.size,
      ...(item.view.spaceId ? { spaceId: item.view.spaceId } : {}),
    },
    host.lifetime
  );
  if (signal.aborted) {
    void discardUpload(host, upload.blobId);
    throw createAbortError();
  }
  item.blobId = upload.blobId;
  state.partSizeBytes = upload.partSizeBytes;
  state.startedAt = host.clock.now();
  state.release = await claimUpload(upload.blobId);
  if (signal.aborted) throw createAbortError();
  saveRecord(host.deps.records, item);
}

/** Asks the server to join the parts. One 409 is repaired here: what differs is sent again. */
async function complete(host: MultipartHost, item: InternalItem): Promise<UploadStep> {
  const state = item.multipart!;
  const signal = item.controller.signal;
  for (let repaired = false; ; ) {
    const parts = [...state.etags]
      .map(([partNumber, etag]) => ({ partNumber, etag }))
      .sort((a, b) => a.partNumber - b.partNumber);
    try {
      const { upload } = await withConnection({ clock: host.clock, item, emit: host.emit }, () =>
        completeMultipartUpload(host.deps.transport, item.blobId!, parts, signal)
      );
      return upload.state === 'ready' ? 'attaching' : 'checking';
    } catch (err) {
      if (isApiError(err, 'not_found')) throw new UploadMoved('gone');
      if (!isApiError(err, 'conflict')) throw err;
      const stored = storedParts(item, await readOpenUpload(host, item));
      if (repaired) {
        // Retry goes on from what storage has then.
        item.view.step = 'uploading';
        throw err;
      }
      repaired = true;
      for (const [partNumber, etag] of state.etags) {
        const held = stored.get(partNumber);
        if (held !== undefined && sameEtag(held, etag)) continue;
        state.etags.delete(partNumber);
        if (held !== undefined) state.stale.set(partNumber, held);
      }
      setStatus(item, 'uploading');
      host.emit();
      await sendParts(host, item);
      setStatus(item, 'finishing');
      host.emit();
    }
  }
}

/** Until the check ends: the live message wakes this, and it asks anyway, as messages get lost. */
async function waitForCheck(host: MultipartHost, item: InternalItem): Promise<'ready' | 'failed' | 'gone' | 'open'> {
  const state = item.multipart!;
  const signal = item.controller.signal;
  const since = host.clock.now();
  for (;;) {
    const woken = new Promise<void>((resolve) => {
      state.wake = resolve;
    });
    const every = host.clock.now() - since >= CHECK_SLOW_AFTER_MS ? CHECK_SLOW_POLL_MS : CHECK_POLL_MS;
    if (!state.woken) await pause(host.clock, every, signal, woken);
    state.woken = false;
    try {
      const { upload } = await getMultipartUpload(host.deps.transport, item.blobId!, signal);
      if (upload.state === 'ready' || upload.state === 'failed' || upload.state === 'open') return upload.state;
      if (upload.state === 'aborted') return 'gone';
    } catch (err) {
      if (signal.aborted) throw createAbortError();
      if (isApiError(err, 'not_found')) return 'gone';
      if (isApiError(err) && (err.status === 401 || err.status === 403)) throw err;
    }
  }
}

/** Where a run goes for an upload the server already moved on. */
function stepFor(state: UploadMoved['state']): UploadStep | 'expired' | 'failed' {
  if (state === 'completing' || state === 'verifying') return 'checking';
  if (state === 'ready') return 'attaching';
  return state === 'failed' ? 'failed' : 'expired';
}

/** After a reload: what became of the upload. Null leaves the row waiting for its file. */
async function restore(host: MultipartHost, item: InternalItem): Promise<UploadStep | null> {
  if (host.clock.now() - item.multipart!.startedAt > UPLOAD_LIFETIME_MS) throw new UploadMoved('gone');
  const upload = await readUpload(host, item);
  if (upload.state !== 'open') {
    // A check that failed while nobody was looking reads like any other dead upload.
    if (upload.state === 'failed') throw new UploadMoved('gone');
    return stepFor(upload.state) as UploadStep;
  }
  refuseExpired(host, upload);
  item.multipart!.partSizeBytes = upload.partSizeBytes;
  item.multipart!.etags = storedParts(item, upload);
  // A row that was being checked showed the whole file.
  item.view.sentBytes = 0;
  countProgress(item);
  return null;
}

/** The chosen file is the same one only if every part that was sent or is listed matches. */
async function match(host: MultipartHost, item: InternalItem): Promise<boolean> {
  const state = item.multipart!;
  const stored = storedParts(item, await readOpenUpload(host, item));
  // A part not listed yet may still reach storage, and is then trusted without another look.
  for (const partNumber of new Set([...stored.keys(), ...Object.keys(state.digests).map(Number)])) {
    const digest = await digestOfSlice(sliceOfPart(item, partNumber), item.controller.signal);
    if (digest !== state.digests[partNumber]) return false;
  }
  return true;
}

/** Of a large file only the first bytes are read here, to see whether it is an image at all. */
async function tryThumbnail(host: MultipartHost, item: InternalItem, versionId: string): Promise<void> {
  const source = item.source;
  if (!source?.slice) return;
  // A file that can no longer be read only loses the preview.
  const head = await source.slice(0, 64).arrayBuffer().catch(() => null);
  if (!head) return;
  await storeUploadThumbnail({
    transport: host.deps.transport,
    bytes: head,
    source,
    assetId: item.view.assetId!,
    versionId,
    signal: item.controller.signal,
    retries: host.retries,
    delayMs: host.deps.thumbnailRetryDelayMs,
    make: host.deps.makeThumbnail,
    onStored: () => host.deps.onThumbnailStored?.(),
  });
}

async function attach(host: MultipartHost, item: InternalItem): Promise<void> {
  const signal = item.controller.signal;
  let versionId: string | undefined;
  try {
    const asset = await withConnection(
      { clock: host.clock, item, emit: host.emit, stop: () => item.pendingAttachCancel },
      () =>
        attachWorkspaceFile(
          host.deps.transport,
          { blobId: item.blobId!, ...(item.view.spaceId ? { spaceId: item.view.spaceId } : {}) },
          signal
        )
    );
    item.view.assetId = asset.id;
    versionId = asset.currentVersion?.id;
  } catch (err) {
    // Only a ready upload is attached, so a conflict means this blob is in the Drive already.
    if (signal.aborted || !isApiError(err, 'conflict')) throw err;
    item.attachedAfterCancel = true;
  }
  clearAttachCancelWait(item);
  host.emit();
  host.deps.onAttached?.();
  if (versionId !== undefined) await tryThumbnail(host, item, versionId);
}

async function steps(host: MultipartHost, item: InternalItem): Promise<'done' | 'interrupted' | 'queued'> {
  const state = item.multipart!;
  let step = item.resumeStep;
  if (state.first === 'restore') {
    const next = await restore(host, item);
    state.first = null;
    if (next === null) return 'interrupted';
    step = next;
  }
  for (;;) {
    if (item.controller.signal.aborted) throw createAbortError();
    item.resumeStep = step;
    setStatus(item, step);
    if (step === 'checking' || step === 'attaching') {
      item.view.progress = 1;
      item.view.sentBytes = item.view.sizeBytes;
      if (state.holdsSlot) {
        // The next large file may be sent while the server checks this one.
        state.holdsSlot = false;
        host.pump();
      }
    }
    host.emit();
    try {
      if (state.first === 'match') {
        if (!(await match(host, item))) {
          item.source = null;
          item.view.message = MULTIPART_MESSAGES.notSameFile;
          return 'interrupted';
        }
        // Sending takes the one large place, so it waits its turn like any other.
        state.first = 'refresh';
        item.resumeStep = 'uploading';
        return 'queued';
      } else if (step === 'starting') {
        await start(host, item);
        step = 'uploading';
      } else if (step === 'uploading') {
        if (!item.source) {
          // Reopened after the check, with no file left to send from: ask for it as after a reload.
          state.first = null;
          const next = await restore(host, item);
          if (next === null) return 'interrupted';
          step = next;
          continue;
        }
        if (state.first === 'refresh') {
          state.etags = storedParts(item, await readOpenUpload(host, item));
          state.first = null;
          countProgress(item);
        }
        await sendParts(host, item);
        step = 'finishing';
      } else if (step === 'finishing') {
        step = await complete(host, item);
      } else if (step === 'checking') {
        const outcome = await waitForCheck(host, item);
        if (outcome === 'failed') throw new UploadRefusedError(MULTIPART_MESSAGES.checkFailed, true);
        if (outcome === 'gone') throw new UploadMoved('gone');
        if (outcome === 'open') state.first = 'refresh';
        step = outcome === 'ready' ? 'attaching' : 'uploading';
      } else {
        await attach(host, item);
        return 'done';
      }
    } catch (err) {
      if (!(err instanceof UploadMoved)) throw err;
      if (state.first === 'match') {
        // The server has the whole file; the chosen one was not compared, so nothing reads it.
        state.first = null;
        item.source = null;
      }
      const next = stepFor(err.state);
      if (next === 'failed') throw new UploadRefusedError(MULTIPART_MESSAGES.checkFailed, true);
      if (next === 'expired') throw err;
      step = next;
    }
  }
}

export async function runMultipartUpload(host: MultipartHost, item: InternalItem): Promise<void> {
  // Read once: a retry gives the row a new controller, and this run must keep seeing its own.
  const { signal } = item.controller;
  try {
    const outcome = await steps(host, item);
    if (signal.aborted && item.view.assetId === null) return;
    if (outcome === 'done') {
      setStatus(item, 'done');
      forgetUpload(host.deps.records, item);
    } else if (outcome === 'interrupted') {
      item.view.step = 'uploading';
      setStatus(item, 'interrupted');
    } else {
      item.queued = true;
    }
  } catch (err) {
    if (item.view.assetId !== null) {
      setStatus(item, 'done');
      forgetUpload(host.deps.records, item);
    } else if (item.pendingAttachCancel && !item.cancelled) {
      await finishAttachCancel(host.deps, item);
      if (item.view.status !== 'failed') forgetUpload(host.deps.records, item);
    } else if (signal.aborted) {
      // Whoever aborted owns the row.
      return;
    } else if (err instanceof UploadMoved) expire(host, item);
    else fail(host, item, err);
  }
}
