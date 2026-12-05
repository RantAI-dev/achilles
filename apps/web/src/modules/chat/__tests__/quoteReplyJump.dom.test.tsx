import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Toaster, toast } from 'sonner';
import { useState, useRef } from 'react';
import type { Message, QuotedMessage } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import type { Transport, TransportRequest } from '../../../api/http';
import { resetAllStores } from '../../../store/resetRegistry';
import { chatKeys } from '../../../api/queries/chatKeys';
import { useJumpToQuoted, type QuoteJumpScope } from '../state/useJumpToQuoted';
import { EMPTY_LOG, mergeLatest, type MessageLog } from '../state/messageLog';
import { ChatSyncProvider } from '../state/useChat';
import type { WsState, WsTransport } from '../../../api/ws';

const EPOCH = 0;
const AT = '2026-12-04T10:00:00.000Z';

function makeMsg(seq: number, over: Partial<Message> = {}): Message {
  return {
    id: `m-${seq}`,
    conversationId: 'c1',
    seq,
    senderId: 'u-1',
    kind: 'text',
    body: `body-${seq}`,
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

function quotedFor(messageId: string, seq: number): QuotedMessage {
  return {
    messageId,
    isAvailable: true,
    senderId: 'u-1',
    senderDisplayName: 'Alice',
    kind: 'text',
    snippet: `body of ${messageId}`,
    attachmentKind: null,
    attachmentCount: 0,
    seq,
    threadRootId: null,
    createdAt: AT,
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

function makeRuntime(handler: (req: TransportRequest) => Promise<unknown> | unknown): RuntimeHandle {
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      return (await handler(req)) as T;
    },
  };
  return {
    router: {
      auth: transport,
      forFeature: () => transport,
      external: () => async () => new Response(null, { status: 200 }),
    },
    ws: fakeWs(),
    setActingUser() {},
    resetDemo() {},
  };
}

function seedLog(queryClient: QueryClient, log: MessageLog): void {
  queryClient.setQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'), log);
}

interface ProbeProps {
  quoted: QuotedMessage;
  onResult: (msg: Message | null) => void;
  scope?: QuoteJumpScope;
}

function JumpProbe({ quoted, onResult, scope }: ProbeProps) {
  const jump = useJumpToQuoted('c1', scope);
  return (
    <button type="button" onClick={() => void jump(quoted).then(onResult)}>
      jump
    </button>
  );
}

function mount(
  queryClient: QueryClient,
  handler: (req: TransportRequest) => Promise<unknown> | unknown,
  ui: React.ReactNode
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={makeRuntime(handler)}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
          <ChatSyncProvider selfUserId="u-1">
            <Toaster position="bottom-right" />
            {ui}
          </ChatSyncProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

async function clickJump(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'jump' }));
    // Drain enough microtasks for the jump's awaited page loads; tests then waitFor the result.
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  cleanup();
  resetAllStores();
  toast.dismiss();
});

describe('useJumpToQuoted in the main timeline', () => {
  it('resolves a loaded message so the owner can highlight it', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    seedLog(
      queryClient,
      mergeLatest(EMPTY_LOG, [makeMsg(4), makeMsg(5)], null)
    );
    let result: Message | null | undefined;
    mount(queryClient, () => {
      throw new Error('no network expected for a loaded message');
    }, <JumpProbe quoted={quotedFor('m-4', 4)} onResult={(m) => (result = m)} />);

    await clickJump();
    expect(result?.id).toBe('m-4');
    expect(screen.queryByText("Couldn't reach that message.")).toBeNull();
  });

  it('pages older until it reaches the quoted seq, then resolves it', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    seedLog(
      queryClient,
      mergeLatest(EMPTY_LOG, [makeMsg(150)], 'cur-1')
    );
    const pageRequests: string[] = [];
    let result: Message | null | undefined;
    mount(
      queryClient,
      (req) => {
        pageRequests.push(req.path);
        return { data: [makeMsg(140), makeMsg(42, { id: 'm-42' })], nextCursor: null };
      },
      <JumpProbe quoted={quotedFor('m-42', 42)} onResult={(m) => (result = m)} />
    );

    await clickJump();
    await waitFor(() => expect(result?.id).toBe('m-42'));
    expect(pageRequests).toHaveLength(1);
    expect(pageRequests[0]).toContain('cursor=cur-1');
    // The older page landed in the cached log, so the timeline can now render and highlight it.
    const log = queryClient.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'));
    expect(log?.messages.some((m) => m.id === 'm-42')).toBe(true);
  });

  it('gives up after 10 pages and toasts "Couldn\'t reach that message."', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let cursor = 0;
    seedLog(
      queryClient,
      mergeLatest(EMPTY_LOG, [makeMsg(150)], 'cur-0')
    );
    let result: Message | null | undefined;
    mount(
      queryClient,
      () => {
        cursor += 1;
        return { data: [makeMsg(150 - cursor)], nextCursor: `cur-${cursor}` };
      },
      <JumpProbe quoted={quotedFor('m-1', 1)} onResult={(m) => (result = m)} />
    );

    await clickJump();
    expect(await screen.findByText("Couldn't reach that message.")).toBeTruthy();
    await waitFor(() => expect(result).toBeNull());
    expect(cursor).toBe(10);
  });

  it('toasts at once when there is no older page to load', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    seedLog(queryClient, mergeLatest(EMPTY_LOG, [makeMsg(4)], null));
    let requests = 0;
    let result: Message | null | undefined;
    mount(
      queryClient,
      () => {
        requests += 1;
        return { data: [], nextCursor: null };
      },
      <JumpProbe quoted={quotedFor('m-99', 99)} onResult={(m) => (result = m)} />
    );

    await clickJump();
    expect(result).toBeNull();
    expect(await screen.findByText("Couldn't reach that message.")).toBeTruthy();
    expect(requests).toBe(0);
  });

  it('does nothing for an unavailable quote', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    seedLog(queryClient, mergeLatest(EMPTY_LOG, [makeMsg(4)], null));
    let requests = 0;
    let result: Message | null | 'unset' = 'unset';
    mount(
      queryClient,
      () => {
        requests += 1;
        return { data: [], nextCursor: null };
      },
      <JumpProbe
        quoted={quotedFor('m-4', 4)}
        onResult={(m) => (result = m)}
        scope={undefined}
      />
    );
    const unavailable: QuotedMessage = {
      messageId: null,
      isAvailable: false,
      senderId: null,
      senderDisplayName: null,
      kind: null,
      snippet: null,
      attachmentKind: null,
      attachmentCount: null,
      seq: null,
      threadRootId: null,
      createdAt: null,
    };
    // Re-render with the unavailable quote by clicking through a second probe is overkill;
    // call the same hook path via a direct second mount.
    cleanup();
    mount(
      queryClient,
      () => {
        requests += 1;
        return { data: [], nextCursor: null };
      },
      <JumpProbe quoted={unavailable} onResult={(m) => (result = m)} />
    );

    await clickJump();
    expect(result).toBeNull();
    expect(requests).toBe(0);
    expect(screen.queryByText("Couldn't reach that message.")).toBeNull();
  });
});

describe('useJumpToQuoted in a thread list', () => {
  it('finds a reply that arrives with a later page and reports it for the highlight', async () => {
    let result: Message | null | undefined;
    const requests = { pages: 0 };

    function ThreadProbe({ quoted, onResult }: Omit<ProbeProps, 'scope'>) {
      const [replies, setReplies] = useState<Message[]>([]);
      const pagesLeft = useRef(2);
      const scope: QuoteJumpScope = {
        findLoaded: (id) => replies.find((m) => m.id === id) ?? null,
        hasOlder: () => pagesLeft.current > 0,
        loadOlderPage: async () => {
          requests.pages += 1;
          pagesLeft.current -= 1;
          const arrived = requests.pages === 2 ? [makeMsg(3, { id: 'm-3' })] : [makeMsg(2)];
          await act(async () => {
            setReplies((prev) => [...prev, ...arrived]);
          });
        },
      };
      const jump = useJumpToQuoted('c1', scope);
      return (
        <button type="button" onClick={() => void jump(quoted).then(onResult)}>
          jump
        </button>
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount(
      queryClient,
      () => {
        throw new Error('thread scope pages through its own list, not the transport');
      },
      <ThreadProbe quoted={quotedFor('m-3', 3)} onResult={(m) => (result = m)} />
    );

    await clickJump();
    await waitFor(() => expect(result?.id).toBe('m-3'));
    expect(requests.pages).toBe(2);
  });

  it('resolves the thread root from the scope so the header can be highlighted instead', async () => {
    let result: Message | null | undefined;
    const root = makeMsg(1, { id: 'm-root' });

    function ThreadProbe({ quoted, onResult }: Omit<ProbeProps, 'scope'>) {
      const scope: QuoteJumpScope = {
        findLoaded: (id) => (id === root.id ? root : null),
        hasOlder: () => false,
        loadOlderPage: async () => {},
      };
      const jump = useJumpToQuoted('c1', scope);
      return (
        <button type="button" onClick={() => void jump(quoted).then(onResult)}>
          jump
        </button>
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount(
      queryClient,
      () => {
        throw new Error('no network expected');
      },
      <ThreadProbe quoted={quotedFor('m-root', 1)} onResult={(m) => (result = m)} />
    );

    await clickJump();
    expect(result?.id).toBe('m-root');
  });

  it('toasts when the thread has no more pages and the target never appears', async () => {
    let result: Message | null | undefined;
    const calls = { pages: 0 };

    function ThreadProbe({ quoted, onResult }: Omit<ProbeProps, 'scope'>) {
      const scope: QuoteJumpScope = {
        findLoaded: () => null,
        hasOlder: () => calls.pages < 1,
        loadOlderPage: async () => {
          calls.pages += 1;
        },
      };
      const jump = useJumpToQuoted('c1', scope);
      return (
        <button type="button" onClick={() => void jump(quoted).then(onResult)}>
          jump
        </button>
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount(
      queryClient,
      () => ({ data: [], nextCursor: null }),
      <ThreadProbe quoted={quotedFor('m-9', 9)} onResult={(m) => (result = m)} />
    );

    await clickJump();
    expect(result).toBeNull();
    expect(await screen.findByText("Couldn't reach that message.")).toBeTruthy();
    expect(calls.pages).toBe(1);
  });
});

describe('useJumpToQuoted waits for each page', () => {
  it('sees messages that land in the cache only after the awaited page resolves', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    seedLog(queryClient, mergeLatest(EMPTY_LOG, [makeMsg(150)], 'cur-1'));
    let result: Message | null | undefined;

    function LateProbe({ quoted, onResult }: Omit<ProbeProps, 'scope'>) {
      const queryClient2 = queryClient;
      const scope: QuoteJumpScope = {
        findLoaded: (id) => {
          const log = queryClient2.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'));
          return log?.messages.find((m) => m.id === id) ?? null;
        },
        hasOlder: () => {
          const log = queryClient2.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'));
          return Boolean(log?.hasOlder && log.olderCursor);
        },
        loadOlderPage: async () => {
          // Lands after the await, like a real network page.
          await new Promise((r) => setTimeout(r, 5));
          seedLog(queryClient2, mergeLatest(EMPTY_LOG, [makeMsg(7, { id: 'm-7' })], null));
        },
      };
      const jump = useJumpToQuoted('c1', scope);
      return (
        <button type="button" onClick={() => void jump(quoted).then(onResult)}>
          jump
        </button>
      );
    }

    mount(
      queryClient,
      () => ({ data: [], nextCursor: null }),
      <LateProbe quoted={quotedFor('m-7', 7)} onResult={(m) => (result = m)} />
    );

    await clickJump();
    await waitFor(() => expect(result?.id).toBe('m-7'));
    expect(screen.queryByText("Couldn't reach that message.")).toBeNull();
  });
});
