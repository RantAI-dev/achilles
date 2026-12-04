import type { Message } from '../../../api/clients/chat';
import { isApiError } from '../../../api/errors';
import { advanceLoadedSeq, type MessageLog, mergeDedupeAndSort } from './messageLog';

/**
 * Applies a `message.updated` snapshot when `message.rev` is strictly greater than the cached
 * copy. Returns `{ log, dirty: true }` when a loaded log does not hold the target message so the
 * caller can mark it for reload.
 */
export function applyUpdated(
  log: MessageLog,
  message: Message
): { log: MessageLog; dirty: boolean } {
  if (!log.loaded) {
    return { log, dirty: false };
  }
  const idx = log.messages.findIndex((m) => m.id === message.id);
  if (idx === -1) {
    return { log, dirty: true };
  }
  if (message.rev <= log.messages[idx].rev) {
    return { log, dirty: false };
  }
  const messages = log.messages.map((m, i) => (i === idx ? message : m));
  return { log: { ...log, messages }, dirty: false };
}

/** Filters thread replies out before grouping so replies never split main-timeline runs. */
export function mainTimeline(messages: readonly Message[]): Message[] {
  return messages.filter((m) => m.threadRootId === null);
}

/**
 * Merges a refreshed newest page on reconnect: replaces overlapping ids by highest `rev` and keeps
 * older or newer messages already held in the log.
 */
export function mergeRefresh(
  log: MessageLog,
  page: Message[],
  nextCursor: string | null
): MessageLog {
  const messages = mergeDedupeAndSort(log.messages, page);
  const maxPageSeq = page.reduce((max, m) => (m.seq > max ? m.seq : max), 0);
  const minPageSeq = page.reduce((min, m) => (m.seq < min ? m.seq : min), Number.POSITIVE_INFINITY);
  const hasOlderCached =
    page.length > 0 && log.messages.some((m) => m.seq < minPageSeq);
  const baseLoadedSeq = Math.max(log.loadedSeq, maxPageSeq);
  const loadedSeq = advanceLoadedSeq(messages, baseLoadedSeq);
  return {
    ...log,
    messages,
    loadedSeq,
    olderCursor: hasOlderCached ? log.olderCursor : nextCursor,
    hasOlder: hasOlderCached ? log.hasOlder : nextCursor !== null,
    loaded: true,
  };
}

export function defaultIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Door 1 over plain HTTP on a LAN IP lacks a secure context for randomUUID.
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `k-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export function isRetryableSendError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AbortError') return false;
  if (isApiError(err, 'conversation_archived')) return false;
  if (!isApiError(err)) return true;
  return err.status === 0 || err.status === 429 || err.status >= 500;
}
