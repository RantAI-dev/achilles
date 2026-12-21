import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { API_ONLY } from '../../../../auth/__tests__/fakeServer';
import { AccessProvider } from '../../../../api/AccessProvider';
import type {
  MeetingDetail,
  MeetingMessage,
  MeetingMessagePage,
} from '../../../../api/clients/meetings';
import { ApiError } from '../../../../api/errors';
import type { Transport, TransportRequest } from '../../../../api/http';
import { meetingKeys } from '../../../../api/queries/meetingKeys';
import {
  RuntimeProvider,
  useRuntimeActions,
  type RuntimeHandle,
} from '../../../../api/RuntimeProvider';
import type { WsState, WsTransport } from '../../../../api/ws';
import { expectAbsent } from '../../../../test/expectAbsent';
import type { UserProfile } from '../../../../types/achilles';
import { getDraftSnapshot, setDraftText } from '../../../chat/state/composerDrafts';
import { MeetingChatPanel } from '../MeetingChatPanel';
import { meetingDraftKey } from '../meetingChatRows';
import { useMeetingChat, type MeetingChat } from '../useMeetingChat';

afterEach(cleanup);

const HOST_ID = 'u-host';
const SELF_ID = 'u-self';
const MEETING_ID = 'm-1';

function makeMeeting(
  admissionState: MeetingDetail['participants'][number]['admissionState'],
  overrides: Partial<MeetingDetail> = {}
): MeetingDetail {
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
        admissionState,
        isConnected: false,
      },
    ],
    ...overrides,
  };
}

function makeMsg(seq: number, sessionNumber = 1, body = `m-${seq}`): MeetingMessage {
  return {
    id: `mm-${seq}`,
    meetingId: MEETING_ID,
    sessionNumber,
    seq,
    senderId: HOST_ID,
    body,
    createdAt: `2036-06-15T10:00:${String(seq).padStart(2, '0')}.000Z`,
  };
}

function createFakeWs(): WsTransport & {
  emitFrame(frame: unknown): void;
  emitResync(): void;
  listenerCount(): number;
} {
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
    emitFrame(frame) {
      for (const h of [...frameHandlers]) h(frame);
    },
    emitResync() {
      for (const h of [...resyncHandlers]) h();
    },
    listenerCount() {
      return frameHandlers.size + resyncHandlers.size;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useMeetingChat', () => {
  it('makes no HTTP request and attaches no WS listener for a call or undefined meeting', () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const requests: TransportRequest[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        requests.push(req);
        return { data: [], nextCursor: null } as T;
      },
    };
    const runtime = {
      ws,
      router: { auth: transport, forFeature: () => transport, external: async () => new Response() },
      setActingUser: () => {},
      resetDemo: () => {},
    } as unknown as RuntimeHandle;

    let latest!: MeetingChat;
    function Probe({ meeting }: { meeting: MeetingDetail | undefined }) {
      latest = useMeetingChat(meeting, SELF_ID);
      return null;
    }

    const view = render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <Probe meeting={undefined} />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    expect(latest.status).toBe('off');
    expect(requests).toHaveLength(0);
    expect(ws.listenerCount()).toBe(0);

    view.rerender(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <Probe meeting={makeMeeting('admitted', { kind: 'call' })} />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    expect(latest.status).toBe('off');
    expect(latest.messages).toEqual([]);
    expect(requests).toHaveLength(0);
    expect(ws.listenerCount()).toBe(0);
  });

  it('handles lobby admit, kick, re-admit with lower seqs, discards stale pre-change response, and stops on 404', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const requests: TransportRequest[] = [];
    const lateWaitingLoad = deferred<MeetingMessagePage>();
    let phase: 'waiting' | 'admitted1' | 'admitted2' | 'not_found' | 'recovered' = 'waiting';

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        requests.push(req);
        if (phase === 'waiting') return lateWaitingLoad.promise as T;
        if (phase === 'admitted1') {
          return { data: [makeMsg(1, 1), makeMsg(4, 2)], nextCursor: null } as T;
        }
        if (phase === 'admitted2') {
          // Re-admitted in session 2 after kick: lower seqs (e.g. session 1 seqs 1..2) come back!
          return { data: [makeMsg(1, 1), makeMsg(2, 1), makeMsg(4, 2)], nextCursor: null } as T;
        }
        if (phase === 'not_found') {
          throw new ApiError({ status: 404, code: 'not_found', message: 'gone' });
        }
        return { data: [makeMsg(1, 1)], nextCursor: null } as T;
      },
    };
    const runtime = {
      ws,
      router: { auth: transport, forFeature: () => transport, external: async () => new Response() },
      setActingUser: () => {},
      resetDemo: () => {},
    } as unknown as RuntimeHandle;

    const invalidations: unknown[][] = [];
    const origInvalidate = qc.invalidateQueries.bind(qc);
    qc.invalidateQueries = (filters, opts) => {
      invalidations.push(filters?.queryKey ? [...filters.queryKey] : []);
      return origInvalidate(filters, opts);
    };

    let latest!: MeetingChat;
    function Probe({ meeting }: { meeting: MeetingDetail }) {
      latest = useMeetingChat(meeting, SELF_ID);
      return null;
    }

    const wrap = (meeting: MeetingDetail) => (
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <Probe meeting={meeting} />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    const view = render(wrap(makeMeeting('waiting')));
    expect(latest.status).toBe('loading');
    expect(latest.access.composer).toBe('hidden');

    // Let in from the lobby while the waiting load was still in flight!
    phase = 'admitted1';
    view.rerender(
      wrap(makeMeeting('admitted', { updatedAt: '2036-06-15T10:01:00.000Z' }))
    );

    await waitFor(() => expect(latest.status).toBe('ready'));
    expect(latest.messages.map((m) => m.seq)).toEqual([1, 4]);

    // Late answer from BEFORE the admissionState change arrives -> MUST be thrown away!
    await act(async () => {
      lateWaitingLoad.resolve({ data: [makeMsg(99, 9, 'stale')], nextCursor: null });
      await Promise.resolve();
    });
    expect(latest.messages.map((m) => m.seq)).toEqual([1, 4]);

    // Kicked -> log empties at once!
    view.rerender(
      wrap(makeMeeting('rejected', { updatedAt: '2036-06-15T10:02:00.000Z' }))
    );
    expect(latest.messages).toEqual([]);
    expect(latest.access.canRead).toBe(false);

    // Let in again -> lower seqs come back!
    phase = 'admitted2';
    view.rerender(
      wrap(makeMeeting('admitted', { updatedAt: '2036-06-15T10:03:00.000Z' }))
    );
    await waitFor(() => expect(latest.messages.map((m) => m.seq)).toEqual([1, 2, 4]));

    // 404 on resync catch-up -> empties log, refreshes detail, and stops asking until detail changes.
    phase = 'not_found';
    await act(async () => {
      ws.emitResync();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(latest.status).toBe('error'));
    expect(latest.messages).toEqual([]);
    expect(invalidations).toContainEqual([...meetingKeys.detail(0, MEETING_ID)]);

    const countAt404 = requests.length;
    await act(async () => {
      ws.emitResync();
      ws.emitFrame({ type: 'ready' });
      latest.loadOlder();
      await Promise.resolve();
    });
    expect(requests).toHaveLength(countAt404);

    // Detail updates -> recovers from 404 and reloads.
    phase = 'recovered';
    view.rerender(
      wrap(makeMeeting('admitted', { updatedAt: '2036-06-15T10:04:00.000Z' }))
    );
    await waitFor(() => expect(latest.status).toBe('ready'));
    expect(latest.messages.map((m) => m.seq)).toEqual([1]);
  });

  it('loads older pages on demand and drops everything on session epoch change', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    let failOlder = true;

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
          return { data: [makeMsg(3), makeMsg(4)], nextCursor: 'cur-older' } as T;
        }
        if (req.path === `/v1/meetings/${MEETING_ID}/messages?cursor=cur-older&limit=100`) {
          if (failOlder) {
            throw new ApiError({ status: 500, code: 'internal', message: 'err' });
          }
          return { data: [makeMsg(1), makeMsg(2)], nextCursor: null } as T;
        }
        throw new Error(`unexpected ${req.path}`);
      },
    };
    const runtime = {
      ws,
      router: { auth: transport, forFeature: () => transport, external: async () => new Response() },
      setActingUser: () => {},
      resetDemo: () => {},
    } as unknown as RuntimeHandle;

    let latest!: MeetingChat;
    let bumpUser!: (id: string) => void;
    function Probe({ meeting }: { meeting: MeetingDetail }) {
      const actions = useRuntimeActions();
      bumpUser = actions.setActingUser;
      latest = useMeetingChat(meeting, SELF_ID);
      return null;
    }

    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <Probe meeting={makeMeeting('admitted')} />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    await waitFor(() => expect(latest.status).toBe('ready'));
    expect(latest.hasOlder).toBe(true);

    // Older failure sets olderFailed, retry succeeds and prepends.
    await act(async () => {
      latest.loadOlder();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.olderFailed).toBe(true);
    expect(latest.isLoadingOlder).toBe(false);

    failOlder = false;
    await act(async () => {
      latest.loadOlder();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.olderFailed).toBe(false);
    expect(latest.hasOlder).toBe(false);
    expect(latest.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);

    // Switching persona bumps epoch -> resets state and loads for the new epoch.
    await act(async () => {
      bumpUser('u-other');
    });
    await waitFor(() => expect(latest.messages.map((m) => m.seq)).toEqual([3, 4]));
  });

  it('accepts a frame before detail reflects admission and drops lost sessions on remount', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const ws = createFakeWs();
    let loadCount = 0;

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
          loadCount += 1;
          if (loadCount === 1) {
            return { data: [makeMsg(1, 1)], nextCursor: null } as T;
          }
          // On return to the page, session 2 was lost.
          return { data: [makeMsg(1, 1)], nextCursor: null } as T;
        }
        throw new Error(`unexpected ${req.path}`);
      },
    };
    const runtime = {
      ws,
      router: { auth: transport, forFeature: () => transport, external: async () => new Response() },
      setActingUser: () => {},
      resetDemo: () => {},
    } as unknown as RuntimeHandle;

    let latest!: MeetingChat;
    function Probe({ meeting }: { meeting: MeetingDetail }) {
      latest = useMeetingChat(meeting, SELF_ID);
      return null;
    }

    const wrap = (meeting: MeetingDetail) => (
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <Probe meeting={meeting} />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    const view = render(wrap(makeMeeting('waiting')));
    await waitFor(() => expect(latest.status).toBe('ready'));

    // Host admits the user and sends a message before the detail refetch arrives.
    const msg2 = makeMsg(2, 2, 'just admitted');
    await act(async () => {
      ws.emitFrame({
        type: 'event',
        event: {
          id: 'ev-2',
          type: 'meeting.message_created',
          occurredAt: msg2.createdAt,
          tenantId: 'org-1',
          data: { meetingId: MEETING_ID, message: msg2 },
        },
      });
    });
    expect(latest.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(latest.lastLive?.message.id).toBe(msg2.id);

    // Unmount and come straight back -> reloads newest page and drops seq 2.
    view.unmount();
    render(wrap(makeMeeting('admitted')));
    await waitFor(() => expect(loadCount).toBe(2));
    await waitFor(() => expect(latest.status).toBe('ready'));
    expect(latest.messages.map((m) => m.seq)).toEqual([1]);
  });

  it('loads once when the router returns a fresh transport wrapper on every call', async () => {
    // The real TransportRouter.forFeature builds a new delegating object per call and routes per
    // request. The hook must not rebuild its sync engine (and reload) just because the wrapper
    // identity changed between renders.
    const qc = new QueryClient();
    const ws = createFakeWs();
    const requests: TransportRequest[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        requests.push(req);
        return { data: [makeMsg(1)], nextCursor: null } as T;
      },
    };
    const runtime = {
      ws,
      router: {
        auth: transport,
        forFeature: () => ({
          request: <T,>(req: TransportRequest): Promise<T> => transport.request<T>(req),
        }),
        external: async () => new Response(),
      },
      setActingUser: () => {},
      resetDemo: () => {},
    } as unknown as RuntimeHandle;

    let latest!: MeetingChat;
    function Probe({ meeting }: { meeting: MeetingDetail }) {
      latest = useMeetingChat(meeting, SELF_ID);
      return null;
    }
    const meeting = makeMeeting('admitted');
    const wrap = (m: MeetingDetail) => (
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <Probe meeting={m} />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    const view = render(wrap(meeting));
    await waitFor(() => expect(latest.status).toBe('ready'));
    expect(latest.messages.map((m) => m.seq)).toEqual([1]);
    expect(requests).toHaveLength(1);

    view.rerender(wrap(meeting));
    view.rerender(wrap(meeting));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(requests).toHaveLength(1);
  });

  it('drops unsent rows and draft on 404 so the panel list shows its error state', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const post = deferred<MeetingMessage>();
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'GET') {
          return { data: [makeMsg(1)], nextCursor: null } as T;
        }
        if (req.method === 'POST') return post.promise as T;
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };
    const runtime = {
      ws,
      router: { auth: transport, forFeature: () => transport, external: async () => new Response() },
      setActingUser: () => {},
      resetDemo: () => {},
    } as unknown as RuntimeHandle;

    const getUserById = (id: string): UserProfile =>
      ({
        id,
        name: id,
        initials: 'U',
        role: 'Member',
        avatarColor: '#888888',
        status: 'available',
      }) as unknown as UserProfile;

    let latest!: MeetingChat;
    function PanelProbe({ meeting }: { meeting: MeetingDetail }) {
      latest = useMeetingChat(meeting, SELF_ID);
      return (
        <MeetingChatPanel
          meeting={meeting}
          chat={latest}
          currentUserId={SELF_ID}
          getUserById={getUserById}
          showToast={() => {}}
        />
      );
    }

    const meeting = makeMeeting('admitted');
    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <PanelProbe meeting={meeting} />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    await waitFor(() => expect(latest.status).toBe('ready'));
    const draftKey = meetingDraftKey(SELF_ID, MEETING_ID);

    act(() => {
      setDraftText(draftKey, 'draft before post 404');
      latest.send('unsent before 404');
    });
    expect(screen.getByText('unsent before 404')).toBeTruthy();

    await act(async () => {
      post.reject(new ApiError({ status: 404, code: 'not_found', message: 'gone' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByText('Could not load messages.')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expectAbsent(screen.queryByText('unsent before 404'));
    expect(getDraftSnapshot(draftKey).text).toBe('');
  });

  it('softly verifies on session change and non-live admission change, and drops stale log on remount when session differs', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const ws = createFakeWs();
    const verifyDeferred = deferred<MeetingMessagePage>();
    let phase: 'initial' | 'ended' | 'restarted' = 'initial';

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'GET' && !req.path.includes('cursor=') && !req.path.includes('afterSeq=')) {
          if (phase === 'initial') {
            return { data: [makeMsg(1, 1), makeMsg(2, 1)], nextCursor: null } as T;
          }
          return verifyDeferred.promise as T;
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
    function Probe({ meeting }: { meeting: MeetingDetail }) {
      latest = useMeetingChat(meeting, SELF_ID);
      return null;
    }

    const wrap = (meeting: MeetingDetail) => (
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <Probe meeting={meeting} />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    const view = render(wrap(makeMeeting('admitted', { status: 'live', startedAt: '2036-06-15T10:00:00.000Z' })));
    await waitFor(() => expect(latest.status).toBe('ready'));
    expect(latest.messages.map((m) => m.seq)).toEqual([1, 2]);

    // Normal end -> status stays ready and old messages stay on screen while verifying.
    phase = 'ended';
    view.rerender(
      wrap(
        makeMeeting('admitted', {
          status: 'ended',
          endedAt: '2036-06-15T10:30:00.000Z',
          updatedAt: '2036-06-15T10:30:00.000Z',
        })
      )
    );
    expect(latest.status).toBe('ready');
    expect(latest.messages.map((m) => m.seq)).toEqual([1, 2]);

    await act(async () => {
      verifyDeferred.resolve({ data: [makeMsg(1, 1), makeMsg(2, 1)], nextCursor: null });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.status).toBe('ready');
    expect(latest.messages.map((m) => m.seq)).toEqual([1, 2]);

    // Unmount and remount in a different session -> confirmed messages are dropped BEFORE load resolves!
    view.unmount();
    phase = 'restarted';
    const remountLoad = deferred<MeetingMessagePage>();
    transport.request = async <T,>(): Promise<T> => remountLoad.promise as T;

    render(
      wrap(
        makeMeeting('admitted', {
          status: 'live',
          startedAt: '2036-06-15T11:00:00.000Z',
          updatedAt: '2036-06-15T11:00:00.000Z',
        })
      )
    );
    expect(latest.messages).toEqual([]);
    expect(latest.status).toBe('loading');
    await act(async () => {
      remountLoad.resolve({ data: [makeMsg(1, 1), makeMsg(5, 2)], nextCursor: null });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.messages.map((m) => m.seq)).toEqual([1, 5]);
  });
});
