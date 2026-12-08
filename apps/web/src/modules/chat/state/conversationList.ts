import type { Conversation, Message } from '../../../api/clients/chat';
import { listAttachmentPreview } from '../../../lib/notifications/messagePreview';

/** Server rule (docs/chat.md, W2-1 additions): first 200 Unicode scalar values, no ellipsis. */
export function previewBody(body: string): string {
  return Array.from(body).slice(0, 200).join('');
}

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

/**
 * The cached archive fields when an archive or unarchive patch reached the cache after the fetch started.
 * That patch is newer than the list answer, which may still show the old archive state.
 */
function archivePatchSince(
  start: Conversation | undefined,
  local: Conversation | undefined
): Pick<Conversation, 'archivedAt' | 'archivedBy'> | null {
  if (!start || !local) return null;
  if (start.archivedAt === local.archivedAt && start.archivedBy === local.archivedBy) return null;
  return { archivedAt: local.archivedAt, archivedBy: local.archivedBy };
}

/**
 * Three-way merge of the cache when the fetch started, the cache now, and the server response:
 * ids added meanwhile stay, ids removed meanwhile (e.g. via leave) stay removed, and the rest
 * follow the server while preserving a local `lastSeq` that is ahead.
 */
export function mergeServerConversations(
  startSnapshot: readonly Conversation[] | undefined,
  current: readonly Conversation[] | undefined,
  serverList: readonly Conversation[]
): Conversation[] {
  const startById = new Map((startSnapshot ?? []).map((c) => [c.id, c]));
  const currentById = new Map((current ?? []).map((c) => [c.id, c]));
  const serverIds = new Set(serverList.map((c) => c.id));
  const merged: Conversation[] = [];

  for (const fetched of serverList) {
    // Dropped locally while the fetch was in flight (conversation.left or leave).
    if (startById.has(fetched.id) && !currentById.has(fetched.id)) {
      continue;
    }
    const local = currentById.get(fetched.id);
    const archivePatch = archivePatchSince(startById.get(fetched.id), local);
    const serverConv = archivePatch ? { ...fetched, ...archivePatch } : fetched;
    if (local && local.lastSeq > serverConv.lastSeq) {
      merged.push({
        ...serverConv,
        lastSeq: local.lastSeq,
        lastMessageAt:
          serverConv.lastMessageAt === null ||
          (local.lastMessageAt !== null && local.lastMessageAt > serverConv.lastMessageAt)
            ? local.lastMessageAt
            : serverConv.lastMessageAt,
        lastMessage: local.lastMessage ?? serverConv.lastMessage,
        updatedAt: local.updatedAt > serverConv.updatedAt ? local.updatedAt : serverConv.updatedAt,
        unreadCount: Math.max(serverConv.unreadCount, local.unreadCount),
      });
    } else {
      merged.push(serverConv);
    }
  }

  for (const [id, local] of currentById) {
    if (!startById.has(id) && !serverIds.has(id)) {
      merged.push(local);
    }
  }

  return dedupeAndSortConversations(merged);
}

export function applyMessageSummaryToConversation(
  existing: Conversation,
  message: Message,
  selfUserId: string,
  isActive: boolean,
  senderDisplayName?: string
): Conversation {
  const isSelf = message.senderId === selfUserId;
  const resolvedName =
    senderDisplayName ??
    (existing.peer?.userId === message.senderId ? existing.peer.displayName : undefined) ??
    (existing.lastMessage?.senderId === message.senderId
      ? existing.lastMessage.senderDisplayName
      : undefined) ??
    '';
  return {
    ...existing,
    lastSeq: message.seq,
    lastMessageAt:
      existing.lastMessageAt === null || message.createdAt > existing.lastMessageAt
        ? message.createdAt
        : existing.lastMessageAt,
    lastMessage: {
      id: message.id,
      seq: message.seq,
      senderId: message.senderId,
      senderDisplayName: resolvedName,
      body: previewBody(message.body),
      attachmentCount: message.attachments.length,
      attachmentPreview: listAttachmentPreview(message.body, message.attachments),
      createdAt: message.createdAt,
      threadRootId: message.threadRootId,
      kind: message.kind ?? 'text',
      system: message.system ?? null,
    },
    updatedAt: message.createdAt > existing.updatedAt ? message.createdAt : existing.updatedAt,
    lastReadSeq: isSelf ? Math.max(existing.lastReadSeq, message.seq) : existing.lastReadSeq,
    unreadCount: !isSelf && !isActive ? existing.unreadCount + 1 : existing.unreadCount,
  };
}
