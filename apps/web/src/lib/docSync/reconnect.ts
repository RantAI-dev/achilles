// Reconnect backoff and HTTP failure classification for document sync.
import { isApiError } from '../../api/errors';

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 15_000;
const LIVE_RESET_MS = 10_000;
const RETRY_AFTER_JITTER_MS = 2000;

export type HttpFailure =
  | { kind: 'forbidden' }
  | { kind: 'unauthenticated' }
  | { kind: 'retry'; retryAfterSeconds: number | null }
  | { kind: 'unknown' };

export function classifyHttpError(error: unknown): HttpFailure {
  if (!isApiError(error)) return { kind: 'retry', retryAfterSeconds: null };
  if (error.status === 403 || error.status === 404) return { kind: 'forbidden' };
  if (error.status === 401) return { kind: 'unauthenticated' };
  if (error.status === 429 || error.status === 0 || error.status >= 500) {
    return { kind: 'retry', retryAfterSeconds: error.retryAfterSeconds };
  }
  if (error.status >= 400 && error.status < 500) return { kind: 'unknown' };
  return { kind: 'retry', retryAfterSeconds: error.retryAfterSeconds };
}

export function retryAfterDelay(retryAfterSeconds: number | null, random: () => number): number {
  if (retryAfterSeconds === null || retryAfterSeconds <= 0) return 0;
  return retryAfterSeconds * 1000 + Math.round(random() * RETRY_AFTER_JITTER_MS);
}

export class ReconnectBackoff {
  private attempt = 0;
  private liveSince: number | null = null;

  recordLive(now: number): void {
    if (this.liveSince === null) this.liveSince = now;
  }

  onDisconnect(now: number): void {
    if (this.liveSince !== null && now - this.liveSince >= LIVE_RESET_MS) {
      this.attempt = 0;
    }
    this.liveSince = null;
  }

  nextDelay(random: () => number, minMs = 0): number {
    const base = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** this.attempt);
    this.attempt += 1;
    const jittered = Math.round(base * (0.5 + random() * 0.5));
    return Math.max(minMs, jittered);
  }

  reset(): void {
    this.attempt = 0;
    this.liveSince = null;
  }
}
