// The calls side of a conversation's roster and lifecycle (docs/calendar-meetings.md "Calls", the
// server's CallsLifecycleHook). Chat calls these from removal, leave, dissolve and archive.
import type { ConversationRecord } from './chatStore';
import { type CallEndReason, type CallParticipantRecord, type CallRecord, findCallParticipant } from './callsStore';
import { endCall } from './callsEnd';
import { publishRingStopped, publishUpdatedTo, publishUpdatedToMembers } from './callsEvents';
import { removeCallAccess } from './callsMeeting';
import type { DemoStore } from './store';

/** Why a live call ends when one person leaves it, or null when the call goes on without them. */
export function endReasonAfterDeparture(call: CallRecord): CallEndReason | null {
  const anyJoined = call.participants.some((p) => p.state === 'joined');
  if (call.state === 'ringing') {
    if (call.scope === 'direct') return 'cancelled';
    const anyRinging = call.participants.some((p) => p.state === 'ringing');
    return !anyJoined || !anyRinging ? 'cancelled' : null;
  }
  if (call.state === 'active') {
    if (call.scope === 'direct') return 'completed';
    return anyJoined ? null : 'completed';
  }
  return null;
}

/**
 * Revokes one person's row on a live call and their meeting access. Returns the row when the call had one.
 * A ringing row tells its device the ring stopped.
 */
export function revokeCallPerson(store: DemoStore, call: CallRecord, orgId: string, userId: string): CallParticipantRecord | undefined {
  const row = findCallParticipant(call, orgId, userId);
  if (row && row.state !== 'revoked') {
    const wasRinging = row.state === 'ringing';
    if (row.state === 'joined') row.leftAt = row.leftAt ?? store.nowIso();
    row.state = 'revoked';
    call.updatedAt = store.nowIso();
    if (wasRinging) publishRingStopped(store, call, row, 'revoked', null);
  }
  removeCallAccess(store, call.meetingId, { orgId, userId });
  return row;
}

/** After someone left a live call: ends it when it cannot go on, else tells the members. */
export function settleCallAfterDeparture(store: DemoStore, call: CallRecord): void {
  const endReason = endReasonAfterDeparture(call);
  if (endReason !== null) {
    endCall(store, call, endReason, { aggregate: true });
  } else {
    publishUpdatedToMembers(store, store.chat.conversations.get(call.conversationId), call);
  }
}

/** A member was removed or left: revoke their call row and meeting access, then end the call if it cannot go on. */
export function callMemberRemoved(store: DemoStore, conv: ConversationRecord, orgId: string, userId: string): void {
  const call = store.calls.liveCallIn(conv.id);
  if (!call) return;

  const row = revokeCallPerson(store, call, orgId, userId);
  settleCallAfterDeparture(store, call);
  if (row) publishUpdatedTo(store, call, row);
}

/**
 * The conversation is dissolved or archived: the live call ends with `conversation_closed`, no message.
 * An archive tells the members; a dissolve, whose roster is gone, tells each participant directly.
 */
export function callConversationClosed(store: DemoStore, conv: ConversationRecord, closed: 'dissolved' | 'archived'): void {
  const call = store.calls.liveCallIn(conv.id);
  if (!call) return;

  endCall(store, call, 'conversation_closed', { aggregate: closed === 'archived' });
  if (closed === 'dissolved') {
    for (const person of call.participants) {
      if (person.state !== 'revoked') publishUpdatedTo(store, call, person);
    }
    // The server deletes every call tuple on dissolve, so nobody reads the meeting afterwards.
    const meeting = store.meetings.meetings.get(call.meetingId);
    if (meeting) meeting.participants = [];
  }
}
