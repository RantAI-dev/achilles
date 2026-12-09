// Socket frames and missed-call notifications of calls (crates/achilles-meetings/src/calls/events.rs).
// `call.missed` is consumer-only on the server, so it reaches the notifications store and no socket.
import { activeEligibleMembers, type ConversationRecord } from './chatStore';
import type { CallParticipantRecord, CallRecord } from './callsStore';
import { toCallSnapshot } from './callsView';
import type { DemoStore } from './store';
import { randomUuid } from '../lib/randomUuid';

export type RingStopReason = 'answered' | 'declined' | 'cancelled' | 'missed' | 'revoked' | 'ended';

export function publishTo(store: DemoStore, orgId: string, userId: string, type: string, data: unknown): void {
  store.eventBus.publishToUser(orgId, userId, {
    id: randomUuid(),
    type,
    occurredAt: store.nowIso(),
    tenantId: orgId,
    data,
  });
}

/** `call.ringing` to every device of one callee. */
export function publishRinging(store: DemoStore, call: CallRecord, callee: CallParticipantRecord): void {
  publishTo(store, callee.orgId, callee.userId, 'call.ringing', {
    call: toCallSnapshot(call),
    isSilent: callee.isSilent,
  });
}

/** `call.ring_stopped` to every device of one person whose ring ended. */
export function publishRingStopped(
  store: DemoStore,
  call: CallRecord,
  person: CallParticipantRecord,
  reason: RingStopReason,
  answeredClientId: string | null
): void {
  publishTo(store, person.orgId, person.userId, 'call.ring_stopped', {
    callId: call.id,
    conversationId: call.conversationId,
    reason,
    answeredClientId,
  });
}

/** `call.updated` to every active member of the conversation, the server's aggregate delivery. */
export function publishUpdatedToMembers(store: DemoStore, conv: ConversationRecord | undefined, call: CallRecord): void {
  if (!conv) return;
  const eventId = randomUuid();
  const occurredAt = store.nowIso();
  const data = { call: toCallSnapshot(call) };
  for (const member of activeEligibleMembers(store, conv)) {
    store.eventBus.publishToUser(member.orgId, member.userId, {
      id: eventId,
      type: 'call.updated',
      occurredAt,
      tenantId: member.orgId,
      data,
    });
  }
}

/** `call.updated` to one person only, the server's targeted delivery (a removed member, a dissolve). */
export function publishUpdatedTo(store: DemoStore, call: CallRecord, person: CallParticipantRecord): void {
  publishTo(store, person.orgId, person.userId, 'call.updated', { call: toCallSnapshot(call) });
}

/** One `call_missed` notification per call per callee, as the server's calls notification source writes it. */
export function notifyMissed(store: DemoStore, call: CallRecord, callee: CallParticipantRecord): void {
  store.notifications.ingestDraft(store, {
    recipientOrgId: callee.orgId,
    recipientUserId: callee.userId,
    kind: 'call_missed',
    source: 'calls',
    actorId: call.initiatorId,
    target: { type: 'conversation', id: call.conversationId, parentId: null },
    preview: call.mediaKind === 'video' ? 'Missed video call' : 'Missed audio call',
    groupKey: call.id,
    groupSeq: null,
    once: true,
  });
}
