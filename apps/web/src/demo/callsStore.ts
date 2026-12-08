// In-memory calls for the demo transport (docs/calendar-meetings.md "Calls"). A call owns a meeting in
// the meetings store; the transitions live in handlers/calls.ts and the wire shapes in callsView.ts.
import type { components } from '../api/schema.gen';

export type CallMediaKind = components['schemas']['CallMediaKindSchema'];
export type CallScope = components['schemas']['CallScopeSchema'];
export type CallState = components['schemas']['CallStateSchema'];
export type CallEndReason = components['schemas']['CallEndReasonSchema'];
export type CallParticipantState = components['schemas']['CallParticipantStateSchema'];

/** Every callee's devices ring this long (the server's RING_TIMEOUT_MS). */
export const RING_TIMEOUT_MS = 30_000;
/** A channel rings when it has at most this many active members, the initiator included. */
export const MAX_RINGING_GROUP_MEMBERS = 12;

export interface CallParticipantRecord {
  orgId: string;
  userId: string;
  state: CallParticipantState;
  /** Set on a ringing row of someone in Do Not Disturb; the caller never sees it. */
  isSilent: boolean;
  answeredClientId: string | null;
  joinedAt: string | null;
  leftAt: string | null;
}

export interface CallRecord {
  id: string;
  /** The initiator's org, as the server keeps it on `calls.org_id`. */
  orgId: string;
  conversationId: string;
  meetingId: string;
  initiatorId: string;
  mediaKind: CallMediaKind;
  scope: CallScope;
  state: CallState;
  isRingingGroup: boolean;
  /** Kept after the call turns active, so the sweep can still tell when the ring ran out. */
  ringExpiresAt: string | null;
  answeredAt: string | null;
  endedAt: string | null;
  endReason: CallEndReason | null;
  createdAt: string;
  updatedAt: string;
  createdOrder: number;
  /** The "Call in progress" card of a group too big to ring, rewritten when the call ends. */
  cardMessageId: string | null;
  participants: CallParticipantRecord[];
}

export function findCallParticipant(call: CallRecord, orgId: string, userId: string): CallParticipantRecord | undefined {
  return call.participants.find((p) => p.orgId === orgId && p.userId === userId);
}

/** A person as the server keys them: their org and their user. */
export interface PersonKey {
  orgId: string;
  userId: string;
}

/**
 * A queued cross-org close job, the demo's `scheduled_jobs` row (closers.rs). `orgId` is the org the server
 * queues it under. `closedAtMs` is when the pair was closed; a group call created after it is left alone
 * unless the pair is still blocked.
 */
export type CloserJob =
  | { id: string; orgId: string; runAtMs: number; kind: 'calls.contact_closed'; a: PersonKey; b: PersonKey; closedAtMs: number }
  | { id: string; orgId: string; runAtMs: number; kind: 'calls.member_deactivated'; person: PersonKey };

export class CallsStore {
  calls = new Map<string, CallRecord>();
  /** The queued close jobs that have not run yet, in the order they were queued. */
  closerJobs: CloserJob[] = [];
  private orderSeq = 0;

  reset(): void {
    this.calls.clear();
    this.closerJobs = [];
    this.orderSeq = 0;
  }

  nextOrder(): number {
    this.orderSeq += 1;
    return this.orderSeq;
  }

  /** The conversation's call that has not ended: a second caller joins it instead of starting one. */
  liveCallIn(conversationId: string): CallRecord | undefined {
    for (const call of this.calls.values()) {
      if (call.conversationId === conversationId && call.state !== 'ended') return call;
    }
    return undefined;
  }
}
