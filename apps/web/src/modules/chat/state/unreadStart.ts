import { useState } from 'react';
import type { Conversation, Message } from '../../../api/clients/chat';
import type { DaySection } from './messageGroups';

/** What was unread when the room opened: messages after `after`, up to `through`. */
interface UnreadSpan {
  conversationId: string;
  after: number;
  through: number;
}

const NO_ROOM: UnreadSpan = { conversationId: '', after: 0, through: 0 };

const spanOf = (c: Conversation | null): UnreadSpan =>
  c === null
    ? NO_ROOM
    : { conversationId: c.id, after: c.lastReadSeq, through: c.unreadCount > 0 ? c.lastSeq : c.lastReadSeq };

/**
 * Keeps the unread span a room opened with. Opening marks the room read at once, so the live cursor
 * cannot tell where the new messages start; the span stays until another room opens.
 */
export function useUnreadSpan(conversation: Conversation | null): UnreadSpan {
  const [span, setSpan] = useState(() => spanOf(conversation));
  if (span.conversationId === (conversation?.id ?? '')) return span;
  const next = spanOf(conversation);
  setSpan(next);
  return next;
}

/**
 * The first message somebody else sent in the span. Null when the span is empty, or when it may
 * start in history that is not loaded yet, where a divider would sit in the wrong place.
 */
export function firstUnreadId(
  messages: readonly Message[],
  span: Pick<UnreadSpan, 'after' | 'through'>,
  selfUserId: string,
  hasOlder: boolean
): string | null {
  if (span.through <= span.after) return null;
  if (hasOlder && !messages.some((m) => m.seq <= span.after)) return null;
  return messages.find((m) => m.seq > span.after && m.seq <= span.through && m.senderId !== selfUserId)?.id ?? null;
}

/** Splits the run that holds `messageId`, so that message starts a run of its own. */
export function splitRunAt(sections: DaySection[], messageId: string | null): DaySection[] {
  if (messageId === null) return sections;
  return sections.map((section) => ({
    ...section,
    runs: section.runs.flatMap((run) => {
      const at = run.messages.findIndex((m) => m.id === messageId);
      if (at <= 0) return [run];
      return [
        { ...run, messages: run.messages.slice(0, at) },
        { ...run, messages: run.messages.slice(at) },
      ];
    }),
  }));
}
