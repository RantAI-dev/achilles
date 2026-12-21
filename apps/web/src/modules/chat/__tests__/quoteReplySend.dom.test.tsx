import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { useState } from 'react';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Conversation, Message, QuotedMessage } from '../../../api/clients/chat';
import { sendMessage } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import { ApiError } from '../../../api/errors';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { resetAllStores } from '../../../store/resetRegistry';
import { Composer } from '../Composer';
import { MessageBubble } from '../MessageBubble';
import { PendingMessageBubble } from '../PendingMessageBubble';
import { RoomArchivedProvider } from '../ArchivedRoom';
import { chatKeys } from '../../../api/queries/chatKeys';
import { createChatSync, type ChatSync } from '../state/chatSync';
import { EMPTY_LOG, mergeLatest, type MessageLog } from '../state/messageLog';
import { clearReplyAfterSend } from '../state/clearReplyAfterSend';
import { quoteReplyTargetFor, type QuoteReplyTarget } from '../state/quoteReply';
import { ChatSyncProvider, useChatActions, useMessageLog } from '../state/useChat';
import type { WsState, WsTransport } from '../../../api/ws';

const EPOCH = 0;
const AT = '2026-12-04T10:00:00.000Z';

interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

function makeMsg(id: string, seq: number, over: Partial<Message> = {}): Message {
  return {
    id,
    conversationId: 'c1',
    seq,
    senderId: 'u-self',
    kind: 'text',
    body: 'sent body',
    attachments: [],
    createdAt: AT,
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
    quotedMessage: null,
    ...over,
  };
}

function makeConv(): Conversation {
  return {
    id: 'c1',
    kind: 'channel',
    name: 'Room 1',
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
  };
}

function fakeWs(): WsTransport {
  let state: WsState = 'idle';
  return {
    connect() {
      state = 'open';
    },
    disconnect() {
      state = 'closed';
    },
    send() {},
    onFrame() {
      return () => {};
    },
    onResync() {
      return () => {};
    },
    state: () => state,
  };
}

const NAME_OF = (id: string) => (id === 'u-alice' ? 'Alice Chen' : 'Jordan Lee');

afterEach(() => {
  cleanup();
  resetAllStores();
});

describe('sendMessage carries replyToMessageId on the wire', () => {
  it('sets replyToMessageId in the body only when the caller quotes a message', async () => {
    const requests: TransportRequest[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        requests.push(req);
        return makeMsg('m-new', 9) as T;
      },
    };

    await sendMessage(transport, 'c1', 'key-1', 'hello', [], null, undefined, 'm-target');
    await sendMessage(transport, 'c1', 'key-2', 'plain', []);

    expect(requests).toHaveLength(2);
    expect(requests[0].body).toMatchObject({ body: 'hello', replyToMessageId: 'm-target' });
    expect(requests[1].body).toEqual({ body: 'plain' });
    expect(Object.keys(requests[1].body as object)).not.toContain('replyToMessageId');
  });
});

describe('a send through the sync carries the quote and the retry resends it', () => {
  it('resends the same idempotency key and replyToMessageId after a failed attempt', async () => {
    const requests: RecordedRequest[] = [];
    let failuresLeft = 1;
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        requests.push({
          method: req.method,
          path: req.path,
          headers: req.headers as Record<string, string>,
          body: req.body,
        });
        if (req.method === 'POST' && failuresLeft > 0) {
          failuresLeft -= 1;
          throw new ApiError({ status: 500, code: 'internal', message: 'boom' });
        }
        return makeMsg('m-new', 2) as T;
      },
    };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'), mergeLatest(EMPTY_LOG, [makeMsg('m-target', 1)], null));
    const sync: ChatSync = createChatSync({
      transport,
      ws: fakeWs(),
      queryClient,
      epoch: EPOCH,
      selfUserId: 'u-self',
      retryDelaysMs: [10],
    });

    const msg = await sync.send('c1', 'a quoted reply', [], null, undefined, 'm-target');

    expect(msg?.id).toBe('m-new');
    const sends = requests.filter((r) => r.method === 'POST');
    expect(sends).toHaveLength(2);
    expect(sends[0].headers['Idempotency-Key']).toBe(sends[1].headers['Idempotency-Key']);
    expect(sends[0].body).toMatchObject({ replyToMessageId: 'm-target' });
    expect(sends[1].body).toMatchObject({ replyToMessageId: 'm-target' });

    const log = queryClient.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'));
    expect(log?.pending).toHaveLength(0);
    expect(log?.messages.some((m) => m.id === 'm-new')).toBe(true);
  });

  it('stores a pending quote summary built from the target message', async () => {
    const transport: Transport = {
      async request<T>(): Promise<T> {
        // Never answers: the pending entry (and its quote) stays visible meanwhile.
        return new Promise(() => {}) as T;
      },
    };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData<MessageLog>(
      chatKeys.messages(EPOCH, 'c1'),
      mergeLatest(EMPTY_LOG, [makeMsg('m-target', 1, { body: 'Target body', senderId: 'u-alice' })], null)
    );
    const sync: ChatSync = createChatSync({
      transport,
      ws: fakeWs(),
      queryClient,
      epoch: EPOCH,
      selfUserId: 'u-self',
    });

    void sync.send('c1', 'a reply', [], null, undefined, 'm-target');
    await act(async () => {
      await Promise.resolve();
    });

    const log = queryClient.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'));
    const pending = log?.pending[0];
    expect(pending?.replyToMessageId).toBe('m-target');
    expect(pending?.quoted?.isAvailable).toBe(true);
    expect(pending?.quoted?.snippet).toBe('Target body');
    expect(pending?.quoted?.seq).toBe(1);
  });
});

/** Wires the room exactly like ChatModule: hover Reply opens the bar, success clears it. */
function RoomHarness({
  postHandler,
}: {
  postHandler: (req: TransportRequest) => Promise<unknown> | unknown;
}) {
  const requests: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      if (req.method === 'POST' && /\/messages$/.test(req.path)) {
        return (await postHandler(req)) as T;
      }
      if (req.method === 'GET' && /\/messages\?/.test(req.path)) {
        return {
          data: [makeMsg('m-target', 1, { id: 'm-target', seq: 1, senderId: 'u-alice', body: 'Target body' })],
          nextCursor: null,
        } as T;
      }
      return { data: [], nextCursor: null } as T;
    },
  };
  const runtime: RuntimeHandle = {
    router: {
      auth: transport,
      forFeature: () => transport,
      external: () => async () => new Response(null, { status: 200 }),
    },
    ws: fakeWs(),
    setActingUser() {},
    resetDemo() {},
  };
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
          <ChatSyncProvider selfUserId="u-self">
            <Room requests={requests} />
          </ChatSyncProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

function Room({ requests }: { requests: TransportRequest[] }) {
  const chatActions = useChatActions();
  const [target, setTarget] = useState<QuoteReplyTarget | null>(null);
  const logQuery = useMessageLog('c1');
  const handleSend = (
    body: string,
    attachmentIds: string[],
    mentions?: Parameters<typeof chatActions.send>[4],
    replyToMessageId?: string | null
  ) => {
    const sending = chatActions.send('c1', body, attachmentIds, undefined, mentions, replyToMessageId);
    void sending.then((msg) => {
      if (msg) setTarget(null);
    });
    return sending;
  };
  return (
    <TooltipProvider>
      <RoomArchivedProvider archived={false}>
        <Toaster position="bottom-right" />
        <MessageBubble
          conversationId="c1"
          conversationKind="channel"
          message={makeMsg('m-target', 1, { senderId: 'u-alice', body: 'Target body' })}
          isSelf={false}
          position="single"
          members={[]}
          timeZone="UTC"
          nameOf={NAME_OF}
          onQuoteReply={(m) => setTarget(quoteReplyTargetFor(m, NAME_OF))}
        />
        {(logQuery.data?.pending ?? []).map((p) => (
          <PendingMessageBubble
            key={p.key}
            conversationId="c1"
            pending={p}
            onRetry={(k) => chatActions.retry('c1', k)}
            nameOf={NAME_OF}
          />
        ))}
        <Composer conversation={makeConv()} replyTarget={target} onCancelReply={() => setTarget(null)} onSend={handleSend} />
        <div data-testid="wire" className="hidden">
          {JSON.stringify(requests.filter((r) => r.method === 'POST').map((r) => r.body))}
        </div>
      </RoomArchivedProvider>
    </TooltipProvider>
  );
}

describe('the reply bar over a real send', () => {
  it('sends replyToMessageId in the request body, and keeps the bar after a failed send', async () => {
    const user = userEvent.setup();
    let attempts = 0;
    render(
      <RoomHarness
        postHandler={() => {
          attempts += 1;
          if (attempts === 1) {
            throw new ApiError({ status: 400, code: 'invalid', message: 'nope' });
          }
          return makeMsg('m-new', 2);
        }}
      />
    );

    fireEvent.click(screen.getByLabelText('Reply', { exact: true }));
    expect(await screen.findByTestId('quote-reply-bar')).toBeTruthy();

    await user.type(screen.getByLabelText('Message input'), 'a quoted reply');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    // First attempt fails: the pending bubble shows the failure and the bar stays open.
    expect(await screen.findByText('Failed to send')).toBeTruthy();
    expect(screen.getByTestId('quote-reply-bar')).toBeTruthy();
    const failedWire = JSON.parse(screen.getByTestId('wire').textContent ?? '[]');
    expect(failedWire[0]).toMatchObject({ body: 'a quoted reply', replyToMessageId: 'm-target' });

    // The same text must be typed again (the draft was cleared by the submit), then it succeeds.
    await user.type(screen.getByLabelText('Message input'), 'a quoted reply');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expectAbsent(screen.queryByTestId('quote-reply-bar'));
    });
    const wire = JSON.parse(screen.getByTestId('wire').textContent ?? '[]');
    expect(wire).toHaveLength(2);
    expect(wire[1]).toMatchObject({ body: 'a quoted reply', replyToMessageId: 'm-target' });
  }, 20_000);

  it('sends without a replyToMessageId key when no bar is open', async () => {
    const user = userEvent.setup();
    render(
      <RoomHarness
        postHandler={() => makeMsg('m-new', 2)}
      />
    );

    await user.type(screen.getByLabelText('Message input'), 'a plain message');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      const wire = JSON.parse(screen.getByTestId('wire').textContent ?? '[]');
      expect(wire).toHaveLength(1);
      expect(wire[0]).toEqual({ body: 'a plain message' });
    });
  }, 20_000);
});

describe('pending bubble quote over the sync', () => {
  it('renders the pending quote block while the send is in flight', () => {
    const quoted: QuotedMessage = {
      messageId: 'm-target',
      isAvailable: true,
      senderId: 'u-alice',
      senderDisplayName: '',
      kind: 'text',
      snippet: 'Target body',
      attachmentKind: null,
      attachmentCount: 0,
      seq: 1,
      threadRootId: null,
      createdAt: AT,
    };
    render(
      <PendingMessageBubble
        conversationId="c1"
        pending={{
          key: 'k-1',
          body: 'a quoted reply',
          attachmentIds: [],
          replyToMessageId: 'm-target',
          quoted,
          status: 'sending',
          retryable: true,
        }}
        onRetry={() => {}}
        nameOf={NAME_OF}
      />
    );

    const block = screen.getByTestId('quote-block');
    expect(block.textContent).toContain('Alice Chen');
    expect(block.textContent).toContain('Target body');
    expect(screen.getByTestId('pending-message-bubble').textContent).toContain('a quoted reply');
  });
});

describe('a slow send clears only the reply it carried', () => {
  function deferred() {
    let resolve: (m: Message | null) => void = () => {};
    const promise = new Promise<Message | null>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  function makeHarness() {
    const api: {
      target: QuoteReplyTarget | null;
      pick: (t: QuoteReplyTarget | null) => void;
      send: (sending: Promise<Message | null>) => void;
    } = { target: null, pick: () => {}, send: () => {} };
    function Harness() {
      const [target, setTarget] = useState<QuoteReplyTarget | null>(null);
      api.target = target;
      api.pick = setTarget;
      api.send = (sending) => clearReplyAfterSend(sending, target, setTarget);
      return null;
    }
    return { api, Harness };
  }

  const M = quoteReplyTargetFor(makeMsg('m-1', 1, { senderId: 'u-alice', body: 'first' }), NAME_OF);
  const N = quoteReplyTargetFor(makeMsg('m-2', 2, { senderId: 'u-alice', body: 'second' }), NAME_OF);

  it('keeps a reply picked while the earlier quoted send was still in flight', async () => {
    const { api, Harness } = makeHarness();
    render(<Harness />);
    act(() => api.pick(M));
    const slow = deferred();
    act(() => api.send(slow.promise));
    act(() => api.pick(N));

    await act(async () => slow.resolve(makeMsg('m-sent', 3)));

    expect(api.target).toBe(N);
  });

  it('clears the reply it sent once the send succeeds, and keeps it when the send fails', async () => {
    const { api, Harness } = makeHarness();
    render(<Harness />);
    act(() => api.pick(M));
    const failed = deferred();
    act(() => api.send(failed.promise));
    await act(async () => failed.resolve(null));
    expect(api.target).toBe(M);

    const ok = deferred();
    act(() => api.send(ok.promise));
    await act(async () => ok.resolve(makeMsg('m-sent', 3)));
    expect(api.target).toBeNull();
  });
});
