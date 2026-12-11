// The resolver handed to the media adapter at connect time must read the latest meeting
// detail, not the detail captured at connect: a guest rejected or added after the join
// changes what the same captured function returns, with no reconnect.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { JoinMeetingResponse, MeetingDetail, MeetingParticipant } from '../../../api/clients/meetings';
import type { Transport } from '../../../api/http';
import type { MediaSession, MediaSessionAdapter, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import type { TransportRouter } from '../../../api/router';
import { useMeetingSession } from '../state/useMeetingSession';

const USER_ID = 'user-host';
const GUEST_USER_ID = 'user-guest';
const LATE_USER_ID = 'user-late-guest';
const MEETING_ID = 'meeting-presence';
const WAIT = { timeout: 8000, interval: 20 };

function seat(
  participantId: string,
  userId: string,
  admissionState: MeetingParticipant['admissionState'],
  role: MeetingParticipant['role'] = 'participant'
): MeetingParticipant {
  return { participantId, userId, admissionState, role, isConnected: false };
}

const HOST = seat('participant-host', USER_ID, 'admitted', 'host');
const GUEST_ADMITTED = seat('participant-guest', GUEST_USER_ID, 'admitted');
const GUEST_REJECTED = seat('participant-guest', GUEST_USER_ID, 'rejected');
const LATE_ADMITTED = seat('participant-late', LATE_USER_ID, 'admitted');

function meetingDetail(participants: MeetingParticipant[]): MeetingDetail {
  return {
    id: MEETING_ID,
    title: 'Presence lookup room',
    kind: 'instant',
    status: 'live',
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
    participants,
  };
}

// Minimal fake server: the join reply is immediate; the list answer only backs the
// invalidation the hook fires after a join.
function createFakeTransport(): Transport {
  return {
    async request(req) {
      if (req.method === 'GET' && req.path.startsWith('/v1/meetings')) {
        return { data: [], nextCursor: null } as never;
      }
      const join = /^\/v1\/meetings\/([^/]+)\/join$/.exec(req.path);
      if (req.method === 'POST' && join) {
        const joined: JoinMeetingResponse = {
          token: 'join-token',
          serverUrl: 'wss://media.invalid',
          roomName: `m_${MEETING_ID}`,
          identity: `${MEETING_ID}-self`,
          expiresAt: '2026-01-01T00:01:00.000Z',
        };
        return joined as never;
      }
      throw new Error(`unexpected request ${req.method} ${req.path}`);
    },
  };
}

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

type Resolver = (identity: string) => string | null;

function createFakeAdapter(): {
  adapter: MediaSessionAdapter;
  captured: { connectCount: number; resolveParticipant: Resolver | undefined };
} {
  const captured: { connectCount: number; resolveParticipant: Resolver | undefined } = {
    connectCount: 0,
    resolveParticipant: undefined,
  };
  const adapter: MediaSessionAdapter = {
    async connect(options) {
      captured.connectCount += 1;
      captured.resolveParticipant = options.resolveParticipant;
      return stubSession(options.identity);
    },
  };
  return { adapter, captured };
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

function mount(initial: MeetingDetail) {
  const transport = createFakeTransport();
  const { adapter, captured } = createFakeAdapter();
  const router: TransportRouter = {
    auth: transport,
    forFeature: () => transport,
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
  const tree = (meeting: MeetingDetail) => (
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={runtime}>
        <SessionProbe meeting={meeting} />
      </RuntimeProvider>
    </QueryClientProvider>
  );
  const utils = render(tree(initial));
  return {
    captured,
    rerenderWith: (meeting: MeetingDetail) => utils.rerender(tree(meeting)),
  };
}

async function joinAndConnect(): Promise<void> {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Join now' }));
  await waitFor(
    () => {
      expect(screen.getByTestId('phase').textContent).toBe('connected');
    },
    WAIT
  );
}

afterEach(() => {
  cleanup();
});

describe('useMeetingSession presence lookup', () => {
  it('maps an admitted guest and an unknown identity through the captured resolver', async () => {
    const { captured } = mount(meetingDetail([HOST, GUEST_ADMITTED]));
    await joinAndConnect();

    expect(captured.connectCount).toBe(1);
    expect(captured.resolveParticipant).toBeDefined();
    expect(captured.resolveParticipant?.('participant-guest')).toBe(GUEST_USER_ID);
    expect(captured.resolveParticipant?.('participant-stranger')).toBeNull();
  }, 15000);

  it('stops mapping a guest who becomes rejected after connect, without reconnecting', async () => {
    const { captured, rerenderWith } = mount(meetingDetail([HOST, GUEST_ADMITTED]));
    await joinAndConnect();
    const resolver = captured.resolveParticipant;
    expect(resolver?.('participant-guest')).toBe(GUEST_USER_ID);

    rerenderWith(meetingDetail([HOST, GUEST_REJECTED]));

    expect(resolver).toBe(captured.resolveParticipant);
    expect(captured.connectCount).toBe(1);
    expect(screen.getByTestId('phase').textContent).toBe('connected');
    expect(resolver?.('participant-guest')).toBeNull();
  }, 15000);

  it('maps a guest added after connect, without reconnecting', async () => {
    const { captured, rerenderWith } = mount(meetingDetail([HOST]));
    await joinAndConnect();
    const resolver = captured.resolveParticipant;
    expect(resolver?.('participant-late')).toBeNull();

    rerenderWith(meetingDetail([HOST, LATE_ADMITTED]));

    expect(resolver).toBe(captured.resolveParticipant);
    expect(captured.connectCount).toBe(1);
    expect(screen.getByTestId('phase').textContent).toBe('connected');
    expect(resolver?.('participant-late')).toBe(LATE_USER_ID);
  }, 15000);
});
