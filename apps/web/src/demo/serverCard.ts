// Writes a card the server itself posts (a call, a new document) as a message from the person it
// acts for: the demo's `post_card_in_tx` (achilles-message). Callers do the access checks.
import { onDemoMessageCreated } from './chatNotificationSource';
import { type CardView, type ConversationRecord, type MessageRecord } from './chatStore';
import { publishMessageCreated } from './handlers/chatEvents';
import type { DemoStore } from './store';
import { randomUuid } from '../lib/randomUuid';

export interface ServerCard {
  /** The sender's organization, which picks their roster row. */
  orgId: string;
  senderId: string;
  view: CardView;
  /** What the card type's handler reads when an action runs. */
  state: unknown;
}

/** Posts the card and returns its message id. */
export function postServerCard(store: DemoStore, conv: ConversationRecord, card: ServerCard): string {
  const { orgId, senderId, view, state } = card;
  const now = store.nowIso();
  conv.lastSeq += 1;
  const seq = conv.lastSeq;
  const record: MessageRecord = {
    id: randomUuid(),
    conversationId: conv.id,
    seq,
    threadSeq: seq,
    senderId,
    kind: 'card',
    body: view.title,
    attachments: [],
    createdAt: now,
    card: view,
    system: null,
  };
  const list = store.chat.messagesByConversation.get(conv.id);
  if (list) {
    list.push(record);
  } else {
    store.chat.messagesByConversation.set(conv.id, [record]);
  }
  store.chat.extras.initMessage(record.id, null);
  store.chat.cards.setState(record.id, { cardType: view.cardType, state });

  const sender = store.chat.findMember(conv, orgId, senderId);
  if (sender) sender.lastReadSeq = Math.max(sender.lastReadSeq, seq);
  conv.lastMessageAt = now;
  conv.lastMessageOrder = store.chat.nextOrder();
  conv.updatedAt = now;

  publishMessageCreated(store, conv, store.chat.extras.toMessageResponse(record));
  onDemoMessageCreated(store, conv, record);
  return record.id;
}
