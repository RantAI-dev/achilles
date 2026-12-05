import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider, useRuntimeActions, type RuntimeHandle } from '../../../api/RuntimeProvider';
import type { FetchLike, Transport, TransportRequest } from '../../../api/http';
import type { WsState, WsTransport } from '../../../api/ws';
import { resetAllStores } from '../../../store/resetRegistry';
import { useUiStore } from '../../../store/uiStore';
import { chatNav, useChatNav } from '../state/chatNav';
import {
  ChatSyncProvider,
  useAddMembers,
  useAttachmentDownload,
  useChatActions,
  useChatPeerIds,
  useConversations,
  useCreateChannel,
  useMembers,
  useMessageLog,
  useOpenDm,
  useUploadAttachment,
} from '../state/useChat';

function fakeWs() {
  let state: WsState = 'idle';
  let connects = 0;
  let disconnects = 0;
  const frameHandlers = new Set<(frame: unknown) => void>();
  const ws: WsTransport = {
    connect() {
      connects += 1;
      state = 'open';
    },
    disconnect() {
      disconnects += 1;
      state = 'closed';
    },
    send() {},
    onFrame(handler) {
      frameHandlers.add(handler);
      return () => frameHandlers.delete(handler);
    },
    onResync() {
      return () => {};
    },
    state() {
      return state;
    },
  };
  return {
    ws,
    counts: () => ({ connects, disconnects }),
    emitFrame: (frame: unknown) => {
      for (const handler of [...frameHandlers]) handler(frame);
    },
  };
}

function makeRuntime(
  handler: (req: TransportRequest) => Promise<unknown> | unknown,
  externalHandler?: FetchLike,
  ws?: WsTransport
): { runtime: RuntimeHandle; requests: TransportRequest[] } {
  const requests: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      return (await handler(req)) as T;
    },
  };
  const runtime: RuntimeHandle = {
    router: {
      auth: transport,
      forFeature: () => transport,
      external: () =>
        externalHandler ?? (async () => new Response(new Blob(['ok']), { status: 200 })),
    },
    ws,
    setActingUser() {},
    resetDemo() {},
  };
  return { runtime, requests };
}

afterEach(() => {
  cleanup();
  resetAllStores();
});

describe('chatNav external store', () => {
  it('updates active conversation and dialogs and resets via registerStoreReset', () => {
    function Probe() {
      const nav = useChatNav();
      return (
        <div>
          <span data-testid="active">{nav.activeConversationId ?? 'none'}</span>
          <span data-testid="dialog">{nav.dialog ? JSON.stringify(nav.dialog) : 'none'}</span>
        </div>
      );
    }
    render(<Probe />);
    expect(screen.getByTestId('active').textContent).toBe('none');

    act(() => {
      chatNav.setActiveConversationId('c-1');
      chatNav.openGroupDialog(['u-2', 'u-3']);
    });
    expect(screen.getByTestId('active').textContent).toBe('c-1');
    expect(screen.getByTestId('dialog').textContent).toBe(
      JSON.stringify({ kind: 'group', preselectedUserIds: ['u-2', 'u-3'] })
    );

    act(() => chatNav.openDmDialog());
    expect(screen.getByTestId('dialog').textContent).toBe(JSON.stringify({ kind: 'dm' }));

    act(() => chatNav.openMembersDialog());
    expect(screen.getByTestId('dialog').textContent).toBe(JSON.stringify({ kind: 'members' }));

    act(() => chatNav.closeDialog());
    expect(screen.getByTestId('dialog').textContent).toBe('none');

    act(() => {
      chatNav.setActiveConversationId('c-2');
      chatNav.openDmDialog();
      resetAllStores();
    });
    expect(screen.getByTestId('active').textContent).toBe('none');
    expect(screen.getByTestId('dialog').textContent).toBe('none');
  });
});

describe('ChatSyncProvider & hooks', () => {
  it('connects ws only when chat is accessible, reconnects on epoch bump, and disconnects on unmount', () => {
    const { ws, counts } = fakeWs();
    const { runtime } = makeRuntime(() => ({ data: [], nextCursor: null }), undefined, ws);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    function Controls() {
      const { setActingUser } = useRuntimeActions();
      return (
        <button type="button" onClick={() => setActingUser('u-2')}>
          switch
        </button>
      );
    }

    // Hidden chat: no connect.
    const hiddenView = render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={[]} migrated={['chat']}>
            <ChatSyncProvider selfUserId="u-1">
              <Controls />
            </ChatSyncProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    expect(counts()).toEqual({ connects: 0, disconnects: 0 });
    hiddenView.unmount();

    // Accessible chat: connect on mount, disconnect+connect on epoch bump, disconnect on unmount.
    const liveView = render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider
            config={{ mode: 'api', hybrid: false }}
            capabilities={['chat']}
            migrated={['chat']}
          >
            <ChatSyncProvider selfUserId="u-1">
              <Controls />
            </ChatSyncProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    expect(counts()).toEqual({ connects: 1, disconnects: 0 });

    act(() => {
      screen.getByRole('button', { name: 'switch' }).click();
    });
    expect(counts()).toEqual({ connects: 2, disconnects: 1 });

    liveView.unmount();
    expect(counts()).toEqual({ connects: 2, disconnects: 2 });
  });

  it('counts an arriving message as unread unless the Chat module is open and the tab is visible', async () => {
    const { ws, emitFrame } = fakeWs();
    const AT = '2026-12-04T08:30:00.000Z';
    const conv = {
      id: 'c1',
      kind: 'channel',
      name: 'General',
      description: '',
      peer: null,
      hasExternalGuests: false,
      memberCount: 2,
      lastSeq: 0,
      lastReadSeq: 0,
      unreadCount: 0,
      lastMessageAt: AT,
      lastMessage: null,
      createdAt: AT,
      updatedAt: AT,
    };
    const { runtime } = makeRuntime(
      (req) => {
        if (req.path.startsWith('/v1/conversations?')) return { data: [conv], nextCursor: null };
        if (req.path.startsWith('/v1/conversations/c1/messages')) return { data: [], nextCursor: null };
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
      undefined,
      ws
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Probe() {
      const convs = useConversations();
      const unread = (convs.data ?? []).find((c) => c.id === 'c1')?.unreadCount ?? -1;
      return <span data-testid="unread">{unread}</span>;
    }
    const view = render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <ChatSyncProvider selfUserId="u-1">
              <Probe />
            </ChatSyncProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('unread').textContent).toBe('0');
    });
    act(() => chatNav.setActiveConversationId('c1'));

    const makeMsg = (seq: number, id: string) => ({
      id,
      conversationId: 'c1',
      seq,
      senderId: 'u-2',
      kind: 'text',
      body: `m${seq}`,
      attachments: [],
      createdAt: `2026-12-04T08:31:${String(seq).padStart(2, '0')}.000Z`,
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
    });
    const emit = async (seq: number, id: string) => {
      await act(async () => {
        emitFrame({
          type: 'event',
          event: { id, type: 'message.created', data: { conversationId: 'c1', message: makeMsg(seq, id) } },
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };

    // Home is the active module (happy-dom route '/'), so the message counts as unread.
    await emit(1, 'e1');
    expect(screen.getByTestId('unread').textContent).toBe('1');

    // Chat open and tab visible: the message does not count as unread.
    act(() => useUiStore.setState({ activeModule: 'chat' }));
    await emit(2, 'e2');
    expect(screen.getByTestId('unread').textContent).toBe('1');

    // Hidden tab while Chat is open: it counts as unread again.
    // happy-dom defines visibilityState on the prototype; shadow it with an own property and drop it after.
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await emit(3, 'e3');
      expect(screen.getByTestId('unread').textContent).toBe('2');

      // Visible again: back to not counting.
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await emit(4, 'e4');
      expect(screen.getByTestId('unread').textContent).toBe('2');
    } finally {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }

    view.unmount();
  });

  it('works with missing ws (noopWs) and resolves dm vs ext_dm, peerIds, upload and download', async () => {
    const AT = '2026-12-04T08:30:00.000Z';
    const createdBlobUrls: string[] = [];
    const revokedUrls: string[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = () => {
      const u = `blob:test-${createdBlobUrls.length + 1}`;
      createdBlobUrls.push(u);
      return u;
    };
    URL.revokeObjectURL = (u: string) => {
      revokedUrls.push(u);
    };

    try {
      const { runtime, requests } = makeRuntime(
        (req) => {
          if (req.path.startsWith('/v1/conversations?')) {
            return {
              data: [
                {
                  id: 'c1',
                  kind: 'channel',
                  name: 'General',
                  description: '',
                  peer: null,
                  hasExternalGuests: false,
                  memberCount: 2,
                  lastSeq: 1,
                  lastReadSeq: 1,
                  unreadCount: 0,
                  lastMessageAt: AT,
                  lastMessage: null,
                  createdAt: AT,
                  updatedAt: AT,
                },
              ],
              nextCursor: null,
            };
          }
          if (req.method === 'GET' && req.path.startsWith('/v1/conversations/c1/members')) {
            return {
              data: [
                { userId: 'u-1', displayName: 'One', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 0 },
                { userId: 'u-2', displayName: 'Two', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 0 },
              ],
              nextCursor: null,
            };
          }
          if (req.path.startsWith('/v1/conversations/c1/messages')) {
            return { data: [], nextCursor: null };
          }
          if (req.path.startsWith('/v1/contacts/external')) {
            return {
              data: [
                {
                  id: 'ec-1',
                  direction: 'outgoing',
                  status: 'accepted',
                  email: 'ext@other.test',
                  contact: {
                    userId: 'u-ext',
                    displayName: 'Ext',
                    email: 'ext@other.test',
                    organizationName: 'Other',
                  },
                  createdAt: AT,
                  updatedAt: AT,
                },
              ],
              nextCursor: null,
            };
          }
          if (req.method === 'POST' && req.path === '/v1/conversations') {
            const body = req.body as { kind: string; name?: string; userId?: string };
            return {
              id: `created-${body.kind}`,
              kind: body.kind,
              name: body.name ?? null,
              description: '',
              peer: body.userId ? { userId: body.userId, displayName: 'Peer' } : null,
              hasExternalGuests: false,
              memberCount: 2,
              lastSeq: 0,
              lastReadSeq: 0,
              unreadCount: 0,
              lastMessageAt: null,
              lastMessage: null,
              createdAt: AT,
              updatedAt: AT,
            };
          }
          if (req.method === 'POST' && req.path === '/v1/conversations/c1/members') {
            return {
              id: 'c1',
              kind: 'channel',
              name: 'General',
              description: '',
              peer: null,
              hasExternalGuests: false,
              memberCount: 3,
              lastSeq: 1,
              lastReadSeq: 1,
              unreadCount: 0,
              lastMessageAt: AT,
              lastMessage: null,
              createdAt: AT,
              updatedAt: AT,
            };
          }
          if (req.method === 'POST' && req.path === '/v1/conversations/c1/leave') {
            return undefined;
          }
          if (req.method === 'POST' && req.path === '/v1/blobs') {
            return {
              blob: { id: 'b-1', filename: 'a.txt', contentType: 'text/plain', sizeBytes: 2, status: 'pending' },
              upload: { method: 'PUT', url: 'https://blobs.example/up/b-1', expiresAt: AT, headers: [] },
            };
          }
          if (req.method === 'POST' && req.path === '/v1/blobs/b-1/complete') {
            return {
              blob: { id: 'b-1', filename: 'a.txt', contentType: 'text/plain', sizeBytes: 2, status: 'ready' },
            };
          }
          if (req.method === 'GET' && req.path === '/v1/conversations/c1/attachments/b-1/download') {
            return {
              blob: { id: 'b-1', filename: 'a.txt', contentType: 'text/plain', sizeBytes: 2, status: 'ready' },
              download: { method: 'GET', url: 'https://blobs.example/dl/b-1', expiresAt: AT },
            };
          }
          throw new Error(`unexpected ${req.method} ${req.path}`);
        },
        async (url, init) => {
          if (url === 'https://blobs.example/up/b-1' && init?.method === 'PUT') {
            return new Response(null, { status: 200 });
          }
          if (url === 'https://blobs.example/dl/b-1') {
            return new Response('hi', { status: 200 });
          }
          return new Response(null, { status: 404 });
        }
      );

      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      let capturedOpenDm!: ReturnType<typeof useOpenDm>;
      let capturedCreateChannel!: ReturnType<typeof useCreateChannel>;
      let capturedAddMembers!: ReturnType<typeof useAddMembers>;
      let capturedUpload!: ReturnType<typeof useUploadAttachment>;
      let capturedActions!: ReturnType<typeof useChatActions>;

      function Probe() {
        const convs = useConversations();
        const log = useMessageLog('c1');
        const members = useMembers('c1');
        const peerIds = useChatPeerIds();
        const [dlEnabled, setDlEnabled] = useState(true);
        const dl = useAttachmentDownload('c1', 'b-1', { enabled: dlEnabled });
        capturedOpenDm = useOpenDm();
        capturedCreateChannel = useCreateChannel();
        capturedAddMembers = useAddMembers();
        capturedUpload = useUploadAttachment();
        capturedActions = useChatActions();

        return (
          <div>
            <span data-testid="convs">{(convs.data ?? []).map((c) => c.id).join(',')}</span>
            <span data-testid="loaded">{String(log.data?.loadedSeq ?? -1)}</span>
            <span data-testid="members">{(members.data ?? []).map((m) => m.userId).join(',')}</span>
            <span data-testid="peers">{peerIds.join(',')}</span>
            <span data-testid="dl">{dl.data ?? 'none'}</span>
            <button type="button" onClick={() => setDlEnabled(false)}>
              hide-dl
            </button>
          </div>
        );
      }

      const view = render(
        <QueryClientProvider client={qc}>
          <RuntimeProvider runtime={runtime}>
            <AccessProvider
              config={{ mode: 'api', hybrid: false }}
              capabilities={['chat', 'contacts']}
              migrated={['chat', 'contacts']}
            >
              <ChatSyncProvider selfUserId="u-1">
                <Probe />
              </ChatSyncProvider>
            </AccessProvider>
          </RuntimeProvider>
        </QueryClientProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId('convs').textContent).toBe('c1');
        expect(screen.getByTestId('loaded').textContent).toBe('0');
        expect(screen.getByTestId('members').textContent).toBe('u-1,u-2');
        expect(screen.getByTestId('peers').textContent).toBe('u-1,u-2');
        expect(screen.getByTestId('dl').textContent).toBe('blob:test-1');
      });
      expect(capturedActions).toBeTruthy();

      await act(async () => {
        await capturedOpenDm.mutateAsync('u-ext');
        await capturedOpenDm.mutateAsync('u-org');
        await capturedCreateChannel.mutateAsync({ name: 'design' });
        await capturedAddMembers.mutateAsync({ conversationId: 'c1', userIds: ['u-3'] });
        const blob = await capturedUpload.mutateAsync({
          name: 'a.txt',
          type: 'text/plain',
          size: 2,
          arrayBuffer: async () => new TextEncoder().encode('hi').buffer as ArrayBuffer,
        });
        expect(blob.id).toBe('b-1');
      });

      const posts = requests.filter((r) => r.method === 'POST' && r.path === '/v1/conversations');
      expect(posts.map((p) => p.body)).toEqual([
        { kind: 'ext_dm', userId: 'u-ext' },
        { kind: 'dm', userId: 'u-org' },
        { kind: 'channel', name: 'design' },
      ]);

      act(() => chatNav.setActiveConversationId('c1'));
      await act(async () => {
        await capturedActions.leave('c1');
      });
      expect(requests.some((r) => r.method === 'POST' && r.path === '/v1/conversations/c1/leave')).toBe(true);
      expect(chatNav.getSnapshot().activeConversationId).toBeNull();
      // TanStack Query notifies observers on a setTimeout(0) batch, which `await act()` does not
      // wait for, so the list re-renders after act returns. Reading the DOM at once was flaky.
      await waitFor(() => expect(screen.getByTestId('convs').textContent).not.toContain('c1'));

      view.unmount();
      expect(revokedUrls).toEqual(['blob:test-1']);
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});
