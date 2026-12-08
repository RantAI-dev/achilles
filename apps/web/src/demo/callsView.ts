// Wire shapes of calls for the demo transport (crates/achilles-meetings/src/calls/types.rs and reader.rs).
import type { components } from '../api/schema.gen';
import type { ConversationRecord } from './chatStore';
import { type CallRecord, findCallParticipant } from './callsStore';
import type { DemoStore } from './store';

type CallWire = components['schemas']['CallResponse'];
type ActiveCallWire = components['schemas']['ActiveCallSummaryResponse'];
export type CallSnapshotWire = Omit<CallWire, 'myState' | 'isSilent'>;

/** The viewer-agnostic shape `call.ringing` and `call.updated` carry. Participants: initiator first, then by user id. */
export function toCallSnapshot(call: CallRecord): CallSnapshotWire {
  const participants = [...call.participants]
    .sort((a, b) => {
      if (a.userId === call.initiatorId && b.userId !== call.initiatorId) return -1;
      if (b.userId === call.initiatorId && a.userId !== call.initiatorId) return 1;
      return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
    })
    .map((p) => ({ userId: p.userId, state: p.state, joinedAt: p.joinedAt, leftAt: p.leftAt }));
  return {
    id: call.id,
    meetingId: call.meetingId,
    conversationId: call.conversationId,
    mediaKind: call.mediaKind,
    scope: call.scope,
    state: call.state,
    isRingingGroup: call.isRingingGroup,
    initiatorId: call.initiatorId,
    ringExpiresAt: call.ringExpiresAt,
    answeredAt: call.answeredAt,
    endedAt: call.endedAt,
    endReason: call.endReason,
    createdAt: call.createdAt,
    updatedAt: call.updatedAt,
    participants,
  };
}

/** A call as one viewer sees it: their own state, and `isSilent` only while their own row rings silently. */
export function toCallResponse(call: CallRecord, viewerOrgId: string, viewerUserId: string): CallWire {
  const mine = findCallParticipant(call, viewerOrgId, viewerUserId);
  return {
    ...toCallSnapshot(call),
    myState: mine?.state ?? null,
    isSilent: call.state !== 'ended' && mine?.state === 'ringing' && mine.isSilent,
  };
}

/** The `activeCall` banner of a conversation read (`ActiveCallSummary` in achilles-core). */
export function toActiveCallSummary(call: CallRecord, viewerOrgId: string, viewerUserId: string): ActiveCallWire {
  const mine = findCallParticipant(call, viewerOrgId, viewerUserId);
  return {
    id: call.id,
    initiatorId: call.initiatorId,
    isRingingGroup: call.isRingingGroup,
    isSilent: mine?.state === 'ringing' && mine.isSilent,
    joinedCount: call.participants.filter((p) => p.state === 'joined').length,
    mediaKind: call.mediaKind,
    meetingId: call.meetingId,
    myState: mine?.state ?? null,
    ringExpiresAt: call.ringExpiresAt,
    scope: call.scope,
    state: call.state,
  };
}

/** The live call of `conv` for the viewer, or null. Callers check that the viewer is on the roster. */
export function activeCallFor(
  store: DemoStore,
  conv: ConversationRecord,
  viewerOrgId: string,
  viewerUserId: string
): ActiveCallWire | null {
  const call = store.calls.liveCallIn(conv.id);
  return call ? toActiveCallSummary(call, viewerOrgId, viewerUserId) : null;
}

/** Live calls on conversations the viewer is on, newest first (`GET /v1/calls/active`). */
export function liveCallsFor(store: DemoStore, viewerOrgId: string, viewerUserId: string): CallRecord[] {
  return [...store.calls.calls.values()]
    .filter((call) => {
      if (call.state === 'ended') return false;
      const conv = store.chat.conversations.get(call.conversationId);
      return conv !== undefined && store.chat.findMember(conv, viewerOrgId, viewerUserId) !== undefined;
    })
    .sort((a, b) => b.createdOrder - a.createdOrder);
}
