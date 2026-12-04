import type { QueryClient } from '@tanstack/react-query';
import type { Message } from '../../../api/clients/chat';
import { listReplies, type ReactionSet } from '../../../api/clients/chatMessageActions';
import type { Transport } from '../../../api/http';
import { chatKeys } from '../../../api/queries/chatKeys';
import { type MessageLog, mergeDedupeAndSort } from './messageLog';
import { applyUpdated } from './messagePatches';

export interface ThreadLog {
  rootId: string;
  replies: Message[];
  olderCursor: string | null;
  hasOlder: boolean;
  loaded: boolean;
}

export interface PinsLog {
  pins: Message[];
  nextCursor: string | null;
  loaded: boolean;
}

export function threadQueryKey(epoch: number, conversationId: string, rootId: string) {
  return ['chat', epoch, 'thread', conversationId, rootId] as const;
}

export function pinsQueryKey(epoch: number, conversationId: string) {
  return ['chat', epoch, 'pins', conversationId] as const;
}

export function messageQueryKey(epoch: number, conversationId: string, messageId: string) {
  return ['chat', epoch, 'message', conversationId, messageId] as const;
}

export function EMPTY_THREAD_LOG(rootId: string): ThreadLog {
  return {
    rootId,
    replies: [],
    olderCursor: null,
    hasOlder: false,
    loaded: false,
  };
}

export function mergeThreadPage(
  log: ThreadLog,
  page: Message[],
  nextCursor: string | null,
  mode: 'replace' | 'catchup' = 'replace'
): ThreadLog {
  const replies = mergeDedupeAndSort(log.replies, page);
  return {
    ...log,
    replies,
    olderCursor: mode === 'catchup' ? log.olderCursor : nextCursor,
    hasOlder: mode === 'catchup' ? log.hasOlder : nextCursor !== null,
    loaded: true,
  };
}

export function applyThreadCreated(log: ThreadLog, message: Message): ThreadLog {
  if (!log.loaded || message.threadRootId !== log.rootId) {
    return log;
  }
  const existing = log.replies.find((m) => m.id === message.id);
  if (existing && message.rev <= existing.rev) {
    return log;
  }
  return {
    ...log,
    replies: mergeDedupeAndSort(log.replies, [message]),
  };
}

export function applyThreadUpdated(log: ThreadLog, message: Message): ThreadLog {
  if (!log.loaded) return log;
  const idx = log.replies.findIndex((m) => m.id === message.id);
  if (idx === -1 || message.rev <= log.replies[idx].rev) {
    return log;
  }
  return {
    ...log,
    replies: log.replies.map((m, i) => (i === idx ? message : m)),
  };
}

export function threadNeedsCatchUp(
  log: ThreadLog,
  root: Message
): { afterSeq: number } | null {
  if (!log.loaded) return null;
  const lastSeq = log.replies.length > 0 ? log.replies[log.replies.length - 1].seq : 0;
  if (!log.hasOlder) {
    return root.replyCount > log.replies.length ? { afterSeq: lastSeq } : null;
  }
  if (root.lastReplyAt !== null) {
    const lastReply = log.replies[log.replies.length - 1];
    if (!lastReply || root.lastReplyAt > lastReply.createdAt) {
      return { afterSeq: lastSeq };
    }
  }
  return null;
}

function comparePinsDesc(a: Message, b: Message): number {
  if (a.pinnedAt !== b.pinnedAt) {
    if (a.pinnedAt === null) return 1;
    if (b.pinnedAt === null) return -1;
    return a.pinnedAt > b.pinnedAt ? -1 : 1;
  }
  return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
}

export function patchMessageInCaches(
  queryClient: QueryClient,
  epoch: number,
  conversationId: string,
  message: Message
): void {
  queryClient.setQueryData<MessageLog>(chatKeys.messages(epoch, conversationId), (prev) =>
    prev ? applyUpdated(prev, message).log : prev
  );
  if (message.threadRootId !== null) {
    queryClient.setQueryData<ThreadLog>(
      threadQueryKey(epoch, conversationId, message.threadRootId),
      (prev) => (prev ? applyThreadUpdated(prev, message) : prev)
    );
  }
  queryClient.setQueryData<Message>(
    messageQueryKey(epoch, conversationId, message.id),
    (prev) => (prev && message.rev > prev.rev ? message : prev)
  );
  queryClient.setQueryData<PinsLog>(pinsQueryKey(epoch, conversationId), (prev) => {
    if (!prev || !prev.loaded) return prev;
    const idx = prev.pins.findIndex((m) => m.id === message.id);
    if (message.pinnedAt === null) {
      if (idx === -1 || message.rev <= prev.pins[idx].rev) return prev;
      return { ...prev, pins: prev.pins.filter((m) => m.id !== message.id) };
    }
    if (idx !== -1) {
      if (message.rev <= prev.pins[idx].rev) return prev;
      const pins = prev.pins.map((m, i) => (i === idx ? message : m)).sort(comparePinsDesc);
      return { ...prev, pins };
    }
    const pins = [message, ...prev.pins].sort(comparePinsDesc);
    return { ...prev, pins };
  });
}

function patchMessageReaction(msg: Message, set: ReactionSet): Message {
  if (msg.id !== set.messageId || set.rev <= msg.rev) return msg;
  // A gap means another change (a pin, a reply) has not arrived; keeping rev lets its event apply.
  return { ...msg, reactions: set.reactions, rev: set.rev === msg.rev + 1 ? set.rev : msg.rev };
}

export function patchReactionSetInCaches(
  queryClient: QueryClient,
  epoch: number,
  conversationId: string,
  set: ReactionSet
): void {
  queryClient.setQueryData<MessageLog>(chatKeys.messages(epoch, conversationId), (prev) => {
    if (!prev) return prev;
    const idx = prev.messages.findIndex((m) => m.id === set.messageId);
    if (idx === -1 || set.rev <= prev.messages[idx].rev) return prev;
    return {
      ...prev,
      messages: prev.messages.map((m, i) => (i === idx ? patchMessageReaction(m, set) : m)),
    };
  });

  const threadQueries = queryClient.getQueriesData<ThreadLog>({
    queryKey: ['chat', epoch, 'thread', conversationId],
  });
  for (const [key, log] of threadQueries) {
    if (!log || !log.loaded) continue;
    const idx = log.replies.findIndex((m) => m.id === set.messageId);
    if (idx === -1 || set.rev <= log.replies[idx].rev) continue;
    queryClient.setQueryData<ThreadLog>(key, {
      ...log,
      replies: log.replies.map((m, i) => (i === idx ? patchMessageReaction(m, set) : m)),
    });
  }

  queryClient.setQueryData<Message>(
    messageQueryKey(epoch, conversationId, set.messageId),
    (prev) => (prev ? patchMessageReaction(prev, set) : prev)
  );

  queryClient.setQueryData<PinsLog>(pinsQueryKey(epoch, conversationId), (prev) => {
    if (!prev || !prev.loaded) return prev;
    const idx = prev.pins.findIndex((m) => m.id === set.messageId);
    if (idx === -1 || set.rev <= prev.pins[idx].rev) return prev;
    return {
      ...prev,
      pins: prev.pins.map((m, i) => (i === idx ? patchMessageReaction(m, set) : m)),
    };
  });
}

const THREAD_CATCH_UP_LIMIT = 100;

export async function catchUpThreadReplies(
  transport: Transport,
  queryClient: QueryClient,
  epoch: number,
  conversationId: string,
  rootId: string,
  isStopped: () => boolean
): Promise<void> {
  const key = threadQueryKey(epoch, conversationId, rootId);
  const current = queryClient.getQueryData<ThreadLog>(key);
  if (!current || !current.loaded) return;

  const afterSeq = current.replies.length > 0 ? current.replies[current.replies.length - 1].seq : 0;
  let cursor: string | undefined;
  for (;;) {
    if (isStopped()) return;
    const page = await listReplies(
      transport,
      conversationId,
      rootId,
      cursor !== undefined ? { cursor, limit: THREAD_CATCH_UP_LIMIT } : { afterSeq, limit: THREAD_CATCH_UP_LIMIT }
    );
    if (isStopped()) return;
    if (page.data.length > 0) {
      queryClient.setQueryData<ThreadLog>(key, (prev) =>
        prev ? mergeThreadPage(prev, page.data, prev.olderCursor, 'catchup') : prev
      );
    }
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
}
