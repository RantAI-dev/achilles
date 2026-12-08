import type { Transport } from '../http';
import type { components } from '../schema.gen';

// In-org calls (docs/calendar-meetings.md "Calls"). Every transition is an HTTP mutation; the
// socket only tells other devices what happened (`call.ringing`, `call.ring_stopped`,
// `call.updated`, `call.missed`).

export type Call = components['schemas']['CallResponse'];
export type CallParticipant = components['schemas']['CallParticipantResponse'];
export type CallMediaKind = components['schemas']['CallMediaKindSchema'];
export type CallState = components['schemas']['CallStateSchema'];
export type CallParticipantState = components['schemas']['CallParticipantStateSchema'];
export type CallEndReason = components['schemas']['CallEndReasonSchema'];
export type ActiveCallSummary = components['schemas']['ActiveCallSummaryResponse'];

/** The call as the socket carries it: a `Call` without the caller's own fields. */
export type CallSnapshot = Omit<Call, 'myState' | 'isSilent'>;

/** `data` of the socket events the calls module sends. */
export interface CallRingingEvent {
  call: CallSnapshot;
  isSilent: boolean;
}
export interface CallRingStoppedEvent {
  callId: string;
  conversationId: string;
  reason: string;
  /** Set when one of the user's devices answered; the device whose clientId matches keeps the call. */
  answeredClientId: string | null;
}
export interface CallUpdatedEvent {
  call: CallSnapshot;
}
export interface CallMissedEvent {
  callId: string;
  conversationId: string;
  initiatorId: string;
  mediaKind: CallMediaKind;
}

const base = (id: string) => `/v1/calls/${encodeURIComponent(id)}`;

export function startCall(
  t: Transport,
  body: { conversationId: string; mediaKind: CallMediaKind; clientId: string }
): Promise<Call> {
  return t.request<Call>({ method: 'POST', path: '/v1/calls', body });
}

export function getCall(t: Transport, id: string, signal?: AbortSignal): Promise<Call> {
  return t.request<Call>({ method: 'GET', path: base(id), signal });
}

/** Ringing and live calls the caller belongs to; restores the ring and dock after a reload. */
export async function listActiveCalls(t: Transport, signal?: AbortSignal): Promise<Call[]> {
  const page = await t.request<{ data: Call[]; nextCursor: string | null }>({
    method: 'GET',
    path: '/v1/calls/active',
    signal,
  });
  return page.data;
}

/** A competing accept from another device gets 409 `call_already_answered`; the same clientId is idempotent. */
export function acceptCall(t: Transport, id: string, clientId: string): Promise<Call> {
  return t.request<Call>({ method: 'POST', path: `${base(id)}/accept`, body: { clientId } });
}

export function declineCall(t: Transport, id: string): Promise<Call> {
  return t.request<Call>({ method: 'POST', path: `${base(id)}/decline`, body: {} });
}

export function cancelCall(t: Transport, id: string): Promise<Call> {
  return t.request<Call>({ method: 'POST', path: `${base(id)}/cancel`, body: {} });
}

export function leaveCall(t: Transport, id: string): Promise<Call> {
  return t.request<Call>({ method: 'POST', path: `${base(id)}/leave`, body: {} });
}
