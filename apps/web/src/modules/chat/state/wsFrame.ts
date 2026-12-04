import type { Conversation, Message } from '../../../api/clients/chat';

export type ChatWsFrame =
  | { kind: 'ready' }
  | { kind: 'message.created'; conversationId: string; message: Message }
  | { kind: 'conversation.created'; conversationId: string }
  | { kind: 'conversation.read'; conversationId: string; lastReadSeq: number }
  | { kind: 'conversation.members_added'; conversationId: string; userIds: string[] };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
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

  switch (event.type) {
    case 'message.created': {
      const conversationId = typeof data.conversationId === 'string' ? data.conversationId : null;
      const message = asRecord(data.message) as Message | null;
      if (!conversationId || !message || typeof message.seq !== 'number') return null;
      return { kind: 'message.created', conversationId, message };
    }
    case 'conversation.created': {
      const conv = asRecord(data.conversation) as Partial<Conversation> | null;
      const conversationId =
        (conv && typeof conv.id === 'string' ? conv.id : null) ??
        (typeof data.conversationId === 'string' ? data.conversationId : null);
      if (!conversationId) return null;
      return { kind: 'conversation.created', conversationId };
    }
    case 'conversation.read': {
      const conversationId = typeof data.conversationId === 'string' ? data.conversationId : null;
      const lastReadSeq = typeof data.lastReadSeq === 'number' ? data.lastReadSeq : null;
      if (!conversationId || lastReadSeq === null) return null;
      return { kind: 'conversation.read', conversationId, lastReadSeq };
    }
    case 'conversation.members_added': {
      const conversationId = typeof data.conversationId === 'string' ? data.conversationId : null;
      if (!conversationId) return null;
      const userIds = Array.isArray(data.userIds)
        ? data.userIds.filter((id): id is string => typeof id === 'string')
        : [];
      return { kind: 'conversation.members_added', conversationId, userIds };
    }
    default:
      return null;
  }
}
