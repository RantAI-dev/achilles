import type { Conversation, Message } from '../../../api/clients/chat';

/** Matches server order: `lastMessageAt DESC NULLS LAST, createdAt DESC, id DESC`. */
export function compareConversationsDesc(a: Conversation, b: Conversation): number {
  if (a.lastMessageAt !== b.lastMessageAt) {
    if (a.lastMessageAt === null) return 1;
    if (b.lastMessageAt === null) return -1;
    return a.lastMessageAt > b.lastMessageAt ? -1 : 1;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt > b.createdAt ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id > b.id ? -1 : 1;
  }
  return 0;
}

export function dedupeAndSortConversations(list: readonly Conversation[]): Conversation[] {
  const seen = new Set<string>();
  const out: Conversation[] = [];
  for (const conv of list) {
    if (seen.has(conv.id)) continue;
    seen.add(conv.id);
    out.push(conv);
  }
  out.sort(compareConversationsDesc);
  return out;
}

export function upsertConversation(
  list: readonly Conversation[] | undefined,
  conv: Conversation
): Conversation[] {
  const next = list ? list.filter((c) => c.id !== conv.id) : [];
  next.push(conv);
  next.sort(compareConversationsDesc);
  return next;
}

export function mergeServerConversations(
  existingList: readonly Conversation[] | undefined,
  serverList: readonly Conversation[]
): Conversation[] {
  const existingById = new Map((existingList ?? []).map((c) => [c.id, c]));
  const merged = serverList.map((serverConv) => {
    const local = existingById.get(serverConv.id);
    if (local && local.lastSeq > serverConv.lastSeq) {
      return {
        ...serverConv,
        lastSeq: local.lastSeq,
        lastMessageAt:
          serverConv.lastMessageAt === null ||
          (local.lastMessageAt !== null && local.lastMessageAt > serverConv.lastMessageAt)
            ? local.lastMessageAt
            : serverConv.lastMessageAt,
        updatedAt: local.updatedAt > serverConv.updatedAt ? local.updatedAt : serverConv.updatedAt,
        unreadCount: Math.max(serverConv.unreadCount, local.unreadCount),
      };
    }
    return serverConv;
  });
  // A conversation upserted while the list request was in flight (conversation.created, create
  // hooks) is missing from the older server snapshot; chat has no delete, so keep it (docs/chat.md).
  const serverIds = new Set(serverList.map((c) => c.id));
  for (const [id, local] of existingById) {
    if (!serverIds.has(id)) merged.push(local);
  }
  return dedupeAndSortConversations(merged);
}

export function applyMessageSummaryToConversation(
  existing: Conversation,
  message: Message,
  selfUserId: string,
  isActive: boolean
): Conversation {
  const isSelf = message.senderId === selfUserId;
  return {
    ...existing,
    lastSeq: message.seq,
    lastMessageAt:
      existing.lastMessageAt === null || message.createdAt > existing.lastMessageAt
        ? message.createdAt
        : existing.lastMessageAt,
    updatedAt: message.createdAt > existing.updatedAt ? message.createdAt : existing.updatedAt,
    lastReadSeq: isSelf ? Math.max(existing.lastReadSeq, message.seq) : existing.lastReadSeq,
    unreadCount: !isSelf && !isActive ? existing.unreadCount + 1 : existing.unreadCount,
  };
}
