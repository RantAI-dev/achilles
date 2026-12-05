import type { Conversation, Message } from '../../../api/clients/chat';
import type {
  MessageBuzzAcknowledgedEvent,
  MessageBuzzedEvent,
} from './pendingBuzzes';

export type ChatWsFrame =
  | { kind: 'ready' }
  | { kind: 'message.created'; conversationId: string; message: Message }
  | { kind: 'message.updated'; conversationId: string; message: Message }
  | ({ kind: 'message.buzzed' } & MessageBuzzedEvent)
  | ({ kind: 'message.buzz_acknowledged' } & MessageBuzzAcknowledgedEvent)
  | { kind: 'conversation.created'; conversationId: string }
  | { kind: 'conversation.read'; conversationId: string; lastReadSeq: number; unreadCount?: number }
  | { kind: 'conversation.members_added'; conversationId: string; userIds: string[] }
  | { kind: 'conversation.left'; conversationId: string; reason: string }
  | { kind: 'conversation.members_removed'; conversationId: string; userIds: string[] }
  | { kind: 'conversation.member_updated'; conversationId: string; userId: string; isActive: boolean }
  | { kind: 'conversation.member_read'; conversationId: string; userId: string; lastReadSeq: number }
  /** `member_role_changed` and `owner_transferred`: the member list is stale, so it is refetched. */
  | { kind: 'conversation.roles_changed'; conversationId: string }
  | {
      kind: 'conversation.archived';
      conversationId: string;
      archivedAt: string;
      archivedBy: string | null;
    }
  | { kind: 'conversation.unarchived'; conversationId: string; unarchivedBy: string | null }
  /** W2-13: the owner or an admin changed "new members can see chat history". */
  | {
      kind: 'conversation.history_visibility_changed';
      conversationId: string;
      historyVisibleToNewMembers: boolean;
    };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
}

/** Parses an incoming WebSocket frame into a typed chat event, or `null` if unrelated/malformed. */
export function parseChatWsFrame(frame: unknown): ChatWsFrame | null {
  const obj = asRecord(frame);
  if (!obj || typeof obj.type !== 'string') return null;

  if (obj.type === 'ready') {
    return { kind: 'ready' };
  }
  if (obj.type !== 'event') return null;

  const event = asRecord(obj.event);
  if (!event || typeof event.type !== 'string') return null;
  const data = asRecord(event.data);
  if (!data) return null;

  const conversationId = typeof data.conversationId === 'string' ? data.conversationId : null;

  switch (event.type) {
    case 'message.created': {
      const message = asRecord(data.message) as Message | null;
      if (!conversationId || !message || typeof message.seq !== 'number') return null;
      return { kind: 'message.created', conversationId, message };
    }
    case 'message.updated': {
      const message = asRecord(data.message) as Message | null;
      if (!conversationId || !message || typeof message.id !== 'string' || typeof message.rev !== 'number') {
        return null;
      }
      return { kind: 'message.updated', conversationId, message };
    }
    case 'message.buzzed': {
      const messageId = typeof data.messageId === 'string' ? data.messageId : null;
      const senderId = typeof data.senderId === 'string' ? data.senderId : null;
      const buzzId = typeof data.buzzId === 'string' ? data.buzzId : null;
      const recipientId = typeof data.recipientId === 'string' ? data.recipientId : null;
      const preview = typeof data.preview === 'string' ? data.preview : null;
      const createdAt =
        typeof data.createdAt === 'string'
          ? data.createdAt
          : typeof event.occurredAt === 'string'
            ? event.occurredAt
            : new Date().toISOString();
      if (!conversationId || !messageId || !senderId || !buzzId || !recipientId) return null;
      return {
        kind: 'message.buzzed',
        conversationId,
        messageId,
        senderId,
        buzzId,
        recipientId,
        preview,
        createdAt,
      };
    }
    case 'message.buzz_acknowledged': {
      const messageId = typeof data.messageId === 'string' ? data.messageId : null;
      const buzzId = typeof data.buzzId === 'string' ? data.buzzId : null;
      const userId = typeof data.userId === 'string' ? data.userId : null;
      const acknowledgedAt = typeof data.acknowledgedAt === 'string' ? data.acknowledgedAt : null;
      if (!conversationId || !messageId || !buzzId || !userId || !acknowledgedAt) return null;
      return {
        kind: 'message.buzz_acknowledged',
        conversationId,
        messageId,
        buzzId,
        userId,
        acknowledgedAt,
      };
    }
    case 'message.mentioned':
      // W2-2 notification center consumes message.mentioned.
      return null;
    case 'conversation.created': {
      const conv = asRecord(data.conversation) as Partial<Conversation> | null;
      const resolvedId = (conv && typeof conv.id === 'string' ? conv.id : null) ?? conversationId;
      if (!resolvedId) return null;
      return { kind: 'conversation.created', conversationId: resolvedId };
    }
    case 'conversation.read': {
      const lastReadSeq = typeof data.lastReadSeq === 'number' ? data.lastReadSeq : null;
      if (!conversationId || lastReadSeq === null) return null;
      const unreadCount = typeof data.unreadCount === 'number' ? data.unreadCount : undefined;
      return { kind: 'conversation.read', conversationId, lastReadSeq, unreadCount };
    }
    case 'conversation.members_added': {
      if (!conversationId) return null;
      return { kind: 'conversation.members_added', conversationId, userIds: stringList(data.userIds) };
    }
    case 'conversation.left': {
      if (!conversationId) return null;
      const reason = typeof data.reason === 'string' ? data.reason : 'left';
      return { kind: 'conversation.left', conversationId, reason };
    }
    case 'conversation.members_removed': {
      if (!conversationId) return null;
      return { kind: 'conversation.members_removed', conversationId, userIds: stringList(data.userIds) };
    }
    case 'conversation.member_updated': {
      const userId = typeof data.userId === 'string' ? data.userId : null;
      const isActive = typeof data.isActive === 'boolean' ? data.isActive : null;
      if (!conversationId || !userId || isActive === null) return null;
      return { kind: 'conversation.member_updated', conversationId, userId, isActive };
    }
    case 'conversation.member_role_changed':
    case 'conversation.owner_transferred': {
      if (!conversationId) return null;
      return { kind: 'conversation.roles_changed', conversationId };
    }
    case 'conversation.archived': {
      const archivedAt = typeof data.archivedAt === 'string' ? data.archivedAt : null;
      const archivedBy = typeof data.archivedBy === 'string' ? data.archivedBy : null;
      if (!conversationId || !archivedAt) return null;
      return { kind: 'conversation.archived', conversationId, archivedAt, archivedBy };
    }
    case 'conversation.unarchived': {
      if (!conversationId) return null;
      const unarchivedBy = typeof data.unarchivedBy === 'string' ? data.unarchivedBy : null;
      return { kind: 'conversation.unarchived', conversationId, unarchivedBy };
    }
    case 'conversation.history_visibility_changed': {
      if (!conversationId || typeof data.historyVisibleToNewMembers !== 'boolean') return null;
      return {
        kind: 'conversation.history_visibility_changed',
        conversationId,
        historyVisibleToNewMembers: data.historyVisibleToNewMembers,
      };
    }
    case 'conversation.member_read': {
      const userId = typeof data.userId === 'string' ? data.userId : null;
      const lastReadSeq = typeof data.lastReadSeq === 'number' ? data.lastReadSeq : null;
      if (!conversationId || !userId || lastReadSeq === null) return null;
      return { kind: 'conversation.member_read', conversationId, userId, lastReadSeq };
    }
    default:
      return null;
  }
}
