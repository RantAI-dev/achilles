// Sending the parts of one large file: a few at a time, each hashed from its own slice, none twice.
import { createAbortError, sha256Hex } from '../../../api/clients/blobs';
import {
  getMultipartUpload,
  getPartUrls,
  putPart,
  type MultipartUploadState,
  type PartUrl,
} from '../../../api/clients/multipartUploads';
import { isApiError } from '../../../api/errors';
import { PART_URL_BATCH, PARTS_AT_ONCE, RETRY_WAITS_MS, URL_RENEW_MARGIN_MS } from './multipartRules';
import {
  countProgress,
  partBytes,
  sameEtag,
  saveRecord,
  storedParts,
  type MultipartHost,
} from './multipartState';
import type { InternalItem } from './uploadQueueTypes';
import { holdWaiting, isBusyAnswer, isOffline, lostWaitMs, pause } from './uploadWaits';

/** The server's upload is no longer open: the run goes where it is now. */
export class UploadMoved extends Error {
  constructor(readonly state: Exclude<MultipartUploadState, 'open'> | 'gone') {
    super(`upload is ${state}`);
  }
}

let hashing: Promise<unknown> = Promise.resolve();

/** The digest of one slice; one slice at a time is read into memory. */
export function digestOfSlice(slice: Blob, signal: AbortSignal): Promise<string> {
  const next = hashing.then(async () => {
    if (signal.aborted) throw createAbortError();
    return sha256Hex(await slice.arrayBuffer());
  });
  hashing = next.catch(() => undefined);
  return next;
}

export function sliceOfPart(item: InternalItem, partNumber: number): Blob {
  const start = (partNumber - 1) * item.multipart!.partSizeBytes;
  return item.source!.slice!(start, start + partBytes(item, partNumber));
}

/** Presigned URLs, asked for a few ahead and shared by the parts in flight. */
function partUrls(host: MultipartHost, item: InternalItem, wanted: () => number[]) {
  const cache = new Map<number, { url: string; expiresAt: number; batch: number }>();
  let batches = 0;
  let pending: Promise<unknown> | null = null;

  const fresh = (partNumber: number) => {
    const entry = cache.get(partNumber);
    return entry && entry.expiresAt - host.clock.now() > URL_RENEW_MARGIN_MS ? entry : null;
  };

  return {
    async get(partNumber: number, signal: AbortSignal): Promise<{ url: string; batch: number }> {
      for (;;) {
        const held = fresh(partNumber);
        if (held) return held;
        if (!pending) break;
        await pending.catch(() => undefined);
      }
      const ahead = wanted().filter((other) => other !== partNumber && !fresh(other));
      const request = getPartUrls(
        host.deps.transport,
        item.blobId!,
        [partNumber, ...ahead].slice(0, PART_URL_BATCH),
        signal
      );
      pending = request;
      try {
        const answer = await request;
        const batch = (batches += 1);
        const expiresAt = Date.parse(answer.expiresAt);
        const issued = new Map<number, PartUrl>(answer.parts.map((part) => [part.partNumber, part]));
        for (const part of issued.values()) cache.set(part.partNumber, { url: part.url, expiresAt, batch });
        // A URL just issued is used whatever this machine's clock says about its lifetime.
        return { url: issued.get(partNumber)!.url, batch };
      } finally {
        pending = null;
      }
    },
    /** URLs issued together expire together, so one refusal drops its whole batch once. */
    drop(batch: number): void {
      for (const [partNumber, entry] of cache) {
        if (entry.batch <= batch) cache.delete(partNumber);
      }
    },
  };
}

/** Sends every part storage does not have yet. Throws `UploadMoved` when the upload left `open`. */
export async function sendParts(host: MultipartHost, item: InternalItem): Promise<void> {
  const state = item.multipart!;
  const { transport, external, records } = host.deps;
  const count = Math.ceil(item.view.sizeBytes! / state.partSizeBytes);
  const waiting: number[] = [];
  for (let n = 1; n <= count; n += 1) if (!state.etags.has(n)) waiting.push(n);
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  item.controller.signal.addEventListener('abort', onAbort, { once: true });
  const signal = stop.signal;
  const inFlight = new Set<number>();
  const urls = partUrls(host, item, () => [...inFlight, ...waiting]);

  const accept = (partNumber: number, etag: string) => {
    state.etags.set(partNumber, etag);
    state.loaded.delete(partNumber);
    countProgress(item);
    host.emit();
  };

  /** Whether an earlier PUT reached storage after all, its answer lost. */
  const alreadyStored = async (partNumber: number): Promise<boolean> => {
    const { upload } = await getMultipartUpload(transport, item.blobId!, signal);
    if (upload.state !== 'open') throw new UploadMoved(upload.state);
    const etag = storedParts(item, upload).get(partNumber);
    const stale = state.stale.get(partNumber);
    if (etag === undefined || (stale !== undefined && sameEtag(stale, etag))) return false;
    accept(partNumber, etag);
    return true;
  };

  const sendOne = async (partNumber: number): Promise<void> => {
    const slice = sliceOfPart(item, partNumber);
    state.digests[partNumber] = await digestOfSlice(slice, signal);
    saveRecord(records, item);
    let attempted = false;
    let renewed = false;
    let failures = 0;
    let lost = 0;
    let release: (() => void) | null = null;
    try {
      for (;;) {
        let batch = 0;
        try {
          if (attempted && (await alreadyStored(partNumber))) return;
          const target = await urls.get(partNumber, signal);
          batch = target.batch;
          attempted = true;
          const etag = await putPart(external, target.url, slice, {
            signal,
            onProgress: (fraction) => {
              if (signal.aborted) return;
              // Bytes moving again: the connection is back.
              if (fraction > 0) release?.();
              state.loaded.set(partNumber, fraction * slice.size);
              countProgress(item);
              host.emit();
            },
          });
          accept(partNumber, etag);
          return;
        } catch (err) {
          state.loaded.delete(partNumber);
          if (signal.aborted) throw createAbortError();
          if (err instanceof UploadMoved) throw err;
          if (isApiError(err, 'not_found') && batch === 0) throw new UploadMoved('gone');
          // Status 0 is a lost connection or an expired URL; storage may also answer 403 to one.
          const unanswered = isApiError(err) && err.status === 0;
          if (unanswered || (isApiError(err) && err.status === 403 && batch > 0)) {
            urls.drop(batch);
            if (!renewed && !isOffline()) {
              renewed = true;
              continue;
            }
          }
          // A 403 that can be read and outlasts a new URL is a refusal, not a lost connection.
          if (unanswered) {
            release ??= holdWaiting(item, host.emit);
            await pause(host.clock, lostWaitMs(lost++), signal);
          } else {
            const retryable = batch > 0 || isBusyAnswer(err);
            if (!retryable || failures >= RETRY_WAITS_MS.length) throw err;
            await pause(host.clock, RETRY_WAITS_MS[failures++], signal);
          }
        }
      }
    } finally {
      release?.();
    }
  };

  let failure: unknown = null;
  const worker = async () => {
    for (;;) {
      const partNumber = waiting.shift();
      if (partNumber === undefined) return;
      inFlight.add(partNumber);
      try {
        await sendOne(partNumber);
      } catch (err) {
        // The first failure is the one to report; the others stop because of it.
        failure ??= err;
        stop.abort();
        return;
      } finally {
        inFlight.delete(partNumber);
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(PARTS_AT_ONCE, waiting.length) }, worker));
  } finally {
    item.controller.signal.removeEventListener('abort', onAbort);
    state.loaded.clear();
  }
  if (item.controller.signal.aborted) throw createAbortError();
  if (failure !== null) throw failure;
}
