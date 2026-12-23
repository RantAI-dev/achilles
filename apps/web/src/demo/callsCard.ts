// The "Call in progress" card a group too big to ring posts, and its "Call ended" rewrite
// (crates/achilles-meetings/src/calls/card.rs, closers in achilles-message call_messages.rs).
import { type CardView, type ConversationRecord } from './chatStore';
import { publishMessageUpdated } from './handlers/chatEvents';
import type { CallRecord } from './callsStore';
import { postServerCard } from './serverCard';
import type { DemoStore } from './store';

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

  return postServerCard(store, conv, {
    orgId: call.orgId,
    senderId: call.initiatorId,
    view,
    state: { callId: call.id, mediaKind: call.mediaKind, status: 'live' },
  });
}

/** Rewrites the card to its ended view: "Call ended", no actions. A card already ended stays as it is. */
export function endCallCard(store: DemoStore, conv: ConversationRecord, messageId: string): void {
  const record = store.chat.messagesByConversation.get(conv.id)?.find((m) => m.id === messageId);
  if (!record?.card || record.card.status === 'ended') return;
  record.card = { ...record.card, title: 'Call ended', status: 'ended', actions: [] };
  record.body = 'Call ended';
  publishMessageUpdated(store, conv, store.chat.extras.toMessageResponse(record));
}
