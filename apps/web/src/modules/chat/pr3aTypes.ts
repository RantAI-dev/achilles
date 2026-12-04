import type { Message } from '../../api/clients/chat';

export type MessageKind = 'text' | 'system' | 'card';

/** Message shape extended with PR3a fields until schema.gen.ts includes them. */
export type ChatMessage = Message & {
  kind?: MessageKind;
  mentionUserIds?: string[];
  hasMentionAll?: boolean;
  buzzedAt?: string | null;
};

export interface MentionCandidate {
  userId: string;
  displayName: string;
  isExternal?: boolean;
}

export interface PickedMention {
  userId: string;
  displayName: string;
}

export interface MentionRange {
  start: number;
  end: number;
  userId: string | null;
}

export interface ComposerMentions {
  mentionUserIds: string[];
  hasMentionAll: boolean;
}

export interface BuzzTarget {
  recipientIds?: string[];
  isAll?: boolean;
}

export interface BuzzRecipient {
  userId: string;
  isRead: boolean;
  acknowledgedAt: string | null;
}

export interface Buzz {
  id: string;
  conversationId: string;
  messageId: string;
  senderId: string;
  isAll: boolean;
  createdAt: string;
  recipients: BuzzRecipient[];
}

export interface PendingBuzz {
  buzzId: string;
  conversationId: string;
  messageId: string;
  senderId: string;
  preview: string | null;
  createdAt: string;
}
