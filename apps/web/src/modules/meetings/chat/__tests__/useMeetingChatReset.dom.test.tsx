import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { API_ONLY } from '../../../../auth/__tests__/fakeServer';
import { AccessProvider } from '../../../../api/AccessProvider';
import type { MeetingDetail, MeetingMessage } from '../../../../api/clients/meetings';
import type { Transport, TransportRequest } from '../../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import type { WsState, WsTransport } from '../../../../api/ws';
import { resetAllStores } from '../../../../store/resetRegistry';
import { useMeetingChat, type MeetingChat } from '../useMeetingChat';

afterEach(cleanup);

const HOST_ID = 'u-host';
const SELF_ID = 'u-self';
const MEETING_ID = 'm-reset-1';

function makeMeeting(): MeetingDetail {
  return {
    id: MEETING_ID,
    kind: 'scheduled',
    status: 'live',
    title: 'Design Review',
    hostId: HOST_ID,
    calendarEventId: null,
    conversationId: null,
    isChatEnabled: true,
    isLobbyEnabled: true,
    isLocked: false,
    startedAt: '2036-06-15T10:00:00.000Z',
    endedAt: null,
    endReason: null,
    createdAt: '2036-06-15T09:50:00.000Z',
    updatedAt: '2036-06-15T10:00:00.000Z',
    participants: [
      {
        participantId: 'p-host',
        userId: HOST_ID,
        role: 'host',
        admissionState: 'admitted',
        isConnected: true,
      },
      {
        participantId: 'p-self',
        userId: SELF_ID,
        role: 'participant',
        admissionState: 'admitted',
        isConnected: false,
      },
    ],
  };
}

function makeMsg(seq: number, body: string, senderId = HOST_ID): MeetingMessage {
  return {
    id: `mm-${seq}`,
    meetingId: MEETING_ID,
    sessionNumber: 1,
    seq,
    senderId,
    body,
    createdAt: `2036-06-15T10:00:${String(seq).padStart(2, '0')}.000Z`,
  };
}

function createFakeWs(): WsTransport {
  let state: WsState = 'open';
  const frameHandlers = new Set<(frame: unknown) => void>();
  const resyncHandlers = new Set<() => void>();
  return {
    connect() {
      state = 'open';
    },
    disconnect() {
      state = 'closed';
    },
    send() {},
    onFrame(h) {
      frameHandlers.add(h);
      return () => frameHandlers.delete(h);
    },
    onResync(h) {
      resyncHandlers.add(h);
      return () => resyncHandlers.delete(h);
    },
    state: () => state,
  };
}

describe('useMeetingChat store reset', () => {
  it('loads again and can send after resetAllStores while mounted with same epoch, user, and meeting', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    let getCalls = 0;
    let postCalls = 0;
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'GET') {
          getCalls += 1;
          const body = getCalls === 1 ? 'first-load' : 'after-reset-load';
          return { data: [makeMsg(1, body)], nextCursor: null } as T;
        }
        if (req.method === 'POST') {
          postCalls += 1;
          const body = (req.body as { body: string }).body;
          return makeMsg(1 + postCalls, body, SELF_ID) as T;
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };
    const runtime = {
      ws,
      router: { auth: transport, forFeature: () => transport, external: async () => new Response() },
      setActingUser: () => {},
      resetDemo: () => {},
    } as unknown as RuntimeHandle;

    let latest!: MeetingChat;
    function Probe() {
      latest = useMeetingChat(makeMeeting(), SELF_ID);
      return null;
    }

    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <Probe />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    await waitFor(() => expect(latest.messages.map((m) => m.body)).toEqual(['first-load']));
    expect(getCalls).toBe(1);

    act(() => {
      resetAllStores();
    });

    await waitFor(() => expect(latest.messages.map((m) => m.body)).toEqual(['after-reset-load']));
    expect(getCalls).toBe(2);

    act(() => {
      latest.send('hello-after-reset');
    });
    await waitFor(() =>
      expect(latest.messages.map((m) => m.body)).toContain('hello-after-reset')
    );
    expect(postCalls).toBe(1);
  });
});
