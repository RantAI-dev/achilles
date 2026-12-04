import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { Toaster } from 'sonner';
import { AccessProvider } from '../../../api/AccessProvider';
import { ApiError } from '../../../api/errors';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import type { Transport, TransportRequest } from '../../../api/http';
import { chatKeys } from '../../../api/queries/chatKeys';
import type { WsState, WsTransport } from '../../../api/ws';
import type { Conversation, Message } from '../../../api/clients/chat';
import { resetAllStores } from '../../../store/resetRegistry';
import { chatNav, useChatNav } from '../state/chatNav';
import { createChatSync } from '../state/chatSync';
import { EMPTY_LOG, mergeLatest, type MessageLog } from '../state/messageLog';
import {
  patchMessageInCaches,
  patchReactionSetInCaches,
  pinsQueryKey,
  threadQueryKey,
  type PinsLog,
  type ThreadLog,
} from '../state/threadLog';
import { ChatSyncProvider } from '../state/useChat';
import {
  useJumpToMessage,
  useMessageActions,
  usePins,
  useThread,
} from '../state/useMessageActions';

const EPOCH = 0;

function makeMsg(seq: number, over: Partial<Message> = {}): Message {
  return {
    id: `m-${seq}`,
    conversationId: 'c1',
    seq,
    senderId: 'u-1',
    kind: 'text',
    body: `body-${seq}`,
    attachments: [],
    createdAt: `2026-12-04T10:${String(seq).padStart(2, '0')}:00.000Z`,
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

function makeConv(id: string, lastSeq = 1): Conversation {
  return {
    id,
    kind: 'channel',
    name: id,
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 2,
    lastSeq,
    lastReadSeq: lastSeq,
    unreadCount: 0,
    lastMessageAt: '2026-12-04T10:00:00.000Z',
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

function makeRuntime(handler: (req: TransportRequest) => Promise<unknown> | unknown): {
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

describe('chatNav thread & pins state', () => {
  it('clears openThreadRootId and pinsOpen when switching or closing conversations', () => {
    function Probe() {
      const nav = useChatNav();
      return (
        <div>
          <span data-testid="conv">{nav.activeConversationId ?? 'none'}</span>
          <span data-testid="thread">{nav.openThreadRootId ?? 'none'}</span>
          <span data-testid="pins">{String(nav.pinsOpen)}</span>
        </div>
      );
    }
    render(<Probe />);
    act(() => {
      chatNav.setActiveConversationId('c1');
      chatNav.setOpenThread('r1');
      chatNav.setPinsOpen(true);
    });
    expect(screen.getByTestId('thread').textContent).toBe('r1');
    expect(screen.getByTestId('pins').textContent).toBe('true');

    act(() => chatNav.setActiveConversationId('c2'));
    expect(screen.getByTestId('conv').textContent).toBe('c2');
    expect(screen.getByTestId('thread').textContent).toBe('none');
    expect(screen.getByTestId('pins').textContent).toBe('false');

    act(() => {
      chatNav.setOpenThread('r2');
      chatNav.setPinsOpen(true);
      chatNav.setActiveConversationId(null);
    });
    expect(screen.getByTestId('conv').textContent).toBe('none');
    expect(screen.getByTestId('thread').textContent).toBe('none');
    expect(screen.getByTestId('pins').textContent).toBe('false');
  });
});

describe('chatSync W2-1 PR2 resync, events, and reply backfill', () => {
  it('applies message.updated by rev, keeps the log loaded for older ids, and executes planResync on ready', async () => {
    const qc = new QueryClient();
    const ws = fakeWs();
    let revOnServer = 1;
    let pinsRefetched = 0;
    let threadRefetched = 0;

    const { transport } = makeRuntime((req) => {
      if (req.path.startsWith('/v1/conversations?')) {
        return { data: [makeConv('c1', 2), makeConv('c2', 1)], nextCursor: null };
      }
      if (req.path === '/v1/conversations/c1/messages?limit=50') {
        return {
          data: [makeMsg(1, { rev: revOnServer }), makeMsg(2, { threadRootId: 'm-1' })],
          nextCursor: null,
        };
      }
      if (req.path === '/v1/conversations/c2/messages?limit=50') {
        return { data: [makeMsg(1, { conversationId: 'c2' })], nextCursor: null };
      }
      if (req.path.startsWith('/v1/conversations/c1/messages/m-1/replies')) {
        threadRefetched += 1;
        return { data: [makeMsg(2, { threadRootId: 'm-1' })], nextCursor: null };
      }
      if (req.path.startsWith('/v1/conversations/c1/pins')) {
        pinsRefetched += 1;
        return { data: [], nextCursor: null };
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: 'u-1',
    });
    sync.start();
    await sync.loadConversations();
    await sync.loadLatest('c1');
    await sync.loadLatest('c2');

    // Open thread + pins in c1 and seed thread/pins caches.
    chatNav.setActiveConversationId('c1');
    chatNav.setOpenThread('m-1');
    chatNav.setPinsOpen(true);
    qc.setQueryData<ThreadLog>(threadQueryKey(EPOCH, 'c1', 'm-1'), {
      rootId: 'm-1',
      replies: [makeMsg(2, { threadRootId: 'm-1' })],
      olderCursor: null,
      hasOlder: false,
      loaded: true,
    });
    qc.setQueryData<PinsLog>(pinsQueryKey(EPOCH, 'c1'), {
      pins: [],
      nextCursor: null,
      loaded: true,
    });

    // Live message.updated updates loaded message and appends new reply to loaded thread.
    ws.emitFrame({
      type: 'event',
      event: {
        id: 'e1',
        type: 'message.updated',
        data: { conversationId: 'c1', message: makeMsg(1, { rev: 2, replyCount: 1 }) },
      },
    });
    expect(qc.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'))?.messages[0].rev).toBe(2);

    // message.updated for an id older than the loaded window leaves c2 loaded, so later
    // message.created events still land (the page that loads the old id carries its state).
    ws.emitFrame({
      type: 'event',
      event: {
        id: 'e2',
        type: 'message.updated',
        data: { conversationId: 'c2', message: makeMsg(0, { id: 'm-old', conversationId: 'c2', rev: 1 }) },
      },
    });
    expect(qc.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c2'))?.loaded).toBe(true);
    ws.emitFrame({
      type: 'event',
      event: {
        id: 'e3',
        type: 'message.created',
        data: { conversationId: 'c2', message: makeMsg(2, { conversationId: 'c2' }) },
      },
    });
    expect(qc.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c2'))?.messages.map((m) => m.seq)).toEqual([1, 2]);

    // Reload c2, then reconnect via ready: c1 refetches via mergeRefresh (keeping rev 2 > server rev 1), c2 unloads.
    await sync.loadLatest('c2');
    expect(qc.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c2'))?.loaded).toBe(true);
    revOnServer = 1;
    ws.emitFrame({ type: 'ready', userId: 'u-1', orgId: 'org-1' });
    await sync.idle();

    expect(qc.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'))?.messages[0].rev).toBe(2);
    expect(qc.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c2'))?.loaded).toBe(false);
    expect(pinsRefetched).toBe(0); // invalidateQueries only refetches active observers
    expect(threadRefetched).toBe(0);
    sync.stop();
  });

  it('backfills up to 3 older pages when replies leave fewer than 20 visible roots', async () => {
    const qc = new QueryClient();
    const ws = fakeWs();
    const { transport, requests } = makeRuntime((req) => {
      if (req.path === '/v1/conversations/c1/messages?limit=50') {
        return { data: [makeMsg(10, { threadRootId: 'm-1' })], nextCursor: 'cur-1' };
      }
      if (req.path === '/v1/conversations/c1/messages?cursor=cur-1&limit=50') {
        return { data: [makeMsg(8), makeMsg(9)], nextCursor: 'cur-2' };
      }
      if (req.path === '/v1/conversations/c1/messages?cursor=cur-2&limit=50') {
        return { data: [makeMsg(6), makeMsg(7)], nextCursor: 'cur-3' };
      }
      if (req.path === '/v1/conversations/c1/messages?cursor=cur-3&limit=50') {
        return { data: [makeMsg(4), makeMsg(5)], nextCursor: 'cur-4' };
      }
      throw new Error(`unexpected ${req.path}`);
    });

    const sync = createChatSync({ transport, ws, queryClient: qc, epoch: EPOCH, selfUserId: 'u-1' });
    const log = await sync.loadLatest('c1');
    expect(log.messages.map((m) => m.seq)).toEqual([4, 5, 6, 7, 8, 9, 10]);
    expect(requests.filter((r) => r.path.includes('/messages'))).toHaveLength(4);
  });
});

describe('useMessageActions, useThread, usePins, useJumpToMessage hooks', () => {
  it('patches reactions and pins by rev, surfaces errors via toast, paginates thread/pins, and jumps to messages', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = makeMsg(1, { replyCount: 1 });
    const r1 = makeMsg(2, { threadRootId: root.id });
    const r2 = makeMsg(3, { threadRootId: root.id });
    const oldMsg = makeMsg(99, { body: 'old pinned' });
    let failPin = false;

    const { runtime, requests } = makeRuntime((req) => {
      if (req.path.startsWith('/v1/conversations?')) return { data: [makeConv('c1', 3)], nextCursor: null };
      if (req.method === 'PUT' && req.path === `/v1/conversations/c1/messages/${root.id}/reactions/${encodeURIComponent('👍')}`) {
        return { messageId: root.id, reactions: [{ emoji: '👍', count: 1, userIds: ['u-1'] }], rev: 1 };
      }
      if (req.method === 'DELETE' && req.path === `/v1/conversations/c1/messages/${root.id}/reactions/${encodeURIComponent('👍')}`) {
        return { messageId: root.id, reactions: [], rev: 2 };
      }
      if (req.method === 'PUT' && req.path === `/v1/conversations/c1/messages/${root.id}/pin`) {
        if (failPin) {
          throw new ApiError({ status: 403, code: 'permission_denied', message: 'Guests cannot pin.' });
        }
        return makeMsg(1, { rev: 3, pinnedAt: '2026-12-04T11:00:00.000Z', pinnedBy: 'u-1' });
      }
      if (req.method === 'DELETE' && req.path === `/v1/conversations/c1/messages/${root.id}/pin`) {
        return makeMsg(1, { rev: 4, pinnedAt: null, pinnedBy: null });
      }
      if (req.method === 'GET' && req.path.startsWith(`/v1/conversations/c1/messages/${root.id}/replies`)) {
        if (req.path.includes('cursor=t-cur')) {
          return { data: [r1], nextCursor: null };
        }
        return { data: [r2], nextCursor: 't-cur' };
      }
      if (req.method === 'POST' && req.path === '/v1/conversations/c1/messages') {
        return makeMsg(4, { threadRootId: root.id, body: 'new reply' });
      }
      if (req.method === 'GET' && req.path.startsWith('/v1/conversations/c1/pins')) {
        if (req.path.includes('cursor=p-cur')) {
          return { data: [oldMsg], nextCursor: null };
        }
        return { data: [root], nextCursor: 'p-cur' };
      }
      if (req.method === 'GET' && req.path === `/v1/conversations/c1/messages/${oldMsg.id}`) {
        return oldMsg;
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    qc.setQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'), mergeLatest(EMPTY_LOG, [root], null));

    let actions!: ReturnType<typeof useMessageActions>;
    let thread!: ReturnType<typeof useThread>;
    let pins!: ReturnType<typeof usePins>;
    let jump!: ReturnType<typeof useJumpToMessage>;

    function Probe() {
      actions = useMessageActions('c1');
      thread = useThread('c1', root.id);
      pins = usePins('c1', true);
      jump = useJumpToMessage('c1');
      return (
        <div>
          <span data-testid="root-rev">{thread.root?.rev ?? -1}</span>
          <span data-testid="replies">{thread.replies.map((m) => m.seq).join(',')}</span>
          <span data-testid="pins">{pins.pins.map((m) => m.id).join(',')}</span>
        </div>
      );
    }

    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <ChatSyncProvider selfUserId="u-1">
              <Toaster />
              <Probe />
            </ChatSyncProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('replies').textContent).toBe('3');
      expect(screen.getByTestId('pins').textContent).toBe('m-1');
    });

    await act(async () => {
      await actions.react(root.id, '👍');
    });
    await waitFor(() => {
      expect(screen.getByTestId('root-rev').textContent).toBe('1');
    });

    await act(async () => {
      await actions.unreact(root.id, '👍');
      await actions.pin(root.id);
    });
    await waitFor(() => {
      expect(screen.getByTestId('root-rev').textContent).toBe('3');
    });

    failPin = true;
    await act(async () => {
      await actions.pin(root.id);
    });
    expect(await screen.findByText('Guests cannot pin.')).toBeTruthy();

    await act(async () => {
      await actions.unpin(root.id);
    });
    await waitFor(() => {
      expect(screen.getByTestId('root-rev').textContent).toBe('4');
      expect(screen.getByTestId('pins').textContent).toBe('');
    });

    act(() => thread.loadOlder());
    await waitFor(() => {
      expect(screen.getByTestId('replies').textContent).toBe('2,3');
    });

    await act(async () => {
      await thread.send('new reply');
    });
    await waitFor(() => {
      expect(screen.getByTestId('replies').textContent).toBe('2,3,4');
    });

    act(() => pins.loadMore());
    await waitFor(() => {
      expect(screen.getByTestId('pins').textContent).toBe('m-99');
    });

    const cachedJump = await jump(root.id);
    expect(cachedJump?.rev).toBe(4);
    const fetchedJump = await jump(oldMsg.id);
    expect(fetchedJump?.body).toBe('old pinned');
    expect(requests.some((r) => r.path === `/v1/conversations/c1/messages/${oldMsg.id}`)).toBe(true);
  });
});

describe('cache patches keep revisions they have not seen', () => {
  it('a reaction response past a missed revision leaves rev so the missed event still applies', () => {
    const qc = new QueryClient();
    const log: MessageLog = mergeLatest(EMPTY_LOG, [makeMsg(1, { rev: 3 })], null);
    qc.setQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'), log);
    const reactions = [{ emoji: '👍', count: 1, userIds: ['u-1'] }];

    // rev 4 (a pin by someone else) has not arrived yet; the reaction response is rev 5.
    patchReactionSetInCaches(qc, EPOCH, 'c1', { messageId: 'm-1', reactions, rev: 5 });
    const afterReact = qc.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'))?.messages[0];
    expect(afterReact).toMatchObject({ rev: 3, reactions });

    patchMessageInCaches(qc, EPOCH, 'c1', makeMsg(1, { rev: 4, pinnedAt: '2026-12-04T11:00:00.000Z', pinnedBy: 'u-2' }));
    expect(qc.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'))?.messages[0]).toMatchObject({ rev: 4, pinnedBy: 'u-2' });

    // With no gap the response takes the rev.
    patchReactionSetInCaches(qc, EPOCH, 'c1', { messageId: 'm-1', reactions, rev: 5 });
    expect(qc.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'))?.messages[0]).toMatchObject({ rev: 5, pinnedBy: 'u-2', reactions });
  });

  it('a late unpin does not remove a message pinned again at a newer rev', () => {
    const qc = new QueryClient();
    const repinned = makeMsg(1, { rev: 6, pinnedAt: '2026-12-04T11:00:00.000Z', pinnedBy: 'u-2' });
    qc.setQueryData<PinsLog>(pinsQueryKey(EPOCH, 'c1'), { pins: [repinned], nextCursor: null, loaded: true });
    patchMessageInCaches(qc, EPOCH, 'c1', makeMsg(1, { rev: 5 }));
    expect(qc.getQueryData<PinsLog>(pinsQueryKey(EPOCH, 'c1'))?.pins.map((m) => m.rev)).toEqual([6]);
    patchMessageInCaches(qc, EPOCH, 'c1', makeMsg(1, { rev: 7 }));
    expect(qc.getQueryData<PinsLog>(pinsQueryKey(EPOCH, 'c1'))?.pins).toEqual([]);
  });
});
