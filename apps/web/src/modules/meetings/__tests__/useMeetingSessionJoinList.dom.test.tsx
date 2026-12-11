// A join the server already committed must refresh the shared meeting list even when the
// session that asked for it was abandoned while the /join reply was still in flight: the
// guard that stops the abandoned session may not stop the invalidation with it.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import type { JoinMeetingResponse, MeetingDetail, MeetingResponse } from '../../../api/clients/meetings';
import { ApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import type {
  MediaSession,
  MediaSessionAdapter,
  MediaSessionSnapshot,
} from '../../../api/media/mediaSession';
import { useMeetingsList } from '../../../api/queries/useMeetings';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import type { TransportRouter } from '../../../api/router';
import { useMeetingSession } from '../state/useMeetingSession';

const USER_ID = 'user-host';
const WAIT = { timeout: 8000, interval: 20 };

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function meetingDetail(id: string, title: string): MeetingDetail {
  return {
    id,
    title,
    kind: 'instant',
    status: 'idle',
    hostId: USER_ID,
    calendarEventId: null,
    conversationId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: null,
    endedAt: null,
    endReason: null,
    isLobbyEnabled: false,
    isLocked: false,
    updatedAt: '2026-01-01T00:00:00.000Z',
    participants: [
      { participantId: 'participant-host', userId: USER_ID, role: 'host', admissionState: 'admitted', isConnected: false },
    ],
  };
}

const FIRST = meetingDetail('meeting-first', 'First room');
const SECOND = meetingDetail('meeting-second', 'Second room');
const DETAILS = [FIRST, SECOND];

/** The fake server: a join commits idle -> live at once, then the reply waits on the gate. */
function createFakeServer() {
  const meetings = new Map<string, MeetingResponse>();
  for (const d of DETAILS) {
    const { participants: _participants, ...summary } = d;
    meetings.set(d.id, { ...summary });
  }
  const joinGate = deferred<void>();
  const joinStarted = deferred<string>();
  const transport: Transport = {
    async request(req) {
      if (req.method === 'GET' && req.path.startsWith('/v1/meetings')) {
        const data = [...meetings.values()].map((m) => ({ ...m }));
        return { data, nextCursor: null } as never;
      }
      const join = /^\/v1\/meetings\/([^/]+)\/join$/.exec(req.path);
      if (req.method === 'POST' && join) {
        const id = decodeURIComponent(join[1]);
        const meeting = meetings.get(id);
        if (!meeting) {
          throw new ApiError({ status: 404, code: 'not_found', message: 'Not found.' });
        }
        if (meeting.status === 'idle') meeting.status = 'live';
        joinStarted.resolve(id);
        await joinGate.promise;
        const joined: JoinMeetingResponse = {
          token: 'join-token',
          serverUrl: 'wss://media.invalid',
          roomName: `m_${id}`,
          identity: `${id}-self`,
          expiresAt: '2026-01-01T00:01:00.000Z',
        };
        return joined as never;
      }
      throw new Error(`unexpected request ${req.method} ${req.path}`);
    },
  };
  return { meetings, transport, joinGate, joinStarted };
}

type FakeServer = ReturnType<typeof createFakeServer>;

function stubSession(identity: string): MediaSession {
  const snapshot: MediaSessionSnapshot = {
    connection: 'connected',
    participants: [
      {
        identity,
        userId: USER_ID,
        isLocal: true,
        micOn: true,
        cameraOn: true,
        screenSharing: false,
        isSpeaking: false,
        handRaised: false,
      },
    ],
    reactions: [],
    mutedByHost: false,
    disconnectReason: null,
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    setMicrophone: async () => {},
    setCamera: async () => {},
    setScreenShare: async () => {},
    setHandRaised: async () => {},
    sendReaction: async () => {},
    attach: () => () => {},
    leave: async () => {},
  };
}

function createFakeAdapter(): { adapter: MediaSessionAdapter; connectCalls: string[] } {
  const connectCalls: string[] = [];
  const adapter: MediaSessionAdapter = {
    async connect(options) {
      connectCalls.push(options.meetingId);
      return stubSession(options.identity);
    },
  };
  return { adapter, connectCalls };
}

function ListProbe() {
  const query = useMeetingsList();
  return (
    <div>
      {(query.data ?? []).map((m) => (
        <span key={m.id} data-testid={`list-${m.id}`}>
          {m.status}
        </span>
      ))}
    </div>
  );
}

function SessionProbe({ meeting }: { meeting: MeetingDetail }) {
  const state = useMeetingSession(meeting, USER_ID);
  return (
    <div>
      <span data-testid="phase">{state.phase}</span>
      <button type="button" onClick={() => void state.join()}>
        Join now
      </button>
    </div>
  );
}

function Harness() {
  const [activeId, setActiveId] = useState(FIRST.id);
  const [showSession, setShowSession] = useState(true);
  const active = DETAILS.find((d) => d.id === activeId) ?? FIRST;
  return (
    <div>
      <ListProbe />
      {showSession && <SessionProbe meeting={active} />}
      <button type="button" onClick={() => setActiveId(SECOND.id)}>
        Switch meeting
      </button>
      <button type="button" onClick={() => setShowSession(false)}>
        Unmount session
      </button>
    </div>
  );
}

function mount(server: FakeServer, adapter: MediaSessionAdapter) {
  const router: TransportRouter = {
    auth: server.transport,
    forFeature: () => server.transport,
    external: () => async () => {
      throw new Error('no external fetch in this test');
    },
  };
  const runtime: RuntimeHandle = {
    router,
    setActingUser: () => {},
    resetDemo: () => {},
    mediaAdapter: () => adapter,
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={[]}>
        <RuntimeProvider runtime={runtime}>
          <Harness />
        </RuntimeProvider>
      </AccessProvider>
    </QueryClientProvider>
  );
  return qc;
}

async function expectListStatus(id: string, status: string): Promise<void> {
  await waitFor(
    () => {
      expect(screen.getByTestId(`list-${id}`).textContent).toBe(status);
    },
    WAIT
  );
}

afterEach(() => {
  cleanup();
});

describe('useMeetingSession join list refresh', () => {
  it('refreshes the list when the user switches meetings while the join is held', async () => {
    const user = userEvent.setup();
    const server = createFakeServer();
    const { adapter, connectCalls } = createFakeAdapter();
    mount(server, adapter);
    await expectListStatus(FIRST.id, 'idle');

    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await server.joinStarted.promise;
    expect(server.meetings.get(FIRST.id)?.status).toBe('live');

    await user.click(screen.getByRole('button', { name: 'Switch meeting' }));
    await act(async () => {
      server.joinGate.resolve();
    });

    await expectListStatus(FIRST.id, 'live');
    expect(connectCalls).not.toContain(FIRST.id);
  }, 15000);

  it('refreshes the list cache when the session unmounts while the join is held', async () => {
    const user = userEvent.setup();
    const server = createFakeServer();
    const { adapter, connectCalls } = createFakeAdapter();
    mount(server, adapter);
    await expectListStatus(FIRST.id, 'idle');

    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await server.joinStarted.promise;
    expect(server.meetings.get(FIRST.id)?.status).toBe('live');

    await user.click(screen.getByRole('button', { name: 'Unmount session' }));
    await act(async () => {
      server.joinGate.resolve();
    });

    await expectListStatus(FIRST.id, 'live');
    expect(connectCalls).not.toContain(FIRST.id);
  }, 15000);

  it('refreshes the list and connects when the join completes without a switch', async () => {
    const user = userEvent.setup();
    const server = createFakeServer();
    const { adapter, connectCalls } = createFakeAdapter();
    mount(server, adapter);
    await expectListStatus(FIRST.id, 'idle');

    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await server.joinStarted.promise;
    await act(async () => {
      server.joinGate.resolve();
    });

    await waitFor(
      () => {
        expect(screen.getByTestId('phase').textContent).toBe('connected');
      },
      WAIT
    );
    await expectListStatus(FIRST.id, 'live');
    expect(connectCalls).toEqual([FIRST.id]);
  }, 15000);
});
