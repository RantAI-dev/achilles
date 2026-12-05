import type { Message } from '../api/clients/chat';
import type { Reaction } from '../api/clients/chatMessageActions';
import {
  activeEligibleMembers,
  type CardView,
  type ConversationMemberRecord,
  type ConversationRecord,
  type MessageRecord,
} from './chatStore';
import { NIL_UUID } from './handlers/chatShared';
import type { DemoStore } from './store';

export const MAX_DISTINCT_EMOJIS = 20;
export const MAX_REACTION_USER_IDS = 50;
export const MAX_PINS_PER_CONVERSATION = 100;
const EVENT_PREVIEW_CHARS = 140;

export interface ReactionEntry {
  order: number;
  emoji: string;
  userId: string;
}

export interface MessagePr2State {
  threadRootId: string | null;
  replyCount: number;
  lastReplyAt: string | null;
  reactions: ReactionEntry[];
  pinnedAt: string | null;
  pinnedBy: string | null;
  pinnedOrder: number | null;
  mentionUserIds: string[];
  mentionGroupIds: string[];
  hasMentionAll: boolean;
  buzzedAt: string | null;
  rev: number;
  /** W2-17: the message this one quotes, or `null`. The summary is rendered per reader, never stored. */
  quotedMessageId: string | null;
}

function emptyState(
  threadRootId: string | null = null,
  mentionUserIds: string[] = [],
  hasMentionAll = false
): MessagePr2State {
  return {
    threadRootId,
    replyCount: 0,
    lastReplyAt: null,
    reactions: [],
    pinnedAt: null,
    pinnedBy: null,
    pinnedOrder: null,
    mentionUserIds,
    mentionGroupIds: [],
    hasMentionAll,
    buzzedAt: null,
    rev: 0,
    quotedMessageId: null,
  };
}

/**
 * Holds W2-1 PR2 message state (threads, reactions, pins, rev) outside the core `ChatStore` file.
 */
export class ChatMessageExtrasStore {
  private states = new Map<string, MessagePr2State>();
  private reactionOrder = 0;

  reset(): void {
    this.states.clear();
    this.reactionOrder = 0;
  }

  private nextReactionOrder(): number {
    this.reactionOrder += 1;
    return this.reactionOrder;
  }

  initMessage(
    messageId: string,
    threadRootId: string | null,
    mentions?: { mentionUserIds: string[]; mentionGroupIds?: string[]; hasMentionAll: boolean },
    quotedMessageId: string | null = null
  ): void {
    const state = emptyState(
      threadRootId,
      mentions ? [...mentions.mentionUserIds] : [],
      mentions?.hasMentionAll ?? false
    );
    state.mentionGroupIds = [...(mentions?.mentionGroupIds ?? [])];
    state.quotedMessageId = quotedMessageId;
    this.states.set(messageId, state);
  }

  get(messageId: string): MessagePr2State {
    let state = this.states.get(messageId);
    if (!state) {
      state = emptyState(null);
      this.states.set(messageId, state);
    }
    return state;
  }

  threadRootId(messageId: string): string | null {
    return this.states.get(messageId)?.threadRootId ?? null;
  }

  quotedMessageId(messageId: string): string | null {
    return this.states.get(messageId)?.quotedMessageId ?? null;
  }

  formatReactions(messageId: string): Reaction[] {
    const state = this.states.get(messageId);
    if (!state || state.reactions.length === 0) return [];

    const groups = new Map<string, { firstOrder: number; userIds: string[] }>();
    for (const entry of state.reactions) {
      let group = groups.get(entry.emoji);
      if (!group) {
        group = { firstOrder: entry.order, userIds: [] };
        groups.set(entry.emoji, group);
      }
      group.userIds.push(entry.userId);
    }

    return [...groups.entries()]
      .sort((a, b) => {
        if (a[1].firstOrder !== b[1].firstOrder) return a[1].firstOrder - b[1].firstOrder;
        return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
      })
      .map(([emoji, group]) => ({
        emoji,
        count: group.userIds.length,
        userIds: group.userIds.slice(0, MAX_REACTION_USER_IDS),
      }));
  }

  toMessageResponse(msg: MessageRecord): Message {
    const state = this.get(msg.id);
    return {
      id: msg.id,
      conversationId: msg.conversationId,
      seq: msg.seq,
      senderId: msg.senderId,
      kind: msg.kind,
      body: msg.body,
      attachments: msg.attachments.map((a) => ({ ...a })),
      createdAt: msg.createdAt,
      threadRootId: state.threadRootId,
      replyCount: state.replyCount,
      lastReplyAt: state.lastReplyAt,
      reactions: this.formatReactions(msg.id),
      pinnedAt: state.pinnedAt,
      pinnedBy: state.pinnedBy,
      mentionUserIds: [...state.mentionUserIds],
      mentionGroupIds: [...state.mentionGroupIds],
      hasMentionAll: state.hasMentionAll,
      buzzedAt: state.buzzedAt,
      rev: state.rev,
      card: msg.card ? copyCardView(msg.card) : null,
      system: msg.system ? { ...msg.system, userIds: [...msg.system.userIds] } : null,
      // W2-17: null here. The caller renders the summary for its reader (chatQuotes.ts).
      quotedMessage: null,
    };
  }

  recordBuzz(messageId: string, buzzedAt: string): void {
    const state = this.get(messageId);
    state.buzzedAt = buzzedAt;
    state.rev += 1;
  }

  /** PR3b route 27: a card action that changed the card raises rev by one. */
  recordCardChange(messageId: string): number {
    const state = this.get(messageId);
    state.rev += 1;
    return state.rev;
  }

  recordReply(rootId: string, replyCreatedAt: string): void {
    const state = this.get(rootId);
    state.replyCount += 1;
    state.lastReplyAt = replyCreatedAt;
    state.rev += 1;
  }

  addReaction(
    messageId: string,
    userId: string,
    emoji: string
  ): { status: 'added' | 'noop' | 'limit'; reactions: Reaction[]; rev: number } {
    const state = this.get(messageId);
    if (state.reactions.some((r) => r.emoji === emoji && r.userId === userId)) {
      return { status: 'noop', reactions: this.formatReactions(messageId), rev: state.rev };
    }
    const distinctEmojis = new Set(state.reactions.map((r) => r.emoji));
    if (!distinctEmojis.has(emoji) && distinctEmojis.size >= MAX_DISTINCT_EMOJIS) {
      return { status: 'limit', reactions: this.formatReactions(messageId), rev: state.rev };
    }
    state.reactions.push({
      order: this.nextReactionOrder(),
      emoji,
      userId,
    });
    state.rev += 1;
    return { status: 'added', reactions: this.formatReactions(messageId), rev: state.rev };
  }

  removeReaction(
    messageId: string,
    userId: string,
    emoji: string
  ): { status: 'removed' | 'noop'; reactions: Reaction[]; rev: number } {
    const state = this.get(messageId);
    const idx = state.reactions.findIndex((r) => r.emoji === emoji && r.userId === userId);
    if (idx === -1) {
      return { status: 'noop', reactions: this.formatReactions(messageId), rev: state.rev };
    }
    state.reactions.splice(idx, 1);
    state.rev += 1;
    return { status: 'removed', reactions: this.formatReactions(messageId), rev: state.rev };
  }

  pinMessage(
    convMessages: readonly MessageRecord[],
    msg: MessageRecord,
    userId: string,
    now: string,
    order: number
  ): 'pinned' | 'noop' | 'reply' | 'limit' {
    const state = this.get(msg.id);
    if (state.threadRootId !== null) return 'reply';
    if (state.pinnedAt !== null) return 'noop';

    let pinCount = 0;
    for (const m of convMessages) {
      if (this.get(m.id).pinnedAt !== null) {
        pinCount += 1;
      }
    }
    if (pinCount >= MAX_PINS_PER_CONVERSATION) return 'limit';

    state.pinnedAt = now;
    state.pinnedBy = userId;
    state.pinnedOrder = order;
    state.rev += 1;
    return 'pinned';
  }

  unpinMessage(msg: MessageRecord): 'unpinned' | 'noop' {
    const state = this.get(msg.id);
    if (state.pinnedAt === null) return 'noop';
    state.pinnedAt = null;
    state.pinnedBy = null;
    state.pinnedOrder = null;
    state.rev += 1;
    return 'unpinned';
  }
}

export function findMessageInConversation(
  store: DemoStore,
  conversationId: string,
  messageId: string
): MessageRecord | undefined {
  if (messageId === NIL_UUID) return undefined;
  const list = store.chat.messagesByConversation.get(conversationId);
  if (!list) return undefined;
  return list.find((m) => m.id === messageId);
}

/** First 140 Unicode scalar values of the trimmed body, or `null` when empty (docs/chat.md). */
export function buildEventPreview(body: string): string | null {
  const chars = Array.from(body.trim());
  if (chars.length === 0) return null;
  return chars.slice(0, EVENT_PREVIEW_CHARS).join('');
}

export function collectThreadRecipients(
  store: DemoStore,
  conv: ConversationRecord,
  rootMsg: MessageRecord,
  senderUserId: string
): ConversationMemberRecord[] {
  const targetIds = new Set<string>();
  targetIds.add(rootMsg.senderId);
  const messages = store.chat.messagesByConversation.get(conv.id) ?? [];
  for (const m of messages) {
    if (store.chat.extras.threadRootId(m.id) === rootMsg.id) {
      targetIds.add(m.senderId);
    }
  }
  targetIds.delete(senderUserId);
  return activeEligibleMembers(store, conv).filter((m) => targetIds.has(m.userId));
}

export function findActiveEligibleMember(
  store: DemoStore,
  conv: ConversationRecord,
  userId: string
): ConversationMemberRecord | undefined {
  return activeEligibleMembers(store, conv).find((m) => m.userId === userId);
}

/** A fresh copy of a card view, so a response's object never aliases the stored one. */
export function copyCardView(view: CardView): CardView {
  return {
    ...view,
    fields: view.fields.map((f) => ({ ...f })),
    actions: view.actions.map((a) => ({
      ...a,
      value: a.value ? { ...a.value } : null,
      allowedUserIds: a.allowedUserIds ? [...a.allowedUserIds] : null,
      selectedUserIds: [...a.selectedUserIds],
    })),
  };
}
