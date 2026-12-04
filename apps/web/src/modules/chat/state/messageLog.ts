import type { Message } from '../../../api/clients/chat';

export interface PendingMessage {
  key: string;
  body: string;
  attachmentIds: string[];
  status: 'sending' | 'failed';
  retryable: boolean;
}

export interface MessageLog {
  messages: Message[];
  loadedSeq: number;
  olderCursor: string | null;
  hasOlder: boolean;
  pending: PendingMessage[];
  /** True once a latest page was merged; an unloaded log only holds pending/resolved sends. */
  loaded: boolean;
}

export const EMPTY_LOG: MessageLog = {
  messages: [],
  loadedSeq: 0,
  olderCursor: null,
  hasOlder: false,
  pending: [],
  loaded: false,
};

function mergeDedupeAndSort(existing: readonly Message[], incoming: readonly Message[]): Message[] {
  const result: Message[] = [];
  const seenSeq = new Set<number>();
  const seenId = new Set<string>();

  for (const m of existing) {
    if (seenSeq.has(m.seq) || seenId.has(m.id)) continue;
    seenSeq.add(m.seq);
    seenId.add(m.id);
    result.push(m);
  }
  for (const m of incoming) {
    if (seenSeq.has(m.seq) || seenId.has(m.id)) continue;
    seenSeq.add(m.seq);
    seenId.add(m.id);
    result.push(m);
  }

  result.sort((a, b) => a.seq - b.seq);
  return result;
}

function advanceLoadedSeq(messages: readonly Message[], currentLoadedSeq: number): number {
  let loaded = currentLoadedSeq;
  for (const m of messages) {
    if (m.seq === loaded + 1) {
      loaded = m.seq;
    } else if (m.seq > loaded + 1) {
      break;
    }
  }
  return loaded;
}

/**
 * Applies a live `message.created` event to a loaded log.
 * Duplicates (`seq <= loadedSeq`) are ignored; a gap (`seq > loadedSeq + 1`) leaves the log unchanged.
 */
export function applyCreated(log: MessageLog, msg: Message): { log: MessageLog; gap: boolean } {
  if (msg.seq <= log.loadedSeq) {
    return { log, gap: false };
  }
  if (msg.seq > log.loadedSeq + 1) {
    return { log, gap: true };
  }
  const messages = mergeDedupeAndSort(log.messages, [msg]);
  const loadedSeq = advanceLoadedSeq(messages, log.loadedSeq);
  return {
    log: { ...log, messages, loadedSeq },
    gap: false,
  };
}

/**
 * Replaces the initial/latest window with `page`, sets `loadedSeq` to `max(loadedSeq, max seq of page)`,
 * and marks the log loaded (only `mergeLatest` does).
 */
export function mergeLatest(
  log: MessageLog,
  page: Message[],
  nextCursor: string | null
): MessageLog {
  const dedupedPage = mergeDedupeAndSort([], page);
  const maxPageSeq = dedupedPage.length > 0 ? dedupedPage[dedupedPage.length - 1].seq : 0;
  // Preserve any newer messages already held past the latest page so concurrent sends/events stay visible.
  const newerHeld = log.messages.filter((m) => m.seq > maxPageSeq);
  const messages = mergeDedupeAndSort(dedupedPage, newerHeld);
  const baseLoadedSeq = Math.max(log.loadedSeq, maxPageSeq);
  const loadedSeq = advanceLoadedSeq(messages, baseLoadedSeq);
  return {
    ...log,
    messages,
    loadedSeq,
    olderCursor: nextCursor,
    hasOlder: nextCursor !== null,
    loaded: true,
  };
}

/**
 * Merges an `afterSeq` catch-up page, deduping by seq/id and advancing `loadedSeq` only contiguously.
 */
export function mergeNewer(log: MessageLog, page: Message[]): MessageLog {
  const messages = mergeDedupeAndSort(log.messages, page);
  const loadedSeq = advanceLoadedSeq(messages, log.loadedSeq);
  return { ...log, messages, loadedSeq };
}

/**
 * Prepends an older page loaded via `olderCursor` without changing `loadedSeq`.
 */
export function mergeOlder(
  log: MessageLog,
  page: Message[],
  nextCursor: string | null
): MessageLog {
  const messages = mergeDedupeAndSort(page, log.messages);
  return {
    ...log,
    messages,
    olderCursor: nextCursor,
    hasOlder: nextCursor !== null,
  };
}

/** Adds or replaces an in-flight/retrying pending message keyed by `p.key`. */
export function addPending(log: MessageLog, p: PendingMessage): MessageLog {
  const existingIdx = log.pending.findIndex((item) => item.key === p.key);
  const pending =
    existingIdx === -1
      ? [...log.pending, p]
      : log.pending.map((item, idx) => (idx === existingIdx ? p : item));
  return { ...log, pending };
}

/**
 * Resolves a pending send into a confirmed message, deduping by seq and id, and advances `loadedSeq`
 * only if contiguous.
 */
export function resolvePending(log: MessageLog, key: string, msg: Message): MessageLog {
  const pending = log.pending.filter((item) => item.key !== key);
  const messages = mergeDedupeAndSort(log.messages, [msg]);
  const loadedSeq = advanceLoadedSeq(messages, log.loadedSeq);
  return { ...log, messages, loadedSeq, pending };
}

/** Marks a pending send as failed while keeping its idempotency key for optional retry. */
export function failPending(log: MessageLog, key: string, retryable: boolean): MessageLog {
  const pending = log.pending.map((item) =>
    item.key === key ? { ...item, status: 'failed' as const, retryable } : item
  );
  return { ...log, pending };
}
