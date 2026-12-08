// The ring and call state of one browser tab (docs/calendar-meetings.md "Calls"). Pure: the call
// store feeds it socket frames, mutation responses and GET /v1/calls/active; the server alone ends
// calls, the tab only follows.
import type { Call, CallEndReason, CallMediaKind, CallSnapshot } from '../../../api/clients/calls';

/**
 * - `outgoing`: this tab started the call and it still rings.
 * - `incoming`: the user is rung (`silent` under Do Not Disturb).
 * - `connecting`: answered here (or the outgoing call turned active); the dock joins the media.
 * - `live`: the dock's media session is connected.
 * - `rejoinable`: the user is joined to a live call that this tab is not connected to (after a reload).
 * - `ended`: shown until dismissed.
 */
export type CallPhase = 'idle' | 'outgoing' | 'incoming' | 'connecting' | 'live' | 'rejoinable' | 'ended';

export interface CallTabState {
  phase: CallPhase;
  /** The call this tab shows; null when idle. */
  call: CallSnapshot | null;
  silent: boolean;
  /** Set in `ended`. Null when the call left the active list without an event. */
  endReason: CallEndReason | null;
  /** A second call ringing while this tab is busy with `call`. */
  waiting: CallSnapshot | null;
  /** Shown once by the overlay, then cleared on the next action. */
  notice: 'answered_elsewhere' | null;
}

export type CallAction =
  | { type: 'ringing'; call: CallSnapshot; isSilent: boolean }
  | { type: 'ring_stopped'; callId: string; answeredClientId: string | null; reason: string }
  | { type: 'updated'; call: CallSnapshot }
  | { type: 'missed'; callId: string; conversationId: string; initiatorId: string; mediaKind: CallMediaKind }
  | { type: 'started'; call: Call }
  | { type: 'accepted'; call: Call }
  | { type: 'accept_conflict'; callId: string }
  | { type: 'media_connected'; callId: string }
  | { type: 'local_end'; call: Call }
  | { type: 'reconcile'; calls: Call[] }
  | { type: 'dismiss' };

export interface CallTabContext {
  userId: string;
  /** This tab's in-memory id, sent with accept and start. */
  clientId: string;
}

export const RING_LOCAL_GRACE_MS = 5_000;

export const initialCallState: CallTabState = {
  phase: 'idle',
  call: null,
  silent: false,
  endReason: null,
  waiting: null,
  notice: null,
};

const BUSY: readonly CallPhase[] = ['outgoing', 'incoming', 'connecting', 'live', 'rejoinable'];

/** Back to idle, or to the waiting call's ring when one is held. */
function toIdle(state: CallTabState, notice: CallTabState['notice'] = null): CallTabState {
  if (state.waiting) {
    return { ...initialCallState, phase: 'incoming', call: state.waiting, notice };
  }
  return { ...initialCallState, notice };
}

function ended(state: CallTabState, call: CallSnapshot | null, endReason: CallEndReason | null): CallTabState {
  return { ...state, phase: 'ended', call: call ?? state.call, endReason, silent: false };
}

function isStale(held: CallSnapshot, next: CallSnapshot): boolean {
  return Date.parse(next.updatedAt) < Date.parse(held.updatedAt);
}

function reconcile(state: CallTabState, calls: Call[], ctx: CallTabContext): CallTabState {
  const byId = new Map(calls.map((c) => [c.id, c]));
  let next: CallTabState = state.waiting && !byId.has(state.waiting.id) ? { ...state, waiting: null } : state;
  const held = next.call && BUSY.includes(next.phase) ? byId.get(next.call.id) : undefined;
  if (next.call && BUSY.includes(next.phase)) {
    if (!held) {
      // The call left the active list without an event reaching this tab.
      return next.phase === 'connecting' || next.phase === 'live' ? ended(next, null, null) : toIdle(next);
    }
    if (next.phase === 'incoming' && held.myState !== 'ringing') return toIdle(next);
    if (next.phase === 'outgoing' && held.state === 'active') return { ...next, phase: 'connecting', call: held };
    return { ...next, call: held };
  }
  if (next.phase === 'ended') return next;
  next = { ...initialCallState };
  for (const c of calls) {
    if (c.myState === 'ringing') return { ...next, phase: 'incoming', call: c, silent: c.isSilent };
  }
  for (const c of calls) {
    if (c.initiatorId === ctx.userId && c.state === 'ringing' && c.myState === 'joined') {
      return { ...next, phase: 'outgoing', call: c };
    }
  }
  for (const c of calls) {
    if (c.state === 'active' && c.myState === 'joined') return { ...next, phase: 'rejoinable', call: c };
  }
  return next;
}

export function reduceCall(current: CallTabState, action: CallAction, ctx: CallTabContext): CallTabState {
  const state = current.notice ? { ...current, notice: null } : current;
  const holds = (id: string) => state.call?.id === id && state.phase !== 'idle';
  const busy = BUSY.includes(state.phase);

  switch (action.type) {
    case 'ringing': {
      if (holds(action.call.id)) return { ...state, call: action.call, silent: action.isSilent };
      if (busy) return { ...state, waiting: action.call };
      return { ...initialCallState, phase: 'incoming', call: action.call, silent: action.isSilent };
    }
    case 'ring_stopped': {
      if (state.waiting?.id === action.callId) return { ...state, waiting: null };
      if (!holds(action.callId) || state.phase !== 'incoming') return state;
      if (action.answeredClientId === ctx.clientId) return state;
      return toIdle(state, action.answeredClientId ? 'answered_elsewhere' : null);
    }
    case 'updated': {
      const call = action.call;
      if (state.waiting?.id === call.id) {
        return { ...state, waiting: call.state === 'ended' ? null : call };
      }
      if (!holds(call.id) || !state.call || isStale(state.call, call)) return state;
      if (call.state === 'ended') {
        return state.phase === 'incoming' || state.phase === 'rejoinable' ? toIdle(state) : ended(state, call, call.endReason);
      }
      if (state.phase === 'outgoing' && call.state === 'active') return { ...state, phase: 'connecting', call };
      return { ...state, call };
    }
    case 'missed':
      return state.waiting?.id === action.callId ? { ...state, waiting: null } : state;
    case 'started':
      return {
        ...initialCallState,
        waiting: state.waiting,
        phase: action.call.state === 'active' ? 'connecting' : 'outgoing',
        call: action.call,
      };
    case 'accepted':
      return {
        ...state,
        phase: 'connecting',
        call: action.call,
        silent: false,
        waiting: state.waiting?.id === action.call.id ? null : state.waiting,
      };
    case 'accept_conflict':
      return holds(action.callId) ? toIdle(state, 'answered_elsewhere') : state;
    case 'media_connected':
      return holds(action.callId) && (state.phase === 'connecting' || state.phase === 'rejoinable')
        ? { ...state, phase: 'live' }
        : state;
    case 'local_end': {
      if (!holds(action.call.id)) return state;
      if (state.phase === 'incoming' || action.call.state !== 'ended') return toIdle(state);
      return ended(state, action.call, action.call.endReason);
    }
    case 'reconcile':
      return reconcile(state, action.calls, ctx);
    case 'dismiss':
      return state.phase === 'ended' ? toIdle(state) : state;
  }
}

/** Milliseconds left on the ring, never below 0; 0 when the call has no ring expiry. */
export function ringRemainingMs(call: Pick<CallSnapshot, 'ringExpiresAt'>, now: number): number {
  if (!call.ringExpiresAt) return 0;
  return Math.max(0, Date.parse(call.ringExpiresAt) - now);
}

/** True 5 s after ringExpiresAt: the server's `call.ring_stopped` should have come by then. */
export function ringLocallyExpired(call: Pick<CallSnapshot, 'ringExpiresAt'>, now: number): boolean {
  if (!call.ringExpiresAt) return false;
  return now >= Date.parse(call.ringExpiresAt) + RING_LOCAL_GRACE_MS;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asSnapshot(value: unknown): CallSnapshot | null {
  const rec = asRecord(value);
  if (!rec) return null;
  for (const key of ['id', 'meetingId', 'conversationId', 'state', 'initiatorId', 'updatedAt']) {
    if (typeof rec[key] !== 'string') return null;
  }
  return Array.isArray(rec.participants) ? (rec as unknown as CallSnapshot) : null;
}

/** The action for a `call.*` socket frame, or null for any other or malformed frame. */
export function parseCallWsFrame(frame: unknown): CallAction | null {
  const obj = asRecord(frame);
  if (!obj || obj.type !== 'event') return null;
  const event = asRecord(obj.event);
  const data = asRecord(event?.data);
  if (!event || !data || typeof event.type !== 'string') return null;
  switch (event.type) {
    case 'call.ringing': {
      const call = asSnapshot(data.call);
      return call ? { type: 'ringing', call, isSilent: data.isSilent === true } : null;
    }
    case 'call.ring_stopped': {
      if (typeof data.callId !== 'string') return null;
      return {
        type: 'ring_stopped',
        callId: data.callId,
        answeredClientId: typeof data.answeredClientId === 'string' ? data.answeredClientId : null,
        reason: typeof data.reason === 'string' ? data.reason : '',
      };
    }
    case 'call.updated': {
      const call = asSnapshot(data.call);
      return call ? { type: 'updated', call } : null;
    }
    case 'call.missed': {
      const { callId, conversationId, initiatorId, mediaKind } = data;
      if (typeof callId !== 'string' || typeof conversationId !== 'string' || typeof initiatorId !== 'string') return null;
      if (mediaKind !== 'audio' && mediaKind !== 'video') return null;
      return { type: 'missed', callId, conversationId, initiatorId, mediaKind };
    }
    default:
      return null;
  }
}
