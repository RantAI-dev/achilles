import { createAbortError } from '../../../api/clients/blobs';
import { isApiError } from '../../../api/errors';

/**
 * Retrying one Drive thumbnail PUT. The server takes at most 64 thumbnail uploads at once
 * and 16 per organization, and answers 503 with a short Retry-After when a place is taken:
 * that refusal is exactly the one worth waiting out, because the file would otherwise keep
 * its type icon for good. A Retry-After of 60 or more is the storage-off answer instead, so
 * it stays final, as `isServerBusy` in api/errors.ts already classes it.
 */

/** Retries after the first thumbnail PUT, on top of the first try itself. */
export const THUMBNAIL_MAX_RETRIES = 3;

/** The first wait when the refusal carries no Retry-After; each later wait doubles it. */
export const THUMBNAIL_RETRY_BASE_MS = 1_000;

/** No single wait, Retry-After included, is longer than this. */
export const THUMBNAIL_RETRY_MAX_MS = 30_000;

/** At most this many detached thumbnail retry PUTs run at once: a wave of refusals waits its turn instead of stampeding the per-org thumbnail limit together. */
export const THUMBNAIL_RETRY_CONCURRENCY = 2;

/** Whether asking again can land this thumbnail: busy, throttled or a failed call, never a refusal of the bytes, the caller or the file. */
export function isRetryableThumbnailError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false;
  if (!isApiError(error)) return true;
  if (error.status === 0 || error.status === 429) return true;
  if (error.status === 503) return error.retryAfterSeconds === null || error.retryAfterSeconds < 60;
  return error.status >= 500;
}

/** How long to wait before the next try: the server's Retry-After when it gave one, else a doubling backoff, each capped. */
export function thumbnailRetryDelayMs(error: unknown, retriesSoFar: number): number {
  if (isApiError(error) && error.retryAfterSeconds !== null && error.retryAfterSeconds > 0) {
    return Math.min(error.retryAfterSeconds * 1000, THUMBNAIL_RETRY_MAX_MS);
  }
  return Math.min(THUMBNAIL_RETRY_BASE_MS * 2 ** retriesSoFar, THUMBNAIL_RETRY_MAX_MS);
}

/** Resolves after `ms`, or rejects AbortError at once when the signal fires; the timer is cleared either way. */
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(createAbortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface ThumbnailRetryDeps {
  put: () => Promise<unknown>;
  signal: AbortSignal;
  /** The refusal the first store already met; each retry waits on the latest refusal. */
  error: unknown;
  maxRetries?: number;
  /** The wait before each retry; defaults to `thumbnailRetryDelayMs`. */
  delayMs?: (error: unknown, retriesSoFar: number) => number;
  /** Bounds how many retry PUTs run at once: resolves with the slot release, rejects AbortError when the signal fires while waiting for a slot. */
  acquireRetrySlot?: (signal: AbortSignal) => Promise<() => void>;
  /** Called once when a retry lands, unless the signal fired meanwhile. */
  onStored?: () => void;
}

/**
 * Waits out one refused thumbnail store, within the retry limit, for a caller that has
 * detached the retries from the upload row: the row settles and the merged batch refresh
 * proceeds while this waits, and an abort clears the timer and drops the callback, so a
 * detached retry never rejects and never fires after its queue ended.
 */
export async function retryThumbnailAfterRefusal(deps: ThumbnailRetryDeps): Promise<void> {
  const maxRetries = deps.maxRetries ?? THUMBNAIL_MAX_RETRIES;
  const delayMs = deps.delayMs ?? thumbnailRetryDelayMs;
  let error = deps.error;
  for (let retries = 0; retries < maxRetries; retries += 1) {
    if (deps.signal.aborted || !isRetryableThumbnailError(error)) return;
    let release: (() => void) | undefined;
    try {
      await abortableDelay(delayMs(error, retries), deps.signal);
      // The slot is taken only around the PUT itself, so waiting out a refusal never
      // holds one; an abort while queued for a slot drops this retry instead.
      release = deps.acquireRetrySlot ? await deps.acquireRetrySlot(deps.signal) : undefined;
      if (deps.signal.aborted) return;
      await deps.put();
    } catch (err) {
      if (deps.signal.aborted) return;
      error = err;
      continue;
    } finally {
      release?.();
    }
    if (!deps.signal.aborted) {
      try {
        deps.onStored?.();
      } catch {
        // A throwing refresh must not escape a detached retry.
      }
    }
    return;
  }
}

/**
 * The queue-lifetime gate for detached thumbnail retries: one abort signal for every
 * retry spawned in the current lifecycle, plus the concurrency bound above. Ending the
 * lifecycle (unmount, session switch) aborts that signal — waiting retries drop out and
 * in-flight retry PUTs are aborted — and installs a fresh signal for the next spawn, so
 * a retry detached from a settled or dismissed row still stops with its queue.
 */
export class ThumbnailRetryGate {
  private controller = new AbortController();
  private active = 0;
  private waiters: Array<() => void> = [];

  abortAll(): void {
    this.controller.abort();
    this.controller = new AbortController();
  }

  /** Starts one detached retry on the current lifecycle signal, bounded by the gate. */
  launchRetry(task: {
    put: (signal: AbortSignal) => Promise<unknown>;
    error: unknown;
    delayMs?: (error: unknown, retriesSoFar: number) => number;
    onStored?: () => void;
  }): void {
    const signal = this.controller.signal;
    void retryThumbnailAfterRefusal({
      put: () => task.put(signal),
      signal,
      error: task.error,
      delayMs: task.delayMs,
      acquireRetrySlot: this.acquireRetrySlot,
      onStored: task.onStored,
    });
  }

  private acquireRetrySlot = (signal: AbortSignal): Promise<() => void> => {
    if (signal.aborted) return Promise.reject(createAbortError());
    if (this.active < THUMBNAIL_RETRY_CONCURRENCY && this.waiters.length === 0) {
      this.active += 1;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const gate = this;
      function grant() {
        signal.removeEventListener('abort', onAbort);
        gate.active += 1;
        resolve(gate.makeRelease());
      }
      function onAbort() {
        gate.waiters = gate.waiters.filter((waiter) => waiter !== grant);
        reject(createAbortError());
      }
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(grant);
    });
  };

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      while (this.active < THUMBNAIL_RETRY_CONCURRENCY && this.waiters.length > 0) {
        this.waiters.shift()?.();
      }
    };
  }
}
