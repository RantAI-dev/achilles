import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { expectAbsent } from '../../../test/expectAbsent';
import { AccessProvider } from '../../../api/AccessProvider';
import { sendMessage, type Conversation, type Member, type Message } from '../../../api/clients/chat';
import {
  ackBuzz,
  buzzMessage,
  listBuzzes,
  listPendingBuzzes,
  type Buzz,
  type PendingBuzz,
} from '../../../api/clients/chatBuzz';
import { ApiError } from '../../../api/errors';
import type { Transport, TransportRequest } from '../../../api/http';
import { chatKeys } from '../../../api/queries/chatKeys';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import type { WsState, WsTransport } from '../../../api/ws';
import { resetAllStores } from '../../../store/resetRegistry';
import type { MentionCandidate } from '../mentionBuzzTypes';
import { useRoomBuzz } from '../useRoomBuzz';
import { createChatSync } from '../state/chatSync';
import { EMPTY_LOG, mergeLatest, type MessageLog } from '../state/messageLog';
import { buzzReceiptsQueryKey, pendingBuzzesQueryKey } from '../state/pendingBuzzes';
import {
  useBuzzActions,
  useBuzzReceipts,
  useMentionCandidates,
  usePendingBuzzes,
} from '../state/useBuzz';
import { ChatSyncProvider } from '../state/useChat';

const EPOCH = 0;
const SELF = '0193b2c4-0000-7000-8000-0000000000a1';
const OTHER = '0193b2c4-0000-7000-8000-0000000000b2';
const THIRD = '0193b2c4-0000-7000-8000-0000000000c3';

function makeMsg(seq: number, over: Partial<Message> = {}): Message {
  return {
    id: `0193b2c4-0000-7000-8000-${String(seq).padStart(12, '0')}`,
    conversationId: 'c1',
    seq,
    senderId: SELF,
    kind: 'text',
    body: `m${seq}`,
    attachments: [],
    createdAt: `2026-12-04T10:00:0${seq}.000Z`,
    threadRootId: null,
    replyCount: 0,
    lastReplyAt: null,
    reactions: [],
    pinnedAt: null,
    pinnedBy: null,
    mentionUserIds: [],
    hasMentionAll: false,
    buzzedAt: null,
    rev: 0,
    ...over,
  };
}

function makeConv(id: string): Conversation {
  return {
    id,
    kind: 'channel',
    name: id,
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 2,
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessageAt: null,
    lastMessage: null,
    createdAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:00:00.000Z',
  };
}

function fakeWs(): WsTransport & { emitFrame(f: unknown): void; emitResync(): void } {
  let state: WsState = 'idle';
  const frames = new Set<(f: unknown) => void>();
  const resyncs = new Set<() => void>();
  return {
    connect() {
      state = 'open';
    },
    disconnect() {
      state = 'closed';
    },
    send() {},
    onFrame(h) {
      frames.add(h);
      return () => frames.delete(h);
    },
    onResync(h) {
      resyncs.add(h);
      return () => resyncs.delete(h);
    },
    state() {
      return state;
    },
    emitFrame(f) {
      for (const h of [...frames]) h(f);
    },
    emitResync() {
      for (const h of [...resyncs]) h();
    },
  };
}

function makeRuntime(
  handler: (req: TransportRequest) => Promise<unknown> | unknown,
  ws?: WsTransport
): {
  runtime: RuntimeHandle;
  requests: TransportRequest[];
  transport: Transport;
} {
  const requests: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      return (await handler(req)) as T;
    },
  };
  return {
    requests,
    transport,
    runtime: {
      ws,
      router: {
        auth: transport,
        forFeature: () => transport,
        external: () => async () => new Response(null, { status: 200 }),
      },
      setActingUser() {},
      resetDemo() {},
    },
  };
}

afterEach(() => {
  cleanup();
  resetAllStores();
});

describe('chatBuzz client and sendMessage mentions', () => {
  it('omits mention fields when absent and sends buzz requests to the exact routes', async () => {
    const { transport, requests } = makeRuntime(async () => ({}));
    await sendMessage(transport, 'c1', 'k1', 'plain');
    await sendMessage(transport, 'c1', 'k2', 'empty', [], null, {
      mentionUserIds: [],
      hasMentionAll: false,
    });
    await sendMessage(transport, 'c1', 'k3', 'hi @Other', [], null, {
      mentionUserIds: [OTHER],
      hasMentionAll: true,
    });
    await buzzMessage(transport, 'c1', 'm1', { recipientIds: [OTHER] }, 'bk1');
    await listBuzzes(transport, 'c1', 'm1');
    await ackBuzz(transport, 'c1', 'm1');
    await listPendingBuzzes(transport, { cursor: 'cur+1', limit: 25 });

    expect(requests[0].body).toEqual({ body: 'plain' });
    expect(requests[1].body).toEqual({ body: 'empty' });
    expect(requests[2].body).toEqual({
      body: 'hi @Other',
      mentionUserIds: [OTHER],
      hasMentionAll: true,
    });
    expect(requests[3]).toMatchObject({
      method: 'POST',
      path: '/v1/conversations/c1/messages/m1/buzzes',
      headers: { 'Idempotency-Key': 'bk1' },
      body: { recipientIds: [OTHER] },
    });
    expect(requests[4]).toMatchObject({
      method: 'GET',
      path: '/v1/conversations/c1/messages/m1/buzzes',
    });
    expect(requests[5]).toMatchObject({
      method: 'PUT',
      path: '/v1/conversations/c1/messages/m1/buzzes/ack',
    });
    expect(requests[6]).toMatchObject({
      method: 'GET',
      path: `/v1/buzzes?cursor=${encodeURIComponent('cur+1')}&limit=25`,
    });
  });
});

describe('chatSync mentions retry & buzz WS events', () => {
  it('preserves mentions across send retries and handles buzz events, conversation.left, and ready reload', async () => {
    const qc = new QueryClient();
    const ws = fakeWs();
    let sendAttempts = 0;
    let pendingList: PendingBuzz[] = [
      {
        buzzId: 'b-init',
        conversationId: 'c1',
        messageId: 'm0',
        senderId: OTHER,
        preview: 'initial',
        createdAt: '2026-12-04T09:00:00.000Z',
      },
    ];

    const { transport, requests } = makeRuntime(async (req) => {
      if (req.path.startsWith('/v1/conversations?')) {
        return { data: [makeConv('c1'), makeConv('c2')], nextCursor: null };
      }
      if (req.path.startsWith('/v1/buzzes')) {
        return { data: pendingList, nextCursor: null };
      }
      if (req.path === '/v1/conversations/c1/messages' && req.method === 'POST') {
        sendAttempts += 1;
        if (sendAttempts === 1) {
          throw new ApiError({ status: 503, code: 'unavailable', message: 'busy' });
        }
        return makeMsg(1, {
          body: 'ping @Other',
          mentionUserIds: [OTHER],
          hasMentionAll: false,
        });
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: SELF,
      newKey: () => 'k-retry-mentions',
      retryDelaysMs: [0],
    });
    sync.start();

    // Send fails retryably on first attempt; retry resends the exact same mentions.
    const failed = await sync.send('c1', 'ping @Other', [], null, {
      mentionUserIds: [OTHER],
      hasMentionAll: false,
    });
    // Note: retryDelaysMs: [0] already retried automatically; also test manual retry when retryDelaysMs is empty.
    expect(failed?.mentionUserIds).toEqual([OTHER]);
    const postBodies = requests
      .filter((r) => r.method === 'POST' && r.path === '/v1/conversations/c1/messages')
      .map((r) => r.body);
    expect(postBodies).toEqual([
      { body: 'ping @Other', mentionUserIds: [OTHER] },
      { body: 'ping @Other', mentionUserIds: [OTHER] },
    ]);

    // Ready reloads pending buzzes from route 24.
    ws.emitFrame({ type: 'ready' });
    await sync.idle();
    expect(qc.getQueryData<PendingBuzz[]>(pendingBuzzesQueryKey(EPOCH))).toEqual(pendingList);

    // message.mentioned is ignored cleanly; message.buzzed adds for viewer and ignores non-viewer.
    ws.emitFrame({
      type: 'event',
      event: {
        id: 'e-m',
        type: 'message.mentioned',
        occurredAt: '2026-12-04T10:01:00.000Z',
        data: { conversationId: 'c1', messageId: 'm1', senderId: OTHER, recipientId: SELF, preview: 'x' },
      },
    });
    ws.emitFrame({
      type: 'event',
      event: {
        id: 'e-b1',
        type: 'message.buzzed',
        occurredAt: '2026-12-04T10:02:00.000Z',
        data: {
          conversationId: 'c2',
          messageId: 'm2',
          senderId: OTHER,
          buzzId: 'b-live',
          recipientId: SELF,
          preview: 'urgent',
        },
      },
    });
    ws.emitFrame({
      type: 'event',
      event: {
        id: 'e-b2',
        type: 'message.buzzed',
        occurredAt: '2026-12-04T10:02:00.000Z',
        data: {
          conversationId: 'c2',
          messageId: 'm2',
          senderId: SELF,
          buzzId: 'b-other',
          recipientId: OTHER,
          preview: 'ignore',
        },
      },
    });
    expect(qc.getQueryData<PendingBuzz[]>(pendingBuzzesQueryKey(EPOCH))?.map((b) => b.buzzId)).toEqual([
      'b-live',
      'b-init',
    ]);

    // message.buzz_acknowledged patches receipts cache and removes viewer pending buzz.
    qc.setQueryData<Buzz[]>(buzzReceiptsQueryKey(EPOCH, 'c2', 'm2'), [
      {
        id: 'b-live',
        conversationId: 'c2',
        messageId: 'm2',
        senderId: OTHER,
        isAll: false,
        createdAt: '2026-12-04T10:02:00.000Z',
        recipients: [{ userId: SELF, isRead: true, acknowledgedAt: null }],
      },
    ]);
    ws.emitFrame({
      type: 'event',
      event: {
        id: 'e-ack',
        type: 'message.buzz_acknowledged',
        occurredAt: '2026-12-04T10:03:00.000Z',
        data: {
          conversationId: 'c2',
          messageId: 'm2',
          buzzId: 'b-live',
          userId: SELF,
          acknowledgedAt: '2026-12-04T10:03:00.000Z',
        },
      },
    });
    expect(qc.getQueryData<PendingBuzz[]>(pendingBuzzesQueryKey(EPOCH))?.map((b) => b.buzzId)).toEqual([
      'b-init',
    ]);
    expect(
      qc.getQueryData<Buzz[]>(buzzReceiptsQueryKey(EPOCH, 'c2', 'm2'))?.[0].recipients[0]
        .acknowledgedAt
    ).toBe('2026-12-04T10:03:00.000Z');

    // conversation.left drops pending buzzes for that conversation.
    ws.emitFrame({
      type: 'event',
      event: {
        id: 'e-left',
        type: 'conversation.left',
        occurredAt: '2026-12-04T10:04:00.000Z',
        data: { conversationId: 'c1', reason: 'left' },
      },
    });
    expect(qc.getQueryData<PendingBuzz[]>(pendingBuzzesQueryKey(EPOCH))).toEqual([]);

    // resync reloads pending buzzes.
    pendingList = [
      {
        buzzId: 'b-after-resync',
        conversationId: 'c2',
        messageId: 'm9',
        senderId: OTHER,
        preview: 'resynced',
        createdAt: '2026-12-04T10:05:00.000Z',
      },
    ];
    ws.emitResync();
    await sync.idle();
    expect(qc.getQueryData<PendingBuzz[]>(pendingBuzzesQueryKey(EPOCH))).toEqual(pendingList);

    sync.stop();
  });

  it('manual retry() on a failed pending message resends stored mentions', async () => {
    const qc = new QueryClient();
    const ws = fakeWs();
    let shouldFail = true;
    const { transport, requests } = makeRuntime(async (req) => {
      if (req.path === '/v1/conversations/c1/messages' && req.method === 'POST') {
        if (shouldFail) {
          throw new ApiError({ status: 503, code: 'unavailable', message: 'down' });
        }
        return makeMsg(1, { body: 'hello', hasMentionAll: true });
      }
      return { data: [], nextCursor: null };
    });

    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: SELF,
      newKey: () => 'k-manual',
      retryDelaysMs: [],
    });

    const first = await sync.send('c1', 'hello', [], null, {
      mentionUserIds: [OTHER],
      hasMentionAll: true,
    });
    expect(first).toBeNull();

    shouldFail = false;
    const retried = await sync.retry('c1', 'k-manual');
    expect(retried?.id).toBeTruthy();
    const bodies = requests
      .filter((r) => r.method === 'POST' && r.path === '/v1/conversations/c1/messages')
      .map((r) => r.body);
    expect(bodies).toEqual([
      { body: 'hello', mentionUserIds: [OTHER], hasMentionAll: true },
      { body: 'hello', mentionUserIds: [OTHER], hasMentionAll: true },
    ]);
  });
});

describe('useBuzz hooks', () => {
  it('usePendingBuzzes paginates up to 200 entries once per session and acknowledges; useMentionCandidates filters active non-viewer members', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ws = fakeWs();
    const page1: PendingBuzz[] = Array.from({ length: 100 }, (_, i) => ({
      buzzId: `b-${i}`,
      conversationId: 'c1',
      messageId: `m-${i}`,
      senderId: OTHER,
      preview: `p-${i}`,
      createdAt: '2026-12-04T10:00:00.000Z',
    }));
    const page2: PendingBuzz[] = Array.from({ length: 100 }, (_, i) => ({
      buzzId: `b-${100 + i}`,
      conversationId: 'c1',
      messageId: `m-${100 + i}`,
      senderId: OTHER,
      preview: `p-${100 + i}`,
      createdAt: '2026-12-04T10:00:00.000Z',
    }));
    const page3: PendingBuzz[] = [
      {
        buzzId: 'b-200',
        conversationId: 'c1',
        messageId: 'm-200',
        senderId: OTHER,
        preview: 'extra',
        createdAt: '2026-12-04T10:00:00.000Z',
      },
    ];

    const { runtime, requests } = makeRuntime(async (req) => {
      if (req.path.startsWith('/v1/conversations?')) return { data: [makeConv('c1')], nextCursor: null };
      if (req.path === '/v1/buzzes?limit=100') return { data: page1, nextCursor: 'c2' };
      if (req.path === '/v1/buzzes?cursor=c2&limit=100') {
        return { data: [...page2, ...page3], nextCursor: 'c3' };
      }
      if (req.path === '/v1/conversations/c1/messages/m-0/buzzes/ack') {
        return { messageId: 'm-0', acknowledgedAt: '2026-12-04T10:01:00.000Z' };
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    }, ws);

    qc.setQueryData<Member[]>(chatKeys.members(EPOCH, 'c1'), [
      { userId: SELF, displayName: 'Self User', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 1 },
      { userId: OTHER, displayName: 'Active Peer', isGuest: false, isExternal: true, isActive: true, lastReadSeq: 0 },
      { userId: THIRD, displayName: 'Inactive Peer', isGuest: false, isExternal: false, isActive: false, lastReadSeq: 0 },
    ]);

    let ackFn: ((cid: string, mid: string) => Promise<void>) | null = null;
    function Probe() {
      const { pending, acknowledge } = usePendingBuzzes();
      const candidates = useMentionCandidates('c1');
      ackFn = acknowledge;
      return (
        <div>
          <span data-testid="count">{pending.length}</span>
          <span data-testid="candidates">{JSON.stringify(candidates)}</span>
        </div>
      );
    }

    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <ChatSyncProvider selfUserId={SELF}>
              <Probe />
            </ChatSyncProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('count').textContent).toBe('200');
    });
    expect(requests.some((r) => r.path.includes('cursor=c3'))).toBe(false);
    expect(JSON.parse(screen.getByTestId('candidates').textContent ?? '[]')).toEqual([
      { userId: OTHER, displayName: 'Active Peer', isExternal: true },
    ]);

    await act(async () => {
      await ackFn!('c1', 'm-0');
    });
    await waitFor(() => {
      expect(screen.getByTestId('count').textContent).toBe('199');
    });
  });

  it('useBuzzActions surfaces errors via toast and updates rev on message.updated; useBuzzReceipts fetches only while open', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ws = fakeWs();
    qc.setQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'), mergeLatest(EMPTY_LOG, [makeMsg(1)], null));

    let buzzShouldFail = false;
    const { runtime, requests } = makeRuntime(async (req) => {
      if (req.path.startsWith('/v1/conversations?')) return { data: [makeConv('c1')], nextCursor: null };
      if (req.path.startsWith('/v1/buzzes')) return { data: [], nextCursor: null };
      if (req.path.endsWith('/buzzes') && req.method === 'POST') {
        if (buzzShouldFail) {
          throw new ApiError({ status: 409, code: 'conflict', message: 'A message may be buzzed at most 5 times.' });
        }
        return {
          id: 'bz-1',
          conversationId: 'c1',
          messageId: makeMsg(1).id,
          senderId: SELF,
          isAll: false,
          createdAt: '2026-12-04T10:01:00.000Z',
          recipients: [{ userId: OTHER, isRead: false, acknowledgedAt: null }],
        };
      }
      if (req.path.endsWith('/buzzes') && req.method === 'GET') {
        return {
          data: [
            {
              id: 'bz-1',
              conversationId: 'c1',
              messageId: makeMsg(1).id,
              senderId: SELF,
              isAll: false,
              createdAt: '2026-12-04T10:01:00.000Z',
              recipients: [{ userId: OTHER, isRead: false, acknowledgedAt: null }],
            },
          ],
          nextCursor: null,
        };
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    }, ws);

    let triggerBuzz: (() => Promise<void>) | null = null;
    function Probe({ open }: { open: boolean }) {
      const { buzz } = useBuzzActions('c1');
      const { buzzes, loading } = useBuzzReceipts('c1', makeMsg(1).id, open);
      triggerBuzz = () => buzz(makeMsg(1).id, { recipientIds: [OTHER] });
      return (
        <div>
          <span data-testid="receipts">{buzzes.length}</span>
          <span data-testid="loading">{String(loading)}</span>
        </div>
      );
    }

    const view = render(
      <QueryClientProvider client={qc}>
        <Toaster />
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <ChatSyncProvider selfUserId={SELF}>
              <Probe open={false} />
            </ChatSyncProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    expect(screen.getByTestId('loading').textContent).toBe('false');
    expect(requests.filter((r) => r.method === 'GET' && r.path.endsWith('/buzzes'))).toHaveLength(0);

    await act(async () => {
      await triggerBuzz!();
    });
    ws.emitFrame({
      type: 'event',
      event: {
        id: 'e-upd',
        type: 'message.updated',
        occurredAt: '2026-12-04T10:01:00.000Z',
        data: {
          conversationId: 'c1',
          message: makeMsg(1, { rev: 1, buzzedAt: '2026-12-04T10:01:00.000Z' }),
        },
      },
    });
    expect(qc.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'))?.messages[0].rev).toBe(1);

    // Open receipts popover -> fetches route 22.
    view.rerender(
      <QueryClientProvider client={qc}>
        <Toaster />
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <ChatSyncProvider selfUserId={SELF}>
              <Probe open={true} />
            </ChatSyncProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId('receipts').textContent).toBe('1');
    });

    // Error on buzz surfaces via toast.
    buzzShouldFail = true;
    await act(async () => {
      await triggerBuzz!();
    });
    expect(await screen.findByText('A message may be buzzed at most 5 times.')).toBeTruthy();
  });

  it('keeps the buzz dialog open with the selection when the buzz fails, closing only on success', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ws = fakeWs();
    let buzzShouldFail = true;
    const { runtime } = makeRuntime(async (req) => {
      if (req.path.startsWith('/v1/buzzes')) return { data: [], nextCursor: null };
      if (req.path.endsWith('/buzzes') && req.method === 'POST') {
        if (buzzShouldFail) {
          throw new ApiError({ status: 409, code: 'conflict', message: 'A message may be buzzed at most 5 times.' });
        }
        return {
          id: 'bz-1',
          conversationId: 'c1',
          messageId: makeMsg(1).id,
          senderId: SELF,
          isAll: false,
          createdAt: '2026-12-04T10:01:00.000Z',
          recipients: [{ userId: OTHER, isRead: false, acknowledgedAt: null }],
        };
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    }, ws);

    let openBuzz: (() => void) | null = null;
    function RoomProbe() {
      const room = useRoomBuzz('c1', [{ userId: OTHER, displayName: 'Bob', isExternal: false }]);
      openBuzz = () => room.listProps.onBuzz(makeMsg(1).id);
      return <>{room.dialog}</>;
    }

    render(
      <QueryClientProvider client={qc}>
        <Toaster />
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <ChatSyncProvider selfUserId={SELF}>
              <RoomProbe />
            </ChatSyncProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    await act(async () => {
      openBuzz!();
    });
    expect(screen.getByText('Send Urgent Buzz')).toBeTruthy();

    const user = userEvent.setup();
    // Pick Bob in the member checklist and submit; the buzz fails.
    await user.click(screen.getByRole('radio', { name: /Select members/ }));
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Send Buzz' }));

    // Earlier tests in this file fire the same toast, and sonner keeps them in its store.
    const toasts = await screen.findAllByText('A message may be buzzed at most 5 times.');
    expect(toasts.length).toBeGreaterThan(0);
    // The dialog stays open and keeps the selection so it can be retried.
    expect(screen.getByText('Send Urgent Buzz')).toBeTruthy();
    expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('true');

    buzzShouldFail = false;
    await user.click(screen.getByRole('button', { name: 'Send Buzz' }));
    await waitFor(() => {
      expectAbsent(screen.queryByText('Send Urgent Buzz'));
    });
  });
});
