import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { chatKeys, chatQueryClient } from '../../../api/queries/chatKeys';
import { AchillesProvider } from '../../../store/AchillesContext';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { expectAbsent } from '../../../test/expectAbsent';
import { CallLayer } from '../CallLayer';
import { CallsContext, idleCallsValue, type CallsValue } from '../callsContext';
import { initialCallState } from '../state/callRing';
import { callOf, CALL_ID, JORDAN_ID, snapshotOf } from './callFixtures';

// Alex Morgan is the signed-in user of the seed data, so the ring is Jordan Lee calling Alex.
const ALEX_ID = usersFixture[0].id;

afterEach(() => {
  cleanup();
  chatQueryClient.removeQueries({ queryKey: chatKeys.conversations(0) });
});

function fakeCalls(over: Partial<CallsValue['state']>, extra: Partial<CallsValue> = {}): CallsValue {
  return {
    ...idleCallsValue,
    available: true,
    state: { ...initialCallState, ownedCallIds: [], audioOnlyCallIds: [], rejoinRequest: null, ...over },
    accept: mock(async () => null),
    decline: mock(async () => {}),
    cancel: mock(async () => {}),
    leave: mock(async () => {}),
    dismiss: mock(() => {}),
    ...extra,
  } as CallsValue;
}

function mountWith(value: CallsValue) {
  return render(
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <CallsContext.Provider value={value}>
        <CallLayer />
      </CallsContext.Provider>
    </AchillesProvider>
  );
}

const ringing = callOf({
  participants: [
    { userId: JORDAN_ID, state: 'joined', joinedAt: null, leftAt: null },
    { userId: ALEX_ID, state: 'ringing', joinedAt: null, leftAt: null },
  ],
});

describe('CallLayer', () => {
  it('shows the caller by name and accepts the ring through the store', () => {
    const calls = fakeCalls({ phase: 'incoming', call: snapshotOf(ringing) as never, silent: false });
    mountWith(calls);

    expect(screen.getByRole('dialog', { name: 'Incoming call' })).toBeTruthy();
    expect(screen.getByText('Jordan Lee')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Accept call' }));
    expect(calls.accept).toHaveBeenCalledWith(CALL_ID, undefined);
  });

  it('names an external callee on the outgoing ring from the chat cache', () => {
    const SAM_ID = 'sam-rivera-external';
    chatQueryClient.setQueryData(chatKeys.conversations(0), [
      { id: 'ext-dm-sam', kind: 'ext_dm', peer: { userId: SAM_ID, displayName: 'Sam Rivera' } },
    ]);
    const outgoing = callOf({
      initiatorId: ALEX_ID,
      participants: [
        { userId: ALEX_ID, state: 'joined', joinedAt: null, leftAt: null },
        { userId: SAM_ID, state: 'ringing', joinedAt: null, leftAt: null },
      ],
    });
    const calls = fakeCalls({ phase: 'outgoing', call: snapshotOf(outgoing) as never });
    mountWith(calls);

    expect(screen.getByRole('dialog', { name: 'Outgoing call' })).toBeTruthy();
    expect(screen.getByText('Sam Rivera')).toBeTruthy();
    expectAbsent(screen.queryByText('Someone'));
  });

  it('renders nothing when calls are not available on this door', () => {
    const { container } = mountWith(idleCallsValue);
    expect(container.textContent).toBe('');
  });

  it('shows a busy tab a waiting ring as a pill that declines', () => {
    const calls = fakeCalls({
      phase: 'live',
      call: snapshotOf(callOf({ id: 'c-other' })) as never,
      waiting: snapshotOf(ringing) as never,
    });
    mountWith(calls);
    expect(screen.getByText('Jordan Lee is calling')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Decline call' }));
    expect(calls.decline).toHaveBeenCalledWith(CALL_ID);
  });
});
