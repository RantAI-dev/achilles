import type { Message } from '../../../api/clients/chat';
import { isApiError } from '../../../api/errors';
import { advanceLoadedSeq, type MessageLog, mergeDedupeAndSort } from './messageLog';
import { randomUuid } from '../../../lib/randomUuid';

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
  return randomUuid();
}

export function isRetryableSendError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AbortError') return false;
  if (isApiError(err, 'conversation_archived')) return false;
  if (!isApiError(err)) return true;
  return err.status === 0 || err.status === 429 || err.status >= 500;
}
