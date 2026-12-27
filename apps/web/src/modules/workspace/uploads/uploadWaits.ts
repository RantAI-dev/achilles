// The waits of an upload in parts: a clock a test can drive, and calls that outlast a lost connection.
import { createAbortError } from '../../../api/clients/blobs';
import { isApiError } from '../../../api/errors';
import { RETRY_WAITS_MS } from './multipartRules';
import { abortableDelay } from './thumbnailRetry';
import type { InternalItem } from './uploadQueueTypes';

export interface UploadClock {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const systemUploadClock: UploadClock = { now: () => Date.now(), sleep: abortableDelay };

/** No answer at all: the connection is gone, or storage refused without headers the page may read. */
export function isLostConnection(error: unknown): boolean {
  return isApiError(error) && error.status === 0;
}

export function isBusyAnswer(error: unknown): boolean {
  return isApiError(error) && (error.status === 429 || error.status >= 500);
}

export function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** Waits `ms`, or less when the browser comes back online or `wake` resolves. */
export async function pause(clock: UploadClock, ms: number, signal: AbortSignal, wake?: Promise<void>): Promise<void> {
  if (signal.aborted) throw createAbortError();
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const online = new Promise<void>((resolve) => {
    if (typeof window !== 'undefined') window.addEventListener('online', () => resolve(), { signal: stop.signal });
  });
  try {
    await Promise.race([clock.sleep(ms, stop.signal), online, ...(wake ? [wake] : [])]);
  } finally {
    signal.removeEventListener('abort', onAbort);
    stop.abort();
  }
  if (signal.aborted) throw createAbortError();
}

export function lostWaitMs(times: number): number {
  return RETRY_WAITS_MS[Math.min(times, RETRY_WAITS_MS.length - 1)];
}

/** Marks the row as waiting for the connection until the returned release is called. */
export function holdWaiting(item: InternalItem, emit: () => void): () => void {
  const state = item.multipart!;
  state.waiting += 1;
  item.view.waiting = true;
  emit();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    state.waiting -= 1;
    item.view.waiting = state.waiting > 0;
    emit();
  };
}

/**
 * One API call of a large upload, asked until it is answered: a lost connection waits for as long
 * as it takes, a busy server gets 1, 2, 4 and 8 seconds. `stop` ends the asking early.
 */
export async function withConnection<T>(
  wait: { clock: UploadClock; item: InternalItem; emit: () => void; stop?: () => boolean },
  call: () => Promise<T>
): Promise<T> {
  const { clock, item, emit, stop } = wait;
  const signal = item.controller.signal;
  let lost = 0;
  let busy = 0;
  let release: (() => void) | null = null;
  try {
    for (;;) {
      try {
        return await call();
      } catch (err) {
        if (signal.aborted || stop?.()) throw err;
        if (isLostConnection(err)) {
          release ??= holdWaiting(item, emit);
          await pause(clock, lostWaitMs(lost++), signal);
        } else if (isBusyAnswer(err) && busy < RETRY_WAITS_MS.length) {
          await pause(clock, RETRY_WAITS_MS[busy++], signal);
        } else {
          throw err;
        }
      }
    }
  } finally {
    release?.();
  }
}
