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
  /** Groups whose `@name` is still in the body at send time (W2-12). */
  mentionGroupIds?: string[];
}

export interface BuzzTarget {
  recipientIds?: string[];
  isAll?: boolean;
}
