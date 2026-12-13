import type { Message, QuotedMessage, SendMentions } from '../../../api/clients/chat';

export interface LogMessage {
  id: string;
  seq: number;
  rev?: number;
}

export interface LogPending {
  key: string;
  status: 'sending' | 'failed';
  retryable: boolean;
}

export interface PendingMessage {
  key: string;
  body: string;
  attachmentIds: string[];
  threadRootId?: string | null;
  mentions?: SendMentions;
  /** The message this one quotes (W2-17); a retry resends the same id and quote. */
  replyToMessageId?: string | null;
  /** Client-built preview of the server's quote summary, shown on the pending bubble. */
  quoted?: QuotedMessage | null;
  status: 'sending' | 'failed';
  retryable: boolean;
}

export interface MessageLog<M extends LogMessage = Message, P extends LogPending = PendingMessage> {
  messages: M[];
  loadedSeq: number;
  olderCursor: string | null;
  hasOlder: boolean;
  pending: P[];
  /** True once a latest page was merged; an unloaded log only holds pending/resolved sends. */
  loaded: boolean;
}

export function emptyMessageLog<
  M extends LogMessage = Message,
  P extends LogPending = PendingMessage,
>(): MessageLog<M, P> {
  return {
    messages: [],
    loadedSeq: 0,
    olderCursor: null,
    hasOlder: false,
    pending: [],
    loaded: false,
  };
}

export const EMPTY_LOG: MessageLog = emptyMessageLog();

function pickHigherRev<M extends LogMessage>(existing: M, candidate: M): M {
  return (candidate.rev ?? 0) > (existing.rev ?? 0) ? candidate : existing;
}

export function mergeDedupeAndSort<M extends LogMessage>(
  existing: readonly M[],
  incoming: readonly M[]
): M[] {
  const byId = new Map<string, M>();
  const idBySeq = new Map<number, string>();

  const insert = (m: M) => {
    const sameId = byId.get(m.id);
    if (sameId) {
      byId.set(m.id, pickHigherRev(sameId, m));
      return;
    }
    const seqOwnerId = idBySeq.get(m.seq);
    if (seqOwnerId !== undefined) {
      const sameSeq = byId.get(seqOwnerId);
      if (sameSeq && (m.rev ?? 0) > (sameSeq.rev ?? 0)) {
        byId.delete(seqOwnerId);
        byId.set(m.id, m);
        idBySeq.set(m.seq, m.id);
      }
      return;
    }
    byId.set(m.id, m);
    idBySeq.set(m.seq, m.id);
  };

  for (const m of existing) insert(m);
  for (const m of incoming) insert(m);

  const result = [...byId.values()];
  result.sort((a, b) => a.seq - b.seq);
  return result;
}

export function advanceLoadedSeq(messages: readonly LogMessage[], currentLoadedSeq: number): number {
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
export function applyCreated<M extends LogMessage, P extends LogPending>(
  log: MessageLog<M, P>,
  msg: M
): { log: MessageLog<M, P>; gap: boolean } {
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
 * and marks the log loaded (only `mergeLatest` does). Keeps the highest `rev` per id.
 */
export function mergeLatest<M extends LogMessage, P extends LogPending>(
  log: MessageLog<M, P>,
  page: M[],
  nextCursor: string | null
): MessageLog<M, P> {
  const existingById = new Map(log.messages.map((m) => [m.id, m]));
  const pageWithHighestRev = page.map((m) => {
    const existing = existingById.get(m.id);
    return existing ? pickHigherRev(existing, m) : m;
  });
  const dedupedPage = mergeDedupeAndSort([], pageWithHighestRev);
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
 * Merges an `afterSeq` catch-up page, deduping by seq/id (keeping highest `rev`) and advancing
 * `loadedSeq` only contiguously.
 */
export function mergeNewer<M extends LogMessage, P extends LogPending>(
  log: MessageLog<M, P>,
  page: M[]
): MessageLog<M, P> {
  const messages = mergeDedupeAndSort(log.messages, page);
  const loadedSeq = advanceLoadedSeq(messages, log.loadedSeq);
  return { ...log, messages, loadedSeq };
}

/**
 * Prepends an older page loaded via `olderCursor` without changing `loadedSeq`, keeping highest `rev`.
 */
export function mergeOlder<M extends LogMessage, P extends LogPending>(
  log: MessageLog<M, P>,
  page: M[],
  nextCursor: string | null
): MessageLog<M, P> {
  const messages = mergeDedupeAndSort(page, log.messages);
  return {
    ...log,
    messages,
    olderCursor: nextCursor,
    hasOlder: nextCursor !== null,
  };
}

/** Adds or replaces an in-flight/retrying pending message keyed by `p.key`. */
export function addPending<M extends LogMessage, P extends LogPending>(
  log: MessageLog<M, P>,
  p: P
): MessageLog<M, P> {
  const existingIdx = log.pending.findIndex((item) => item.key === p.key);
  const pending =
    existingIdx === -1
      ? [...log.pending, p]
      : log.pending.map((item, idx) => (idx === existingIdx ? p : item));
  return { ...log, pending };
}

/**
 * Resolves a pending send into a confirmed message, deduping by seq and id (keeping highest `rev`),
 * and advances `loadedSeq` only if contiguous.
 */
export function resolvePending<M extends LogMessage, P extends LogPending>(
  log: MessageLog<M, P>,
  key: string,
  msg: M
): MessageLog<M, P> {
  const pending = log.pending.filter((item) => item.key !== key);
  const messages = mergeDedupeAndSort(log.messages, [msg]);
  const loadedSeq = advanceLoadedSeq(messages, log.loadedSeq);
  return { ...log, messages, loadedSeq, pending };
}

/** Marks a pending send as failed while keeping its idempotency key for optional retry. */
export function failPending<M extends LogMessage, P extends LogPending>(
  log: MessageLog<M, P>,
  key: string,
  retryable: boolean
): MessageLog<M, P> {
  const pending = log.pending.map((item) =>
    item.key === key ? { ...item, status: 'failed' as const, retryable } : item
  );
  return { ...log, pending };
}
