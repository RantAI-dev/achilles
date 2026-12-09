// The "Call in progress" card a group too big to ring posts, and its "Call ended" rewrite
// (crates/achilles-meetings/src/calls/card.rs, closers in achilles-message call_messages.rs).
import { type CardView, type ConversationRecord, type MessageRecord } from './chatStore';
import { onDemoMessageCreated } from './chatNotificationSource';
import { publishMessageCreated, publishMessageUpdated } from './handlers/chatEvents';
import type { CallRecord } from './callsStore';
import type { DemoStore } from './store';
import { randomUuid } from '../lib/randomUuid';

export const CALL_CARD_TYPE = 'calls.call';

/** Posts the card as a message from the initiator and returns its id. */
export function postCallCard(store: DemoStore, conv: ConversationRecord, call: CallRecord): string {
  const initiatorName = store.users.get(call.initiatorId)?.displayName ?? 'Someone';
  const kindWord = call.mediaKind === 'video' ? 'a video' : 'an audio';
  const view: CardView = {
    cardType: CALL_CARD_TYPE,
    title: 'Call in progress',
    text: `${initiatorName} started ${kindWord} call.`,
    status: 'live',
    fields: [],
    actions: [
      // The schema types a card action's `value` as `Record<string, never> | null`; the server writes `{ callId }`.
      { id: 'join', label: 'Join call', style: 'primary', value: { callId: call.id } as unknown as Record<string, never>, isDisabled: false, allowedUserIds: null, selectedUserIds: [] },
    ],
  };

  const now = store.nowIso();
  conv.lastSeq += 1;
  const seq = conv.lastSeq;
  const record: MessageRecord = {
    id: randomUuid(),
    conversationId: conv.id,
    seq,
    threadSeq: seq,
    senderId: call.initiatorId,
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
  store.chat.cards.setState(record.id, { cardType: CALL_CARD_TYPE, state: { callId: call.id, mediaKind: call.mediaKind, status: 'live' } });

  const sender = store.chat.findMember(conv, call.orgId, call.initiatorId);
  if (sender) sender.lastReadSeq = Math.max(sender.lastReadSeq, seq);
  conv.lastMessageAt = now;
  conv.lastMessageOrder = store.chat.nextOrder();
  conv.updatedAt = now;

  publishMessageCreated(store, conv, store.chat.extras.toMessageResponse(record));
  onDemoMessageCreated(store, conv, record);
  return record.id;
}

/** Rewrites the card to its ended view: "Call ended", no actions. A card already ended stays as it is. */
export function endCallCard(store: DemoStore, conv: ConversationRecord, messageId: string): void {
  const record = store.chat.messagesByConversation.get(conv.id)?.find((m) => m.id === messageId);
  if (!record?.card || record.card.status === 'ended') return;
  record.card = { ...record.card, title: 'Call ended', status: 'ended', actions: [] };
  record.body = 'Call ended';
  publishMessageUpdated(store, conv, store.chat.extras.toMessageResponse(record));
}
