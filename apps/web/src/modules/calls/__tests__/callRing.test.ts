// Web calls acceptance, written by the lead before the build: the ring state of one tab
// (`reduceCall`), the restore after a reload or reconnect (`reconcile`), the local ring timeout and
// the socket frame parser. docs/calendar-meetings.md "Calls".
import { describe, expect, it } from 'bun:test';
import type { Call, CallSnapshot } from '../../../api/clients/calls';
import {
  type CallAction,
  type CallTabState,
  initialCallState,
  parseCallWsFrame,
  reduceCall,
  ringLocallyExpired,
  ringRemainingMs,
} from '../state/callRing';

const JORDAN = '0b6f3c1e-1d2a-4c55-9a51-5e8f1a7c2b01';
const CHRIS = '7d2e9a40-3b6c-4f17-8e02-c4a9d1b3e602';
const MY_CLIENT = 'c1a1e5f0-0000-4000-8000-00000000a001';
const OTHER_CLIENT = 'c1a1e5f0-0000-4000-8000-00000000a002';
const T0 = '2026-12-08T09:00:00.000Z';
const EXPIRES = '2026-12-08T09:00:30.000Z';

function snapshot(over: Partial<CallSnapshot> = {}): CallSnapshot {
  return {
    id: 'a3f0c2d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
    meetingId: 'b4e1d3c5-6f70-4b8c-9dae-1f203b4c5d6e',
    conversationId: 'c5f2e4d6-7081-4c9d-aebf-20314c5d6e7f',
    mediaKind: 'audio',
    scope: 'direct',
    state: 'ringing',
    isRingingGroup: true,
    initiatorId: JORDAN,
    ringExpiresAt: EXPIRES,
    answeredAt: null,
    endedAt: null,
    endReason: null,
    createdAt: T0,
    updatedAt: T0,
    participants: [
      { userId: JORDAN, state: 'joined', joinedAt: T0, leftAt: null },
      { userId: CHRIS, state: 'ringing', joinedAt: null, leftAt: null },
    ],
    ...over,
  };
}

function call(over: Partial<Call> = {}): Call {
  return { ...snapshot(), myState: null, isSilent: false, ...over } as Call;
}

const asChris = { userId: CHRIS, clientId: MY_CLIENT };
const asJordan = { userId: JORDAN, clientId: MY_CLIENT };

function run(ctx: typeof asChris, actions: CallAction[], from: CallTabState = initialCallState): CallTabState {
  return actions.reduce((state, action) => reduceCall(state, action, ctx), from);
}

describe('reduceCall: the callee', () => {
  it('rings on call.ringing, and a silent ring is still incoming with the silent flag', () => {
    const loud = run(asChris, [{ type: 'ringing', call: snapshot(), isSilent: false }]);
    expect(loud.phase).toBe('incoming');
    expect(loud.silent).toBe(false);
    expect(loud.call?.id).toBe(snapshot().id);
    const quiet = run(asChris, [{ type: 'ringing', call: snapshot(), isSilent: true }]);
    expect(quiet.phase).toBe('incoming');
    expect(quiet.silent).toBe(true);
  });

  it('keeps going when the ring stops with its own clientId, and goes idle when another device answered', () => {
    const accepted = run(asChris, [
      { type: 'ringing', call: snapshot(), isSilent: false },
      { type: 'accepted', call: call({ state: 'active', myState: 'joined' }) },
      { type: 'ring_stopped', callId: snapshot().id, answeredClientId: MY_CLIENT, reason: 'answered' },
    ]);
    expect(accepted.phase).toBe('connecting');

    const elsewhere = run(asChris, [
      { type: 'ringing', call: snapshot(), isSilent: false },
      { type: 'ring_stopped', callId: snapshot().id, answeredClientId: OTHER_CLIENT, reason: 'answered' },
    ]);
    expect(elsewhere.phase).toBe('idle');
    expect(elsewhere.notice).toBe('answered_elsewhere');
  });

  it('goes idle when the caller cancels or the ring times out', () => {
    const stopped = run(asChris, [
      { type: 'ringing', call: snapshot(), isSilent: false },
      { type: 'ring_stopped', callId: snapshot().id, answeredClientId: null, reason: 'cancelled' },
    ]);
    expect(stopped.phase).toBe('idle');
    expect(stopped.notice).toBeNull();
  });

  it('treats a 409 on accept like an answer on another device', () => {
    const state = run(asChris, [
      { type: 'ringing', call: snapshot(), isSilent: false },
      { type: 'accept_conflict', callId: snapshot().id },
    ]);
    expect(state.phase).toBe('idle');
    expect(state.notice).toBe('answered_elsewhere');
  });

  it('goes live once the media session connects, and ends on its own leave', () => {
    const live = run(asChris, [
      { type: 'ringing', call: snapshot(), isSilent: false },
      { type: 'accepted', call: call({ state: 'active', myState: 'joined' }) },
      { type: 'media_connected', callId: snapshot().id },
    ]);
    expect(live.phase).toBe('live');
    const ended = run(asChris, [{ type: 'local_end', call: call({ state: 'ended', endReason: 'completed', myState: 'left' }) }], live);
    expect(ended.phase).toBe('ended');
    expect(ended.endReason).toBe('completed');
  });

  it('ignores an update older than the call it holds', () => {
    const live = run(asChris, [
      { type: 'ringing', call: snapshot(), isSilent: false },
      { type: 'accepted', call: call({ state: 'active', myState: 'joined', updatedAt: '2026-12-08T09:00:05.000Z' }) },
    ]);
    const stale = run(asChris, [{ type: 'updated', call: snapshot({ state: 'ringing', updatedAt: '2026-12-08T09:00:01.000Z' }) }], live);
    expect(stale).toEqual(live);
  });

  it('holds a second ring while busy as `waiting`, and drops it when that ring stops', () => {
    const second = snapshot({ id: 'd6a3f5e7-8192-4dae-bfc0-31425d6e7f80', initiatorId: JORDAN });
    const busy = run(asChris, [
      { type: 'ringing', call: snapshot(), isSilent: false },
      { type: 'accepted', call: call({ state: 'active', myState: 'joined' }) },
      { type: 'ringing', call: second, isSilent: false },
    ]);
    expect(busy.phase).toBe('connecting');
    expect(busy.call?.id).toBe(snapshot().id);
    expect(busy.waiting?.id).toBe(second.id);
    const cleared = run(asChris, [{ type: 'ring_stopped', callId: second.id, answeredClientId: null, reason: 'missed' }], busy);
    expect(cleared.waiting).toBeNull();
    expect(cleared.phase).toBe('connecting');
  });
});

describe('reduceCall: the caller', () => {
  it('rings out after its own start, connects when the call turns active, and ends when declined or missed', () => {
    const outgoing = run(asJordan, [{ type: 'started', call: call({ myState: 'joined' }) }]);
    expect(outgoing.phase).toBe('outgoing');

    const answered = run(asJordan, [{ type: 'updated', call: snapshot({ state: 'active', answeredAt: '2026-12-08T09:00:04.000Z', updatedAt: '2026-12-08T09:00:04.000Z' }) }], outgoing);
    expect(answered.phase).toBe('connecting');

    for (const reason of ['declined', 'missed'] as const) {
      const ended = run(asJordan, [{ type: 'updated', call: snapshot({ state: 'ended', endReason: reason, updatedAt: '2026-12-08T09:00:30.000Z' }) }], outgoing);
      expect(ended.phase).toBe('ended');
      expect(ended.endReason).toBe(reason);
    }
  });

  it('ignores updates about calls this tab does not hold', () => {
    const state = run(asJordan, [{ type: 'updated', call: snapshot({ state: 'active' }) }]);
    expect(state).toEqual(initialCallState);
  });

  it('returns to idle when the ended call is dismissed', () => {
    const ended = run(asJordan, [
      { type: 'started', call: call({ myState: 'joined' }) },
      { type: 'local_end', call: call({ state: 'ended', endReason: 'cancelled', myState: 'left' }) },
    ]);
    expect(ended.phase).toBe('ended');
    expect(run(asJordan, [{ type: 'dismiss' }], ended)).toEqual(initialCallState);
  });
});

describe('reduceCall: reconcile from GET /v1/calls/active', () => {
  it('restores a ring for the callee and an outgoing ring for the caller', () => {
    expect(run(asChris, [{ type: 'reconcile', calls: [call({ myState: 'ringing' })] }]).phase).toBe('incoming');
    expect(run(asJordan, [{ type: 'reconcile', calls: [call({ myState: 'joined' })] }]).phase).toBe('outgoing');
  });

  it('offers a rejoin for a joined live call this tab is not connected to', () => {
    const state = run(asChris, [{ type: 'reconcile', calls: [call({ state: 'active', myState: 'joined' })] }]);
    expect(state.phase).toBe('rejoinable');
  });

  it('keeps a live call this tab holds, and ends local state for a call missing from the list', () => {
    const live = run(asChris, [
      { type: 'ringing', call: snapshot(), isSilent: false },
      { type: 'accepted', call: call({ state: 'active', myState: 'joined' }) },
      { type: 'media_connected', callId: snapshot().id },
    ]);
    expect(run(asChris, [{ type: 'reconcile', calls: [call({ state: 'active', myState: 'joined' })] }], live).phase).toBe('live');
    expect(run(asChris, [{ type: 'reconcile', calls: [] }], live).phase).toBe('ended');
    const ringing = run(asChris, [{ type: 'ringing', call: snapshot(), isSilent: false }]);
    expect(run(asChris, [{ type: 'reconcile', calls: [] }], ringing).phase).toBe('idle');
  });
});

describe('ring timeout', () => {
  it('counts down to zero from ringExpiresAt and never below', () => {
    expect(ringRemainingMs(snapshot(), Date.parse('2026-12-08T09:00:10.000Z'))).toBe(20_000);
    expect(ringRemainingMs(snapshot(), Date.parse('2026-12-08T09:01:00.000Z'))).toBe(0);
    expect(ringRemainingMs(snapshot({ ringExpiresAt: null }), Date.parse(T0))).toBe(0);
  });

  it('expires locally only 5 s after ringExpiresAt, so the server decides first', () => {
    expect(ringLocallyExpired(snapshot(), Date.parse('2026-12-08T09:00:34.999Z'))).toBe(false);
    expect(ringLocallyExpired(snapshot(), Date.parse('2026-12-08T09:00:35.000Z'))).toBe(true);
  });
});

describe('parseCallWsFrame', () => {
  const frame = (type: string, data: unknown) => ({ type: 'event', event: { type, data } });

  it('maps the four call events to actions', () => {
    expect(parseCallWsFrame(frame('call.ringing', { call: snapshot(), isSilent: true }))).toEqual({
      type: 'ringing',
      call: snapshot(),
      isSilent: true,
    });
    expect(
      parseCallWsFrame(
        frame('call.ring_stopped', { callId: 'x', conversationId: 'y', reason: 'answered', answeredClientId: OTHER_CLIENT })
      )
    ).toEqual({ type: 'ring_stopped', callId: 'x', answeredClientId: OTHER_CLIENT, reason: 'answered' });
    expect(parseCallWsFrame(frame('call.updated', { call: snapshot() }))).toEqual({ type: 'updated', call: snapshot() });
    expect(
      parseCallWsFrame(frame('call.missed', { callId: 'x', conversationId: 'y', initiatorId: JORDAN, mediaKind: 'audio' }))
    ).toEqual({ type: 'missed', callId: 'x', conversationId: 'y', initiatorId: JORDAN, mediaKind: 'audio' });
  });

  it('returns null for other frames and malformed call events', () => {
    expect(parseCallWsFrame({ type: 'ready' })).toBeNull();
    expect(parseCallWsFrame(frame('chat.message', {}))).toBeNull();
    expect(parseCallWsFrame(frame('call.ringing', { isSilent: true }))).toBeNull();
    expect(parseCallWsFrame(frame('call.ring_stopped', { reason: 'answered' }))).toBeNull();
    expect(parseCallWsFrame(null)).toBeNull();
  });
});
