import type { Message, QuotedMessage, SendMentions } from '../../../api/clients/chat';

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

function pickHigherRev(existing: Message, candidate: Message): Message {
  return candidate.rev > existing.rev ? candidate : existing;
}

export function mergeDedupeAndSort(existing: readonly Message[], incoming: readonly Message[]): Message[] {
  const byId = new Map<string, Message>();
  const idBySeq = new Map<number, string>();

  const insert = (m: Message) => {
    const sameId = byId.get(m.id);
    if (sameId) {
      byId.set(m.id, pickHigherRev(sameId, m));
      return;
    }
    const seqOwnerId = idBySeq.get(m.seq);
    if (seqOwnerId !== undefined) {
      const sameSeq = byId.get(seqOwnerId);
      if (sameSeq && m.rev > sameSeq.rev) {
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

export function advanceLoadedSeq(messages: readonly Message[], currentLoadedSeq: number): number {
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
 * and marks the log loaded (only `mergeLatest` does). Keeps the highest `rev` per id.
 */
export function mergeLatest(
  log: MessageLog,
  page: Message[],
  nextCursor: string | null
): MessageLog {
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
export function mergeNewer(log: MessageLog, page: Message[]): MessageLog {
  const messages = mergeDedupeAndSort(log.messages, page);
  const loadedSeq = advanceLoadedSeq(messages, log.loadedSeq);
  return { ...log, messages, loadedSeq };
}

/**
 * Prepends an older page loaded via `olderCursor` without changing `loadedSeq`, keeping highest `rev`.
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
 * Resolves a pending send into a confirmed message, deduping by seq and id (keeping highest `rev`),
 * and advances `loadedSeq` only if contiguous.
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
