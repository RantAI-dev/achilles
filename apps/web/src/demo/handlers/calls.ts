// The call transitions of the demo: start, accept, decline, cancel and leave (docs/calendar-meetings.md
// "Calls", crates/achilles-meetings/src/calls/{start,answer}.rs). Each returns an outcome; the route layer
// turns a failure into the error envelope.
import type { ErrorCode } from '../../api/error-codes.gen';
import { activeEligibleMembers } from '../chatStore';
import {
  type CallMediaKind,
  type CallRecord,
  type CallScope,
  findCallParticipant,
  MAX_RINGING_GROUP_MEMBERS,
  RING_TIMEOUT_MS,
} from '../callsStore';
import { postCallCard } from '../callsCard';
import { endCall } from '../callsEnd';
import { publishRinging, publishRingStopped, publishUpdatedToMembers } from '../callsEvents';
import { blockedPeerKeys } from '../callsContactPairs';
import { createCallMeeting, setCallAdmission } from '../callsMeeting';
import type { DemoStore } from '../store';
import type { CallerContext } from './auth';
import { isActiveOrgMember, requireConversationMember } from './chatShared';

export interface Failure {
  ok: false;
  code: ErrorCode;
  message?: string;
}

export type CallOutcome = { ok: true; call: CallRecord } | Failure;

export interface StartInput {
  conversationId: string;
  mediaKind: CallMediaKind;
  clientId: string;
}

function fail(code: ErrorCode, message?: string): Failure {
  return message === undefined ? { ok: false, code } : { ok: false, code, message };
}

/** The call a caller may see: it exists and its conversation is one they are on. Otherwise 404. */
export function visibleCall(store: DemoStore, caller: CallerContext, callId: string): CallOutcome {
  const call = store.calls.calls.get(callId);
  if (!call || !requireConversationMember(store, call.conversationId, caller.orgId, caller.userId)) {
    return fail('not_found');
  }
  return { ok: true, call };
}

/**
 * An `ext_dm` call needs the contact pair accepted on both sides (else 403) and both sides active
 * members who are not guests (else 409), as the server's `check_ext_dm_pair`. The caller's
 * membership is checked first, so a non-member still gets 404.
 */
export function extDmPairError(
  store: DemoStore,
  caller: CallerContext,
  conversationId: string
): 'permission_denied' | 'conflict' | null {
  const conv = store.chat.conversations.get(conversationId);
  if (!conv || conv.kind !== 'ext_dm') return null;
  const peer = conv.members.find((m) => !(m.orgId === caller.orgId && m.userId === caller.userId));
  if (!peer) return 'permission_denied';
  const accepted = (fromOrg: string, fromUser: string, toOrg: string, toUser: string) =>
    store.externalContacts.some(
      (c) =>
        c.orgId === fromOrg &&
        c.userId === fromUser &&
        c.contactOrgId === toOrg &&
        c.contactUserId === toUser &&
        c.status === 'accepted'
    );
  if (
    !accepted(caller.orgId, caller.userId, peer.orgId, peer.userId) ||
    !accepted(peer.orgId, peer.userId, caller.orgId, caller.userId)
  ) {
    return 'permission_denied';
  }
  const active = (orgId: string, userId: string) => {
    const role = isActiveOrgMember(store, orgId, userId);
    return role !== null && role !== 'guest';
  };
  return active(caller.orgId, caller.userId) && active(peer.orgId, peer.userId) ? null : 'conflict';
}

/** `POST /v1/calls`: starts a call, or joins the live one (`created` false). */
export function startCall(
  store: DemoStore,
  caller: CallerContext,
  input: StartInput
): ({ ok: true; call: CallRecord; created: boolean }) | Failure {
  const conv = requireConversationMember(store, input.conversationId, caller.orgId, caller.userId);
  if (!conv) return fail('not_found');
  if (conv.archivedAt !== null) return fail('conversation_archived');
  const pairError = extDmPairError(store, caller, conv.id);
  if (pairError) return fail(pairError);

  const live = store.calls.liveCallIn(conv.id);
  if (live) {
    const joined = acceptInTx(store, caller, live, input.clientId);
    return joined.ok ? { ok: true, call: joined.call, created: false } : joined;
  }

  const members = activeEligibleMembers(store, conv);
  const scope: CallScope = conv.kind === 'channel' ? 'group' : 'direct';
  // A cross-org group that can ring skips a member blocked either way (start.rs, blocked_peers). Such a member
  // may still join the live call, which is why this filter sits here and not in acceptInTx.
  const isCrossOrg = conv.kind === 'ext_dm' || conv.isExternal || conv.orgId !== caller.orgId;
  const blocked =
    scope === 'group' && isCrossOrg && members.length <= MAX_RINGING_GROUP_MEMBERS
      ? blockedPeerKeys(store, caller)
      : new Set<string>();
  const callees = members.filter(
    (m) => !(m.orgId === caller.orgId && m.userId === caller.userId) && !blocked.has(`${m.orgId}/${m.userId}`)
  );
  if (scope === 'direct' && callees.length === 0) {
    return fail('conflict', 'The other participant is inactive.');
  }
  const ringing = scope === 'direct' || (members.length <= MAX_RINGING_GROUP_MEMBERS && callees.length > 0);

  const now = store.nowIso();
  const title = input.mediaKind === 'video' ? 'Video call' : 'Audio call';
  // The server's `is_cross_org` (start.rs): an ext_dm, an external conversation, or one another org owns.
  const crossOrg = conv.kind === 'ext_dm' || conv.isExternal || conv.orgId !== caller.orgId;
  const meeting = createCallMeeting(store, caller, conv.id, title, ringing ? callees : [], crossOrg);
  const call: CallRecord = {
    id: crypto.randomUUID(),
    orgId: caller.orgId,
    conversationId: conv.id,
    meetingId: meeting.id,
    initiatorId: caller.userId,
    mediaKind: input.mediaKind,
    scope,
    state: ringing ? 'ringing' : 'active',
    isRingingGroup: ringing,
    ringExpiresAt: ringing ? new Date(Date.parse(now) + RING_TIMEOUT_MS).toISOString() : null,
    answeredAt: ringing ? null : now,
    endedAt: null,
    endReason: null,
    createdAt: now,
    updatedAt: now,
    createdOrder: store.calls.nextOrder(),
    cardMessageId: null,
    participants: [
      {
        orgId: caller.orgId,
        userId: caller.userId,
        state: 'joined',
        isSilent: false,
        answeredClientId: input.clientId,
        joinedAt: now,
        leftAt: null,
      },
    ],
  };
  if (ringing) {
    for (const callee of callees) {
      call.participants.push({
        orgId: callee.orgId,
        userId: callee.userId,
        state: 'ringing',
        isSilent: store.notifications.isDndActive(callee.orgId, callee.userId),
        answeredClientId: null,
        joinedAt: null,
        leftAt: null,
      });
    }
  }
  store.calls.calls.set(call.id, call);

  if (ringing) {
    for (const person of call.participants) {
      if (person.state === 'ringing') publishRinging(store, call, person);
    }
  } else {
    call.cardMessageId = postCallCard(store, conv, call);
  }
  publishUpdatedToMembers(store, conv, call);
  return { ok: true, call, created: true };
}

/** `POST /v1/calls/{id}/accept`. The caller must be on the conversation. */
export function acceptCall(store: DemoStore, caller: CallerContext, callId: string, clientId: string): CallOutcome {
  const found = visibleCall(store, caller, callId);
  if (!found.ok) return found;
  const pairError = extDmPairError(store, caller, found.call.conversationId);
  if (pairError) return fail(pairError);
  return acceptInTx(store, caller, found.call, clientId);
}

/**
 * Joins the caller to a call. The same device again is a no-op; another device of the same person is
 * refused. The first answer stops the person's other devices and moves a ringing call to active.
 */
export function acceptInTx(store: DemoStore, caller: CallerContext, call: CallRecord, clientId: string): CallOutcome {
  if (call.state === 'ended') return fail('call_ended');
  const now = store.nowIso();
  const row = findCallParticipant(call, caller.orgId, caller.userId);
  const wasRinging = row?.state === 'ringing';
  if (row) {
    if (row.state === 'joined') {
      return row.answeredClientId === clientId ? { ok: true, call } : fail('call_already_answered');
    }
    row.state = 'joined';
    row.answeredClientId = clientId;
    row.joinedAt = now;
    row.leftAt = null;
  } else {
    call.participants.push({
      orgId: caller.orgId,
      userId: caller.userId,
      state: 'joined',
      isSilent: false,
      answeredClientId: clientId,
      joinedAt: now,
      leftAt: null,
    });
  }
  if (call.state === 'ringing') {
    call.state = 'active';
    call.answeredAt = now;
  }
  call.updatedAt = now;
  setCallAdmission(store, call.meetingId, caller, 'admitted');

  if (row && wasRinging) publishRingStopped(store, call, row, 'answered', clientId);
  publishUpdatedToMembers(store, store.chat.conversations.get(call.conversationId), call);
  return { ok: true, call };
}

/** `POST /v1/calls/{id}/decline`. */
export function declineCall(store: DemoStore, caller: CallerContext, callId: string): CallOutcome {
  const found = visibleCall(store, caller, callId);
  if (!found.ok) return found;
  const call = found.call;
  if (call.state === 'ended') return fail('call_ended');

  const row = findCallParticipant(call, caller.orgId, caller.userId);
  if (!row) return fail('call_not_ringing');
  if (row.state === 'declined') return { ok: true, call };
  if (row.state !== 'ringing') return fail('call_not_ringing');

  row.state = 'declined';
  call.updatedAt = store.nowIso();
  publishRingStopped(store, call, row, 'declined', null);
  setCallAdmission(store, call.meetingId, caller, 'rejected');

  const anyStillRinging = call.participants.some((p) => p.state === 'ringing');
  if (call.state === 'ringing' && !anyStillRinging) {
    endCall(store, call, 'declined', { aggregate: true });
  } else {
    publishUpdatedToMembers(store, store.chat.conversations.get(call.conversationId), call);
  }
  return { ok: true, call };
}

/** `POST /v1/calls/{id}/cancel`: the initiator only, while the call still rings. */
export function cancelCall(store: DemoStore, caller: CallerContext, callId: string): CallOutcome {
  const found = visibleCall(store, caller, callId);
  if (!found.ok) return found;
  const call = found.call;
  if (call.orgId !== caller.orgId || call.initiatorId !== caller.userId) return fail('permission_denied');
  if (call.state === 'ended') return fail('call_ended');
  if (call.state === 'active') return fail('call_not_ringing');
  endCall(store, call, 'cancelled', { aggregate: true });
  return { ok: true, call };
}

/** `POST /v1/calls/{id}/leave`. Leaving a call that is already over returns it as it is. */
export function leaveCall(store: DemoStore, caller: CallerContext, callId: string): CallOutcome {
  const found = visibleCall(store, caller, callId);
  if (!found.ok) return found;
  const call = found.call;
  if (call.state === 'ended') return { ok: true, call };
  const row = findCallParticipant(call, caller.orgId, caller.userId);
  if (!row || row.state !== 'joined') return { ok: true, call };

  const now = store.nowIso();
  row.state = 'left';
  row.leftAt = now;
  call.updatedAt = now;

  const isInitiator = call.orgId === caller.orgId && call.initiatorId === caller.userId;
  const anyJoined = call.participants.some((p) => p.state === 'joined');
  let endReason: 'cancelled' | 'completed' | null = null;
  if (isInitiator && call.state === 'ringing') endReason = 'cancelled';
  else if (call.scope === 'direct' && call.state === 'active') endReason = 'completed';
  else if (call.scope === 'group' && !anyJoined) endReason = 'completed';

  setCallAdmission(store, call.meetingId, caller, 'pending');
  if (endReason !== null) {
    endCall(store, call, endReason, { aggregate: true });
  } else {
    publishUpdatedToMembers(store, store.chat.conversations.get(call.conversationId), call);
  }
  return { ok: true, call };
}
