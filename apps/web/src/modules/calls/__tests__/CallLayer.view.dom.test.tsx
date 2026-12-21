import { afterEach, describe, expect, it, mock } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { RuntimeHandle } from '../../../api/RuntimeProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import type { MediaSessionAdapter } from '../../../api/media/mediaSession';
import { chatKeys, chatQueryClient } from '../../../api/queries/chatKeys';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { CallLayer } from '../CallLayer';
import { CallsContext, idleCallsValue, type CallsValue } from '../callsContext';
import { initialCallState } from '../state/callRing';
import { CALL_ID, MEETING_ID, callOf, fakeTransport, snapshotOf } from './callFixtures';
import { fakeMediaSession } from './callViewFixtures';

const JOIN = `POST /v1/meetings/${MEETING_ID}/join`;
const DETAIL = { id: MEETING_ID, status: 'live', participants: [] } as unknown as MeetingDetail;

afterEach(() => {
  cleanup();
  chatQueryClient.removeQueries({ queryKey: chatKeys.conversations(0) });
});

/** A connected call: the owning tab joins the media on its own, as CallDock's tests do. */
function connectedCalls(callId = CALL_ID): CallsValue {
  const call = callOf({ id: callId, state: 'active', myState: 'joined', answeredAt: '2026-12-08T09:00:00.000Z' });
  return {
    ...idleCallsValue,
    available: true,
    state: {
      ...initialCallState,
      phase: 'connecting',
      call: snapshotOf(call) as never,
      ownedCallIds: [callId],
      audioOnlyCallIds: [],
      rejoinRequest: null,
    },
    accept: mock(async () => null),
    decline: mock(async () => {}),
    cancel: mock(async () => {}),
    leave: mock(async () => {}),
    dismiss: mock(() => {}),
    mediaConnected: mock(() => {}),
    refresh: mock(() => {}),
  } as unknown as CallsValue;
}

const media = fakeMediaSession();
const adapter: MediaSessionAdapter = { connect: async () => media };
const meetings = fakeTransport({
  [JOIN]: () => ({ serverUrl: 'wss://rtc.example.test', token: 'token-1', identity: 'jordan-lee' }),
});
const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
qc.setQueryData(meetingKeys.detail(0, MEETING_ID), DETAIL);
const runtime = {
  router: {
    auth: meetings.transport,
    forFeature: () => meetings.transport,
    external: () => () => Promise.reject(new Error('unused')),
  },
  setActingUser() {},
  resetDemo() {},
  mediaAdapter: () => adapter,
} as unknown as RuntimeHandle;

/** A module area that changes under CallLayer. CallLayer is never remounted by these re-renders. */
function Shell({ page, calls }: { page: string; calls: CallsValue }) {
  return (
    <QueryClientProvider client={qc}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <RuntimeProvider runtime={runtime}>
          <CallsContext.Provider value={calls}>
            <main>{page}</main>
            <CallLayer />
          </CallsContext.Provider>
        </RuntimeProvider>
      </AchillesProvider>
    </QueryClientProvider>
  );
}

describe('CallLayer call view', () => {
  it('keeps the expanded view when the module changes under it', async () => {
    const calls = connectedCalls();
    const { rerender } = render(<Shell page="Chat" calls={calls} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Expand call' }));
    expect(screen.getByRole('button', { name: 'Minimize call' })).toBeTruthy();

    rerender(<Shell page="Base" calls={calls} />);
    expect(screen.getByText('Base')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Minimize call' })).toBeTruthy();
  });

  it('minimizes back to the window and keeps the media', async () => {
    const calls = connectedCalls();
    render(<Shell page="Chat" calls={calls} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Expand call' }));
    fireEvent.click(screen.getByRole('button', { name: 'Minimize call' }));
    expect(screen.getByRole('button', { name: 'Expand call' })).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('region', { name: 'Stage' })).toBeTruthy());
  });

  it('opens a new call in the floating window', async () => {
    const { rerender } = render(<Shell page="Chat" calls={connectedCalls()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Expand call' }));
    expect(screen.getByRole('button', { name: 'Minimize call' })).toBeTruthy();

    rerender(<Shell page="Chat" calls={connectedCalls('0193c1a0-0000-7000-8000-00000000c499')} />);
    expect(await screen.findByRole('button', { name: 'Expand call' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Minimize call' }));
  });
});
