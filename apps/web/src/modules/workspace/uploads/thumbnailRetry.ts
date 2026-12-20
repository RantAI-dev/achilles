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

/** No single wait, Retry-After included, holds an upload slot longer than this. */
export const THUMBNAIL_RETRY_MAX_MS = 30_000;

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

export interface ThumbnailPutDeps {
  put: () => Promise<void>;
  signal: AbortSignal;
  maxRetries?: number;
  /** The wait before each retry; defaults to `thumbnailRetryDelayMs`. */
  delayMs?: (error: unknown, retriesSoFar: number) => number;
}

/**
 * PUTs one thumbnail, waiting out transient refusals within the retry limit.
 * True only when a PUT landed; a final refusal, the limit, or an abort all answer false,
 * and the caller keeps the upload itself done either way.
 */
export async function putThumbnailWithRetry(deps: ThumbnailPutDeps): Promise<boolean> {
  const maxRetries = deps.maxRetries ?? THUMBNAIL_MAX_RETRIES;
  const delayMs = deps.delayMs ?? thumbnailRetryDelayMs;
  for (let retries = 0; ; retries += 1) {
    if (deps.signal.aborted) return false;
    try {
      await deps.put();
      return true;
    } catch (error) {
      if (retries >= maxRetries || !isRetryableThumbnailError(error)) return false;
      try {
        await abortableDelay(delayMs(error, retries), deps.signal);
      } catch {
        return false;
      }
    }
  }
}
