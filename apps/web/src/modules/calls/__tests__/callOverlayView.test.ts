import { describe, expect, it } from 'bun:test';
import { initialCallState, type CallTabState } from '../state/callRing';
import type { CallStoreSnapshot } from '../state/callStore';
import { callOf, JORDAN_ID, snapshotOf } from './callFixtures';
import { overlayViewOf, peerIdOf } from '../callOverlayView';

const ALEX = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const names = (id: string) => (id === JORDAN_ID ? 'Jordan Lee' : id === ALEX ? 'Alex Morgan' : 'Someone');
const groups = () => 'Platform launch';

function stateWith(over: Partial<CallTabState>): CallStoreSnapshot {
  return { ...initialCallState, ownedCallIds: [], audioOnlyCallIds: [], rejoinRequest: null, ...over };
}

function view(state: CallStoreSnapshot) {
  return overlayViewOf({ state, userId: ALEX, nameOf: names, groupNameOf: groups });
}

const incomingCall = callOf({
  participants: [
    { userId: JORDAN_ID, state: 'joined', joinedAt: null, leftAt: null },
    { userId: ALEX, state: 'ringing', joinedAt: null, leftAt: null },
  ],
});

describe('overlayViewOf', () => {
  it('shows the caller on a loud incoming ring', () => {
    const v = view(stateWith({ phase: 'incoming', call: snapshotOf(incomingCall) as never, silent: false }));
    expect(v).toMatchObject({ kind: 'incoming', title: 'Jordan Lee', who: 'Jordan Lee', silent: false });
  });

  it('marks a Do Not Disturb ring as silent', () => {
    const v = view(stateWith({ phase: 'incoming', call: snapshotOf(incomingCall) as never, silent: true }));
    expect(v).toMatchObject({ kind: 'incoming', silent: true });
  });

  it('gives a waiting ring the full overlay when the tab is joined but not connected', () => {
    const v = view(
      stateWith({
        phase: 'rejoinable',
        call: snapshotOf(callOf({ id: 'other', state: 'active', myState: 'joined' })) as never,
        waiting: snapshotOf(incomingCall) as never,
      })
    );
    expect(v).toMatchObject({ kind: 'incoming', silent: false });
  });

  it('gives a waiting ring a pill when the tab is busy with a connected call', () => {
    const v = view(stateWith({ phase: 'live', call: snapshotOf(callOf({ id: 'other' })) as never, waiting: snapshotOf(incomingCall) as never }));
    expect(v).toMatchObject({ kind: 'waiting', title: 'Jordan Lee' });
  });

  it('names the callee on an outgoing ring, and the group for a group call', () => {
    const dm = view(stateWith({ phase: 'outgoing', call: snapshotOf(callOf({ initiatorId: ALEX, participants: [{ userId: ALEX, state: 'joined', joinedAt: null, leftAt: null }, { userId: JORDAN_ID, state: 'ringing', joinedAt: null, leftAt: null }] })) as never }));
    expect(dm).toMatchObject({ kind: 'outgoing', title: 'Jordan Lee' });
    const group = view(stateWith({ phase: 'outgoing', call: snapshotOf(callOf({ scope: 'group' })) as never }));
    expect(group).toMatchObject({ kind: 'outgoing', title: 'Platform launch' });
  });

  it('shows the ended line with the reason', () => {
    const ended = snapshotOf(callOf({ state: 'ended', endReason: 'declined' }));
    expect(view(stateWith({ phase: 'ended', call: ended as never, endReason: 'declined' }))).toEqual({ kind: 'ended', line: 'Declined' });
  });

  it('shows the answered-elsewhere notice when the phase is idle', () => {
    expect(view(stateWith({ phase: 'idle', notice: 'answered_elsewhere' }))).toEqual({ kind: 'notice', text: 'Answered on another device' });
  });

  it('shows nothing when the tab is idle', () => {
    expect(view(stateWith({}))).toBeNull();
  });
});

describe('peerIdOf', () => {
  it('is the other participant, or the initiator when no one else is listed', () => {
    expect(peerIdOf(snapshotOf(incomingCall), ALEX)).toBe(JORDAN_ID);
    expect(peerIdOf(snapshotOf(callOf({ participants: [] })), ALEX)).toBe(callOf().initiatorId);
  });
});
