import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { Conversation, Message, MessagePage, ReadState } from '../../../api/clients/chat';
import { ApiError } from '../../../api/errors';
import type { Transport, TransportRequest } from '../../../api/http';
import { chatKeys } from '../../../api/queries/chatKeys';
import type { WsState, WsTransport } from '../../../api/ws';
import { createChatSync, upsertConversation } from '../state/chatSync';
import { fetchConversations } from '../state/useChat';
import type { MessageLog } from '../state/messageLog';

const EPOCH = 1;
const SELF = 'u-self';
const OTHER = 'u-other';
const AT = '2026-12-04T08:30:00.000Z';

function makeConv(id: string, overrides: Partial<Conversation> = {}): Conversation {
  return {
    id,
    kind: 'channel',
    name: `Room ${id}`,
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 2,
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessageAt: null,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function makeMsg(conversationId: string, seq: number, senderId = OTHER, body = `m${seq}`): Message {
  return {
    id: `msg-${conversationId}-${seq}`,
    conversationId,
    seq,
    senderId,
    body,
    attachments: [],
    createdAt: `2026-12-04T08:30:${String(seq).padStart(2, '0')}.000Z`,
  };
}

function createFakeWs(): WsTransport & {
  emitFrame(frame: unknown): void;
  emitResync(): void;
} {
  let state: WsState = 'idle';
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
    onFrame(handler) {
      frameHandlers.add(handler);
      return () => frameHandlers.delete(handler);
    },
    onResync(handler) {
      resyncHandlers.add(handler);
      return () => resyncHandlers.delete(handler);
    },
    state() {
      return state;
    },
    emitFrame(frame) {
      for (const h of [...frameHandlers]) h(frame);
    },
    emitResync() {
      for (const h of [...resyncHandlers]) h();
    },
  };
}

function createScriptedTransport(
  handler: (req: TransportRequest) => Promise<unknown> | unknown
): { transport: Transport; requests: TransportRequest[] } {
  const requests: TransportRequest[] = [];
  return {
    requests,
    transport: {
      async request<T>(req: TransportRequest): Promise<T> {
        requests.push(req);
        return (await handler(req)) as T;
      },
    },
  };
}

function getLog(qc: QueryClient, id: string): MessageLog | undefined {
  return qc.getQueryData<MessageLog>(chatKeys.messages(EPOCH, id));
}

function getConvs(qc: QueryClient): Conversation[] {
  return qc.getQueryData<Conversation[]>(chatKeys.conversations(EPOCH)) ?? [];
}

describe('chatSync (scripted transport & fake ws)', () => {
  it('B1: retries retryable send failures with the same Idempotency-Key and resolves once', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const conv = makeConv('c1');
    const seenKeys: string[] = [];
    let sendAttempts = 0;

    const { transport } = createScriptedTransport((req) => {
      if (req.path.startsWith('/v1/conversations?')) return { data: [conv], nextCursor: null };
      if (req.path === '/v1/conversations/c1/messages?limit=50') return { data: [], nextCursor: null };
      if (req.method === 'POST' && req.path === '/v1/conversations/c1/messages') {
        sendAttempts += 1;
        seenKeys.push(req.headers?.['Idempotency-Key'] ?? '');
        if (sendAttempts === 1) {
          throw new ApiError({ status: 0, code: 'unavailable', message: 'lost answer' });
        }
        return makeMsg('c1', 1, SELF, 'hello');
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: SELF,
      newKey: () => 'key-1',
      retryDelaysMs: [0, 0],
    });
    sync.start();
    await sync.loadConversations();
    await sync.loadLatest('c1');

    const sent = await sync.send('c1', 'hello', ['b1']);
    expect(sent?.seq).toBe(1);
    expect(sendAttempts).toBe(2);
    expect(seenKeys).toEqual(['key-1', 'key-1']);
    expect(getLog(qc, 'c1')?.pending).toEqual([]);
    expect(getLog(qc, 'c1')?.messages.map((m) => m.body)).toEqual(['hello']);
    expect(getConvs(qc)[0].lastSeq).toBe(1);
    sync.stop();
  });

  it('B1b: marks exhausted retryable sends retryable and supports manual retry; 4xx sends are not retryable', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const conv = makeConv('c1');
    let mode: '503' | '403' | 'ok' = '503';
    const seenKeys: string[] = [];

    const { transport } = createScriptedTransport((req) => {
      if (req.path.startsWith('/v1/conversations?')) return { data: [conv], nextCursor: null };
      if (req.path === '/v1/conversations/c1/messages?limit=50') return { data: [], nextCursor: null };
      if (req.method === 'POST' && req.path === '/v1/conversations/c1/messages') {
        seenKeys.push(req.headers?.['Idempotency-Key'] ?? '');
        if (mode === '503') {
          throw new ApiError({ status: 503, code: 'unavailable', message: 'down' });
        }
        if (mode === '403') {
          throw new ApiError({ status: 403, code: 'permission_denied', message: 'nope' });
        }
        return makeMsg('c1', 1, SELF, 'recovered');
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    let seqKey = 0;
    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: SELF,
      newKey: () => `k-${++seqKey}`,
      retryDelaysMs: [0],
    });
    sync.start();
    await sync.loadConversations();
    await sync.loadLatest('c1');

    const failed = await sync.send('c1', 'recovered');
    expect(failed).toBeNull();
    expect(seenKeys).toEqual(['k-1', 'k-1']);
    expect(getLog(qc, 'c1')?.pending).toEqual([
      { key: 'k-1', body: 'recovered', attachmentIds: [], status: 'failed', retryable: true },
    ]);

    mode = 'ok';
    const retried = await sync.retry('c1', 'k-1');
    expect(retried?.body).toBe('recovered');
    expect(seenKeys).toEqual(['k-1', 'k-1', 'k-1']);
    expect(getLog(qc, 'c1')?.pending).toEqual([]);

    mode = '403';
    const denied = await sync.send('c1', 'blocked');
    expect(denied).toBeNull();
    expect(seenKeys).toEqual(['k-1', 'k-1', 'k-1', 'k-2']);
    expect(getLog(qc, 'c1')?.pending).toEqual([
      { key: 'k-2', body: 'blocked', attachmentIds: [], status: 'failed', retryable: false },
    ]);
    expect(await sync.retry('c1', 'k-2')).toBeNull();
    sync.stop();
  });

  it('B2: delivers live message.created frames once, updates unreadCount unless active, and reorders conversations', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const c1 = makeConv('c1', { lastMessageAt: '2026-12-04T08:00:00.000Z' });
    const c2 = makeConv('c2', { lastMessageAt: '2026-12-04T08:10:00.000Z' });
    let activeId: string | null = 'c2';

    const { transport } = createScriptedTransport((req) => {
      if (req.path.startsWith('/v1/conversations?')) return { data: [c2, c1], nextCursor: null };
      if (req.path.endsWith('/messages?limit=50')) return { data: [], nextCursor: null };
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: SELF,
      isConversationActive: (id) => activeId === id,
    });
    sync.start();
    await sync.loadConversations();
    await sync.loadLatest('c1');
    await sync.loadLatest('c2');

    // Message in inactive c1 bumps unreadCount and moves c1 ahead of c2.
    const m1 = makeMsg('c1', 1, OTHER, 'ping');
    ws.emitFrame({ type: 'event', event: { id: 'e1', type: 'message.created', data: { conversationId: 'c1', message: m1 } } });
    // Duplicate is ignored.
    ws.emitFrame({ type: 'event', event: { id: 'e1', type: 'message.created', data: { conversationId: 'c1', message: m1 } } });

    expect(getLog(qc, 'c1')?.messages.map((m) => m.body)).toEqual(['ping']);
    expect(getConvs(qc).map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(getConvs(qc)[0].unreadCount).toBe(1);

    // Message in active c2 does not increment unreadCount.
    const m2 = makeMsg('c2', 1, OTHER, 'active');
    ws.emitFrame({ type: 'event', event: { id: 'e2', type: 'message.created', data: { conversationId: 'c2', message: m2 } } });
    expect(getConvs(qc).find((c) => c.id === 'c2')?.unreadCount).toBe(0);
    activeId = null;
    sync.stop();
  });

  it('B3: ready and resync refetch conversations and catch up loaded logs via afterSeq', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    let serverLastSeq = 1;

    const { transport } = createScriptedTransport((req) => {
      if (req.path.startsWith('/v1/conversations?')) {
        return { data: [makeConv('c1', { lastSeq: serverLastSeq })], nextCursor: null };
      }
      if (req.path === '/v1/conversations/c1/messages?limit=50') {
        return { data: [makeMsg('c1', 1)], nextCursor: null };
      }
      if (req.path === '/v1/conversations/c1/messages?afterSeq=1&limit=100') {
        return { data: [makeMsg('c1', 2), makeMsg('c1', 3)], nextCursor: null };
      }
      if (req.path === '/v1/conversations/c1/messages?afterSeq=3&limit=100') {
        return { data: [makeMsg('c1', 4)], nextCursor: null };
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: SELF,
    });
    sync.start();
    await sync.loadConversations();
    await sync.loadLatest('c1');

    serverLastSeq = 3;
    ws.emitFrame({ type: 'ready', userId: SELF, orgId: 'org-1' });
    await sync.idle();
    expect(getLog(qc, 'c1')?.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(getLog(qc, 'c1')?.loadedSeq).toBe(3);

    serverLastSeq = 4;
    ws.emitResync();
    await sync.idle();
    expect(getLog(qc, 'c1')?.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(getLog(qc, 'c1')?.loadedSeq).toBe(4);
    sync.stop();
  });

  it('B4: gap fill pages afterSeq with cursor and re-runs once if an event arrives mid-loop', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const conv = makeConv('c1', { lastSeq: 1 });
    let releasePage1!: (page: MessagePage) => void;
    let afterSeqCalls = 0;

    const { transport } = createScriptedTransport((req) => {
      if (req.path.startsWith('/v1/conversations?')) return { data: [conv], nextCursor: null };
      if (req.path === '/v1/conversations/c1/messages?limit=50') {
        return { data: [makeMsg('c1', 1)], nextCursor: null };
      }
      if (req.path === '/v1/conversations/c1/messages?afterSeq=1&limit=100') {
        afterSeqCalls += 1;
        return new Promise<MessagePage>((resolve) => {
          releasePage1 = resolve;
        });
      }
      if (req.path === '/v1/conversations/c1/messages?cursor=cur-2&limit=100') {
        return { data: [makeMsg('c1', 4)], nextCursor: null };
      }
      if (req.path === '/v1/conversations/c1/messages?afterSeq=4&limit=100') {
        afterSeqCalls += 1;
        return { data: [makeMsg('c1', 5)], nextCursor: null };
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: SELF,
    });
    sync.start();
    await sync.loadConversations();
    await sync.loadLatest('c1');

    // Seq 4 arrives while loadedSeq is 1 -> starts gap fill loop.
    ws.emitFrame({
      type: 'event',
      event: { id: 'e4', type: 'message.created', data: { conversationId: 'c1', message: makeMsg('c1', 4) } },
    });

    // While page 1 is in flight, seq 5 arrives -> sets dirty on the per-conversation lock.
    ws.emitFrame({
      type: 'event',
      event: { id: 'e5', type: 'message.created', data: { conversationId: 'c1', message: makeMsg('c1', 5) } },
    });

    releasePage1({ data: [makeMsg('c1', 2), makeMsg('c1', 3)], nextCursor: 'cur-2' });
    await sync.idle();

    expect(afterSeqCalls).toBe(2);
    expect(getLog(qc, 'c1')?.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(getLog(qc, 'c1')?.loadedSeq).toBe(5);
    sync.stop();
  });

  it('B6: a message.created landing during the initial load is caught up once the load settles', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    let releaseLatest!: (page: MessagePage) => void;

    const { transport } = createScriptedTransport((req) => {
      if (req.path.startsWith('/v1/conversations?')) return { data: [makeConv('c1')], nextCursor: null };
      if (req.path === '/v1/conversations/c1/messages?limit=50') {
        return new Promise<MessagePage>((resolve) => {
          releaseLatest = resolve;
        });
      }
      if (req.path === '/v1/conversations/c1/messages?afterSeq=100&limit=100') {
        return { data: [makeMsg('c1', 101)], nextCursor: null };
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: SELF,
    });
    sync.start();
    await sync.loadConversations();

    const latest = sync.loadLatest('c1');
    // Seq 101 arrives while the initial page answer is still in flight; the log does not exist yet.
    ws.emitFrame({
      type: 'event',
      event: { id: 'e101', type: 'message.created', data: { conversationId: 'c1', message: makeMsg('c1', 101) } },
    });
    releaseLatest({ data: Array.from({ length: 50 }, (_, i) => makeMsg('c1', i + 51)), nextCursor: null });
    const log = await latest;

    expect(log.messages.map((m) => m.seq)).toEqual(Array.from({ length: 51 }, (_, i) => i + 51));
    expect(log.loadedSeq).toBe(101);
    expect(getLog(qc, 'c1')?.loadedSeq).toBe(101);

    // An event for a conversation with no log and no load in flight must not create a log.
    ws.emitFrame({
      type: 'event',
      event: {
        id: 'e-unknown',
        type: 'message.created',
        data: { conversationId: 'c-unknown', message: makeMsg('c-unknown', 1) },
      },
    });
    expect(getLog(qc, 'c-unknown')).toBeUndefined();
    sync.stop();
  });

  it('R1: a ready frame during the initial load marks it dirty so the tail is caught up', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    let releaseLatest!: (page: MessagePage) => void;

    const { transport } = createScriptedTransport((req) => {
      if (req.path.startsWith('/v1/conversations?')) {
        return { data: [makeConv('c1', { lastSeq: 12 })], nextCursor: null };
      }
      if (req.path === '/v1/conversations/c1/messages?limit=50') {
        return new Promise<MessagePage>((resolve) => {
          releaseLatest = resolve;
        });
      }
      if (req.path === '/v1/conversations/c1/messages?afterSeq=10&limit=100') {
        return { data: [makeMsg('c1', 11), makeMsg('c1', 12)], nextCursor: null };
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: SELF,
    });
    sync.start();

    const latest = sync.loadLatest('c1');
    // ready lands while the initial page answer is still in flight; the log does not exist yet.
    ws.emitFrame({ type: 'ready', userId: SELF, orgId: 'org-1' });
    await new Promise((r) => setTimeout(r, 5));
    releaseLatest({ data: [makeMsg('c1', 9), makeMsg('c1', 10)], nextCursor: null });
    await latest;
    await sync.idle();

    expect(getLog(qc, 'c1')?.loadedSeq).toBe(12);
    expect(getLog(qc, 'c1')?.messages.map((m) => m.seq)).toEqual([9, 10, 11, 12]);
    expect(getConvs(qc).find((c) => c.id === 'c1')?.lastSeq).toBe(12);
    sync.stop();
  });

  it('R2: a conversation created during an in-flight list refresh survives the refresh', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const LATER = '2026-12-04T09:00:00.000Z';
    let releaseList!: (page: { data: Conversation[]; nextCursor: null }) => void;

    const { transport } = createScriptedTransport((req) => {
      if (req.path.startsWith('/v1/conversations?')) {
        return new Promise((resolve) => {
          releaseList = resolve;
        });
      }
      if (req.path === '/v1/conversations/c2') return makeConv('c2', { createdAt: LATER });
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    qc.setQueryData(chatKeys.conversations(EPOCH), [makeConv('c1')]);
    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: SELF,
    });
    sync.start();

    // ready starts the list refresh; c2 is created while GET /v1/conversations is in flight.
    ws.emitFrame({ type: 'ready', userId: SELF, orgId: 'org-1' });
    ws.emitFrame({
      type: 'event',
      event: { id: 'e-cc', type: 'conversation.created', data: { conversation: makeConv('c2', { createdAt: LATER }) } },
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(getConvs(qc).map((c) => c.id)).toEqual(['c2', 'c1']);

    // The refresh's snapshot only ever held c1; the mid-flight c2 upsert must not be dropped.
    releaseList({ data: [makeConv('c1')], nextCursor: null });
    await sync.idle();
    expect(getConvs(qc).map((c) => c.id)).toEqual(['c2', 'c1']);
    sync.stop();
  });

  it('R3a: sending into a never-loaded conversation holds the message without paging history', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();

    const { transport, requests } = createScriptedTransport((req) => {
      if (req.method === 'POST' && req.path === '/v1/conversations/c1/messages') {
        return makeMsg('c1', 500, SELF, 'hello');
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    qc.setQueryData(chatKeys.conversations(EPOCH), [makeConv('c1', { lastSeq: 499 })]);
    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: SELF,
      newKey: () => 'k-1',
    });
    sync.start();

    const sent = await sync.send('c1', 'hello');
    expect(sent?.seq).toBe(500);
    await sync.idle();
    const log = getLog(qc, 'c1');
    expect(log?.pending).toEqual([]);
    // The resolved message is held in a log that was never loaded; no afterSeq page over history.
    expect(log?.messages.map((m) => m.seq)).toEqual([500]);
    expect(requests.every((r) => !r.path.includes('afterSeq='))).toBe(true);
    sync.stop();
  });

  it('R3b: a message.created on a pending-only log does not page history', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    let releaseSend!: (msg: Message) => void;

    const { transport, requests } = createScriptedTransport((req) => {
      if (req.method === 'POST' && req.path === '/v1/conversations/c1/messages') {
        return new Promise<Message>((resolve) => {
          releaseSend = resolve;
        });
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    qc.setQueryData(chatKeys.conversations(EPOCH), [makeConv('c1', { lastSeq: 499 })]);
    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: SELF,
      newKey: () => 'k-1',
    });
    sync.start();

    const sending = sync.send('c1', 'hello');
    // Someone else's seq 500 arrives while only the pending send holds a log.
    ws.emitFrame({
      type: 'event',
      event: {
        id: 'e500',
        type: 'message.created',
        data: { conversationId: 'c1', message: makeMsg('c1', 500, OTHER, 'theirs') },
      },
    });
    await sync.idle();
    expect(requests.every((r) => !r.path.includes('afterSeq='))).toBe(true);

    releaseSend(makeMsg('c1', 501, SELF, 'hello'));
    const sent = await sending;
    expect(sent?.seq).toBe(501);
    const log = getLog(qc, 'c1');
    expect(log?.pending).toEqual([]);
    expect(log?.messages.map((m) => m.seq)).toEqual([501]);
    sync.stop();
  });

  // A send can create the log before the initial page answers; that log is not loaded, so frames and
  // catch-up seen meanwhile must still reach it once the page lands.
  function racingLoad(initial: Message[]) {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const server = [...initial];
    let releasePage!: () => void;
    const pageGate = new Promise<void>((r) => (releasePage = r));
    const { transport } = createScriptedTransport(async (req) => {
      if (req.path.startsWith('/v1/conversations?')) {
        return { data: [makeConv('c1', { lastSeq: server.length })], nextCursor: null };
      }
      if (req.path === '/v1/conversations/c1/messages?limit=50') {
        const snapshot = [...server];
        await pageGate;
        return { data: snapshot, nextCursor: null };
      }
      const after = /afterSeq=(\d+)/.exec(req.path);
      if (after) return { data: server.filter((m) => m.seq > Number(after[1])), nextCursor: null };
      if (req.method === 'POST') {
        const m = makeMsg('c1', server.length + 1, SELF, 'mine');
        server.push(m);
        return m;
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });
    const sync = createChatSync({ transport, ws, queryClient: qc, epoch: EPOCH, selfUserId: SELF, newKey: () => 'k-1', retryDelaysMs: [] });
    sync.start();
    return { qc, ws, server, sync, releasePage };
  }

  it('R4: a message.created after an own send during the initial load is caught up', async () => {
    const r = racingLoad([makeMsg('c1', 1), makeMsg('c1', 2)]);
    await r.sync.loadConversations();
    const load = r.sync.loadLatest('c1');
    await new Promise((res) => setTimeout(res, 0));
    await r.sync.send('c1', 'mine');
    const theirs = makeMsg('c1', 4);
    r.server.push(theirs);
    r.ws.emitFrame({ type: 'event', event: { id: 'e4', type: 'message.created', data: { conversationId: 'c1', message: theirs } } });
    r.releasePage();
    await load;
    await r.sync.idle();
    expect(getLog(r.qc, 'c1')?.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(getLog(r.qc, 'c1')?.loadedSeq).toBe(4);
    r.sync.stop();
  });

  it('R5: a ready after an own send during the initial load catches up the tail', async () => {
    const r = racingLoad([makeMsg('c1', 1), makeMsg('c1', 2)]);
    await r.sync.loadConversations();
    const load = r.sync.loadLatest('c1');
    await new Promise((res) => setTimeout(res, 0));
    await r.sync.send('c1', 'mine');
    r.server.push(makeMsg('c1', 4));
    r.ws.emitFrame({ type: 'ready', userId: SELF, orgId: 'org-1' });
    await new Promise((res) => setTimeout(res, 5));
    r.releasePage();
    await load;
    await r.sync.idle();
    expect(getLog(r.qc, 'c1')?.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    r.sync.stop();
  });

  it('R6: a list refetch keeps a conversation upserted while it was in flight', async () => {
    const qc = new QueryClient();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { transport } = createScriptedTransport(async () => {
      await gate;
      return { data: [makeConv('c1')], nextCursor: null };
    });
    qc.setQueryData(chatKeys.conversations(EPOCH), [makeConv('c1')]);
    const refetch = qc.fetchQuery({
      queryKey: chatKeys.conversations(EPOCH),
      queryFn: ({ signal }) => fetchConversations(transport, qc, EPOCH, signal),
    });
    qc.setQueryData<Conversation[]>(chatKeys.conversations(EPOCH), (prev) => upsertConversation(prev ?? [], makeConv('c-new')));
    release();
    await refetch;
    expect(getConvs(qc).map((c) => c.id).sort()).toEqual(['c-new', 'c1']);
  });

  it('B5 & conversation.read & members_added & loadOlder & debounced markRead', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const c1 = makeConv('c1', { lastSeq: 5, lastReadSeq: 2, unreadCount: 3 });
    const c2 = makeConv('c2', { lastSeq: 1, unreadCount: 1 });
    let c1ServerUnread = 3;
    let c1ServerReadSeq = 2;
    let getC2Calls = 0;

    const { transport, requests } = createScriptedTransport((req) => {
      if (req.path.startsWith('/v1/conversations?')) return { data: [c1], nextCursor: null };
      if (req.path === '/v1/conversations/c2') {
        getC2Calls += 1;
        return c2;
      }
      if (req.path === '/v1/conversations/c1') {
        return makeConv('c1', { lastSeq: 5, lastReadSeq: c1ServerReadSeq, unreadCount: c1ServerUnread });
      }
      if (req.path === '/v1/conversations/c1/messages?limit=50') {
        return { data: [makeMsg('c1', 4), makeMsg('c1', 5)], nextCursor: 'old-1' };
      }
      if (req.path === '/v1/conversations/c1/messages?cursor=old-1&limit=50') {
        return { data: [makeMsg('c1', 1), makeMsg('c1', 2), makeMsg('c1', 3)], nextCursor: null };
      }
      if (req.method === 'PUT' && req.path === '/v1/conversations/c1/read') {
        const seq = (req.body as { lastReadSeq: number }).lastReadSeq;
        c1ServerReadSeq = seq;
        c1ServerUnread = 0;
        return { conversationId: 'c1', lastReadSeq: seq, unreadCount: 0 } satisfies ReadState;
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    const sync = createChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: SELF,
      markReadDebounceMs: 10,
    });
    sync.start();
    await sync.loadConversations();
    await sync.loadLatest('c1');

    // loadOlder prepends 1..3 while keeping loadedSeq = 5.
    const older = await sync.loadOlder('c1');
    expect(older.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(older.loadedSeq).toBe(5);
    expect(older.hasOlder).toBe(false);

    // Unknown conversation via message.created & conversation.created fetches once each, deduped.
    ws.emitFrame({
      type: 'event',
      event: { id: 'e-unk', type: 'message.created', data: { conversationId: 'c2', message: makeMsg('c2', 1) } },
    });
    ws.emitFrame({
      type: 'event',
      event: { id: 'e-cc', type: 'conversation.created', data: { conversation: c2 } },
    });
    await sync.idle();
    expect(getC2Calls).toBe(1);
    expect(getConvs(qc).filter((c) => c.id === 'c2').length).toBe(1);

    // conversation.read updates lastReadSeq and refetches unreadCount.
    c1ServerReadSeq = 4;
    c1ServerUnread = 1;
    ws.emitFrame({
      type: 'event',
      event: { id: 'e-read', type: 'conversation.read', data: { conversationId: 'c1', lastReadSeq: 4 } },
    });
    await sync.idle();
    expect(getConvs(qc).find((c) => c.id === 'c1')?.lastReadSeq).toBe(4);
    expect(getConvs(qc).find((c) => c.id === 'c1')?.unreadCount).toBe(1);

    // conversation.members_added invalidates members query and refreshes conversation.
    qc.setQueryData(chatKeys.members(EPOCH, 'c1'), []);
    ws.emitFrame({
      type: 'event',
      event: { id: 'e-mem', type: 'conversation.members_added', data: { conversationId: 'c1', userIds: ['u3'] } },
    });
    await sync.idle();
    expect(qc.getQueryState(chatKeys.members(EPOCH, 'c1'))?.isInvalidated).toBe(true);

    // Debounced markRead advances from 4 -> 5.
    sync.markRead('c1');
    await new Promise((r) => setTimeout(r, 25));
    await sync.idle();
    const putReq = requests.find((r) => r.method === 'PUT' && r.path === '/v1/conversations/c1/read');
    expect(putReq?.body).toEqual({ lastReadSeq: 5 });
    expect(getConvs(qc).find((c) => c.id === 'c1')?.unreadCount).toBe(0);

    // Calling markRead again when loadedSeq === lastReadSeq sends no second PUT.
    const putCountBefore = requests.filter((r) => r.method === 'PUT').length;
    sync.markRead('c1');
    await new Promise((r) => setTimeout(r, 25));
    expect(requests.filter((r) => r.method === 'PUT').length).toBe(putCountBefore);

    sync.stop();
  });
});
