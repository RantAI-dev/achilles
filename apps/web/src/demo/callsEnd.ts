// The one call-end transition of the demo (crates/achilles-meetings/src/calls/end.rs). Every path that
// ends a call goes through here: hang-up, decline, cancel, the ring sweep and the lifecycle hook.
import { appendSystemMessage } from './chatSystemMessages';
import type { ConversationRecord } from './chatStore';
import { type CallEndReason, type CallRecord } from './callsStore';
import { endCallCard } from './callsCard';
import { publishRingStopped, notifyMissed, publishUpdatedToMembers, type RingStopReason } from './callsEvents';
import { callMeetingEndReason } from './callsMeeting';
import { syncRunningSession } from './meetingSessions';
import type { DemoStore } from './store';

function ringStopReason(reason: CallEndReason): RingStopReason {
  if (reason === 'cancelled') return 'cancelled';
  if (reason === 'missed') return 'missed';
  return 'ended';
}

/**
 * Ends a live call. Ringing callees become `missed`; each hears its ring stop and, unless the end is a
 * closure, gets a missed-call notification. A call that was answered ends with `call_ended`, a declined
 * one with `call_declined`, and any other unanswered end with `call_missed`. None of them is written
 * into a conversation that is archived or dissolved.
 * `aggregate` sends `call.updated` to the conversation's members.
 */
export function endCall(store: DemoStore, call: CallRecord, reason: CallEndReason, opts: { aggregate: boolean }): void {
  const conv = store.chat.conversations.get(call.conversationId);
  const now = store.nowIso();
  const durationSeconds =
    call.answeredAt === null ? null : Math.max(0, Math.floor((Date.parse(now) - Date.parse(call.answeredAt)) / 1000));

  call.state = 'ended';
  call.endedAt = now;
  call.endReason = reason;
  call.updatedAt = now;

  const ringing = call.participants.filter((p) => p.state === 'ringing');
  for (const person of ringing) {
    person.state = 'missed';
    publishRingStopped(store, call, person, ringStopReason(reason), null);
    if (reason !== 'conversation_closed') notifyMissed(store, call, person);
  }

  const meeting = store.meetings.meetings.get(call.meetingId);
  if (meeting) {
    for (const person of ringing) {
      const row = store.meetings.findParticipantOf(meeting, person.orgId, person.userId);
      if (row) row.admissionState = 'rejected';
    }
    syncRunningSession(meeting);
    store.meetings.closeMeeting(meeting, callMeetingEndReason(reason), Date.now());
  }

  // A closed conversation takes no call message, the server's rule for dissolve and archive.
  if (conv && reason !== 'conversation_closed' && conv.archivedAt === null && conv.dissolvedAt === null) {
    writeEndMessage(store, conv, call, reason, durationSeconds);
  }

  if (call.cardMessageId !== null && conv !== undefined) endCallCard(store, conv, call.cardMessageId);
  if (opts.aggregate) publishUpdatedToMembers(store, conv, call);
}

function writeEndMessage(
  store: DemoStore,
  conv: ConversationRecord,
  call: CallRecord,
  reason: CallEndReason,
  durationSeconds: number | null
): void {
  const base = { actorId: call.initiatorId, userIds: [], mediaKind: call.mediaKind };
  if (reason === 'declined') {
    appendSystemMessage(store, conv, { ...base, type: 'call_declined' });
  } else if (durationSeconds === null) {
    appendSystemMessage(store, conv, { ...base, type: 'call_missed' });
  } else {
    appendSystemMessage(store, conv, { ...base, type: 'call_ended', durationSeconds });
  }
}
