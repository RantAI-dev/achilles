import type { Message } from '../../api/clients/chat';
export type { Buzz, BuzzRecipient, PendingBuzz } from '../../api/clients/chatBuzz';
export type { MentionRange, PickedMention } from './state/mentions';

export type MessageKind = Message['kind'];
export type ChatMessage = Message;

export interface MentionCandidate {
  userId: string;
  displayName: string;
  isExternal?: boolean;
}

export interface ComposerMentions {
  mentionUserIds: string[];
  hasMentionAll: boolean;
}

export interface BuzzTarget {
  recipientIds?: string[];
  isAll?: boolean;
}
