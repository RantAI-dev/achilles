import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { MeetingMessage, MeetingMessagePage } from '../../../../api/clients/meetings';
import { ApiError } from '../../../../api/errors';
import type { Transport, TransportRequest } from '../../../../api/http';
import type { WsState, WsTransport } from '../../../../api/ws';
import { meetingChatKey } from '../meetingChatLogCache';
import {
  markOwnPendingAddedByCatchUp,
  type MeetingMessageLog,
  type MeetingPendingMessage,
} from '../meetingChatSendQueue';
import {
  createMeetingChatSync,
  type MeetingChatTimers,
} from '../meetingChatSync';

const EPOCH = 1;
const MEETING_ID = 'm-1';
const SELF = 'u-self';
const OTHER = 'u-other';

function makeMsg(
  seq: number,
  overrides: Partial<MeetingMessage> = {}
): MeetingMessage {
  return {
    id: `mm-${seq}`,
    meetingId: MEETING_ID,
    sessionNumber: 1,
    seq,
    senderId: OTHER,
    body: `msg-${seq}`,
    createdAt: `2036-06-15T10:00:${String(seq).padStart(2, '0')}.000Z`,
    ...overrides,
  };
}

function frameOf(msg: MeetingMessage, eventId = `ev-${msg.id}`): unknown {
  return {
    type: 'event',
    event: {
      id: eventId,
      type: 'meeting.message_created',
      occurredAt: msg.createdAt,
      tenantId: 'org-1',
      data: { meetingId: msg.meetingId, message: msg },
    },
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

function createManualTimers(): {
  timers: MeetingChatTimers;
  pending: Array<{ ms: number; fn: () => void; cancelled: boolean }>;
  fireNext(): Promise<void>;
} {
  const pending: Array<{ ms: number; fn: () => void; cancelled: boolean }> = [];
  return {
    pending,
    timers: {
      schedule(fn, ms) {
        const entry = { ms, fn, cancelled: false };
        pending.push(entry);
        return entry;
      },
      cancel(handle) {
        (handle as { cancelled: boolean }).cancelled = true;
      },
    },
    async fireNext() {
      const next = pending.find((p) => !p.cancelled);
      if (!next) throw new Error('No pending timer');
      next.cancelled = true;
      next.fn();
      await Promise.resolve();
      await Promise.resolve();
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

describe('meetingChatSync', () => {
  it('crosses a legitimate gap (hidden session) with one afterSeq request and none for the next message', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const { transport, requests } = createScriptedTransport((req) => {
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
        return { data: [makeMsg(1), makeMsg(2)], nextCursor: null };
      }
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?afterSeq=2&limit=100`) {
        // Sessions 2..3 (seqs 3, 4) were hidden; server returns seq 5.
        return { data: [makeMsg(5, { sessionNumber: 4 })], nextCursor: null };
      }
      throw new Error(`unexpected ${req.path}`);
    });

    const sync = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
    });
    sync.start();
    await sync.idle();

    // Gap frame (seq 5 > loadedSeq 2 + 1) triggers catch-up and is not shown before it.
    ws.emitFrame(frameOf(makeMsg(5, { sessionNumber: 4 })));
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2]);
    await sync.idle();

    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 5]);
    expect(sync.getSnapshot().log.loadedSeq).toBe(5);
    // The gap frame is remembered and becomes live once the catch-up lands it.
    expect(sync.getSnapshot().lastLive?.message.seq).toBe(5);

    // Next message (seq 6) appends directly with NO extra afterSeq request.
    ws.emitFrame(frameOf(makeMsg(6, { sessionNumber: 4 })));
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 5, 6]);
    expect(sync.getSnapshot().lastLive?.message.seq).toBe(6);
    expect(requests.filter((r) => r.path.includes('afterSeq'))).toHaveLength(1);
    sync.stop();
  });

  it('catches up a frame during first load, and handles ready and resync over multiple pages without duplicates', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const firstLoad = deferred<MeetingMessagePage>();
    const afterSeqPaths: string[] = [];

    const { transport } = createScriptedTransport((req) => {
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
        return firstLoad.promise;
      }
      afterSeqPaths.push(req.path);
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?afterSeq=2&limit=100`) {
        return { data: [makeMsg(3)], nextCursor: null };
      }
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?afterSeq=3&limit=100`) {
        return { data: [makeMsg(4)], nextCursor: 'c-page2' };
      }
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?cursor=c-page2&limit=100`) {
        return { data: [makeMsg(4), makeMsg(5)], nextCursor: null };
      }
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?afterSeq=5&limit=100`) {
        return { data: [makeMsg(6)], nextCursor: null };
      }
      throw new Error(`unexpected ${req.path}`);
    });

    const sync = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
    });
    sync.start();

    // First `ready` while initial load is in flight must NOT start a second load or catch-up.
    ws.emitFrame({ type: 'ready' });
    // Frame landing mid-load sets dirty flag so catch-up runs right after first load.
    ws.emitFrame(frameOf(makeMsg(3)));
    firstLoad.resolve({ data: [makeMsg(1), makeMsg(2)], nextCursor: null });
    await sync.idle();

    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(afterSeqPaths).toEqual([`/v1/meetings/${MEETING_ID}/messages?afterSeq=2&limit=100`]);

    // Reconnect `ready` fetches two pages with no duplicates.
    ws.emitFrame({ type: 'ready' });
    await sync.idle();
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(sync.getSnapshot().lastLive).toBeNull();

    // `resync` fetches once from loadedSeq=5.
    ws.emitResync();
    await sync.idle();
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(afterSeqPaths).toEqual([
      `/v1/meetings/${MEETING_ID}/messages?afterSeq=2&limit=100`,
      `/v1/meetings/${MEETING_ID}/messages?afterSeq=3&limit=100`,
      `/v1/meetings/${MEETING_ID}/messages?cursor=c-page2&limit=100`,
      `/v1/meetings/${MEETING_ID}/messages?afterSeq=5&limit=100`,
    ]);
    sync.stop();
  });

  it('keeps the log in the query cache past the client gcTime while the meeting is open', async () => {
    const gcTimeMs = 20;
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: gcTimeMs } } });
    const ws = createFakeWs();
    const { transport } = createScriptedTransport((req) => {
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
        return { data: [makeMsg(1), makeMsg(2)], nextCursor: null };
      }
      throw new Error(`unexpected ${req.path}`);
    });

    const sync = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
    });
    sync.start();
    await sync.idle();

    // The log has no query observer, so the engine's setQueryData entry must survive its own gcTime.
    await new Promise((resolve) => setTimeout(resolve, gcTimeMs * 4 + 20));
    expect(qc.getQueryData(meetingChatKey(EPOCH, MEETING_ID))).toMatchObject({ loaded: true });
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2]);
    sync.stop();
  });

  it('reports a gap frame as live once the catch-up lands it, but not a message that came only by the catch-up', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const { transport } = createScriptedTransport((req) => {
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
        return { data: [makeMsg(1), makeMsg(2)], nextCursor: null };
      }
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?afterSeq=2&limit=100`) {
        // Seq 5 was framed (gap); seq 9 arrives only through this catch-up page.
        return {
          data: [makeMsg(5, { sessionNumber: 4 }), makeMsg(9, { sessionNumber: 4 })],
          nextCursor: null,
        };
      }
      throw new Error(`unexpected ${req.path}`);
    });

    const sync = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
    });
    sync.start();
    await sync.idle();

    ws.emitFrame(frameOf(makeMsg(5, { sessionNumber: 4 })));
    await sync.idle();

    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 5, 9]);
    expect(sync.getSnapshot().lastLive?.message.seq).toBe(5);

    // The next direct frame announces normally and supersedes it.
    ws.emitFrame(frameOf(makeMsg(10, { sessionNumber: 4 })));
    expect(sync.getSnapshot().lastLive?.message.seq).toBe(10);
    sync.stop();
  });

  it('reports the newest remembered gap frame as live after its catch-up, and forgets it on admission change', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    let pageCalls = 0;
    const { transport } = createScriptedTransport((req) => {
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
        pageCalls += 1;
        const page =
          pageCalls === 1
            ? [makeMsg(1), makeMsg(2)]
            : [
                makeMsg(1),
                makeMsg(2),
                makeMsg(5, { sessionNumber: 4 }),
                makeMsg(6, { sessionNumber: 4 }),
                makeMsg(7, { sessionNumber: 4 }),
              ];
        return { data: page, nextCursor: null };
      }
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?afterSeq=2&limit=100`) {
        return {
          data: [
            makeMsg(5, { sessionNumber: 4 }),
            makeMsg(6, { sessionNumber: 4 }),
            makeMsg(7, { sessionNumber: 4 }),
          ],
          nextCursor: null,
        };
      }
      // The second gap frame marks the running catch-up dirty, so one more pass runs.
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?afterSeq=7&limit=100`) {
        return { data: [], nextCursor: null };
      }
      throw new Error(`unexpected ${req.path}`);
    });

    const sync = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
    });
    sync.start();
    await sync.idle();

    // Two gap frames arrive before the catch-up runs; the newest one is remembered.
    ws.emitFrame(frameOf(makeMsg(5, { sessionNumber: 4 })));
    ws.emitFrame(frameOf(makeMsg(7, { sessionNumber: 4 }), 'ev-7'));
    await sync.idle();

    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 5, 6, 7]);
    expect(sync.getSnapshot().lastLive?.message.seq).toBe(7);

    // An admission change forgets the remembered frame; the reload never announces.
    sync.handleAdmissionChange('admitted');
    await sync.idle();
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 5, 6, 7]);
    expect(sync.getSnapshot().lastLive).toBeNull();
    sync.stop();
  });

  it('ready while the first load runs sets the dirty flag so one catch-up follows the load', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const firstLoad = deferred<MeetingMessagePage>();
    const afterSeqPaths: string[] = [];

    const { transport } = createScriptedTransport((req) => {
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
        return firstLoad.promise;
      }
      afterSeqPaths.push(req.path);
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?afterSeq=1&limit=100`) {
        return { data: [makeMsg(2)], nextCursor: null };
      }
      throw new Error(`unexpected ${req.path}`);
    });

    const sync = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
    });
    sync.start();

    ws.emitFrame({ type: 'ready' });
    firstLoad.resolve({ data: [makeMsg(1)], nextCursor: null });
    await sync.idle();

    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(afterSeqPaths).toEqual([`/v1/meetings/${MEETING_ID}/messages?afterSeq=1&limit=100`]);
    sync.stop();
  });

  it('ready and resync restart the first load after it failed, so the panel recovers by itself', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    let pageCalls = 0;

    const { transport } = createScriptedTransport((req) => {
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
        pageCalls += 1;
        if (pageCalls <= 2) {
          throw new ApiError({ status: 503, code: 'unavailable', message: 'down' });
        }
        return { data: [makeMsg(1), makeMsg(2)], nextCursor: null };
      }
      throw new Error(`unexpected ${req.path}`);
    });

    const sync = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
    });
    sync.start();
    await sync.idle();
    expect(sync.getSnapshot().status).toBe('error');

    ws.emitFrame({ type: 'ready' });
    await sync.idle();
    expect(sync.getSnapshot().status).toBe('error');

    ws.emitResync();
    await sync.idle();
    expect(sync.getSnapshot().status).toBe('ready');
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(pageCalls).toBe(3);
    sync.stop();
  });

  it('ready and resync request nothing for a rejected person or while blocked by a 404', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const requests: TransportRequest[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        requests.push(req);
        if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
          throw new ApiError({ status: 404, code: 'not_found', message: 'gone' });
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };

    const sync = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
    });
    sync.start('rejected');
    await sync.idle();
    ws.emitFrame({ type: 'ready' });
    ws.emitResync();
    await sync.idle();
    expect(requests).toHaveLength(0);
    sync.stop();

    const sync404 = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
    });
    sync404.start();
    await sync404.idle();
    const countAt404 = requests.length;
    expect(countAt404).toBe(1);
    expect(sync404.getSnapshot().status).toBe('error');

    ws.emitFrame({ type: 'ready' });
    ws.emitResync();
    await sync404.idle();
    expect(requests).toHaveLength(countAt404);

    sync404.recoverFrom404('admitted');
    await sync404.idle();
    expect(requests.length).toBeGreaterThan(countAt404);
    sync404.stop();
  });

  it('retries failed catch-up at 1s, 3s, then 10s, and stops retrying on non-retryable errors', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const manual = createManualTimers();
    let catchUpAttempts = 0;

    const { transport } = createScriptedTransport((req) => {
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
        return { data: [makeMsg(1)], nextCursor: null };
      }
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?afterSeq=1&limit=100`) {
        catchUpAttempts += 1;
        if (catchUpAttempts <= 4) {
          throw new ApiError({ status: 503, code: 'unavailable', message: 'busy' });
        }
        return { data: [makeMsg(3)], nextCursor: null };
      }
      throw new Error(`unexpected ${req.path}`);
    });

    const sync = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
      timers: manual.timers,
    });
    sync.start();
    await sync.idle();

    ws.emitFrame(frameOf(makeMsg(3)));
    await Promise.resolve();
    await Promise.resolve();
    expect(manual.pending.map((t) => t.ms)).toEqual([1000]);

    await manual.fireNext();
    expect(manual.pending.map((t) => t.ms)).toEqual([1000, 3000]);

    await manual.fireNext();
    expect(manual.pending.map((t) => t.ms)).toEqual([1000, 3000, 10_000]);

    await manual.fireNext();
    expect(manual.pending.map((t) => t.ms)).toEqual([1000, 3000, 10_000, 10_000]);

    await manual.fireNext();
    await sync.idle();
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 3]);
    sync.stop();
  });

  it('inserts a lower-seq frame with an unknown id, and drops lost sessions when returning to the page', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    let pageCalls = 0;

    const { transport } = createScriptedTransport((req) => {
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
        pageCalls += 1;
        if (pageCalls === 1) {
          return { data: [makeMsg(1), makeMsg(4), makeMsg(5)], nextCursor: null };
        }
        // On return, the user lost session holding seq 5.
        return { data: [makeMsg(1), makeMsg(4)], nextCursor: null };
      }
      throw new Error(`unexpected ${req.path}`);
    });

    const sync1 = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
    });
    sync1.start();
    await sync1.idle();

    // Lower seq (3 <= loadedSeq 5) with unknown id is inserted in seq order.
    ws.emitFrame(frameOf(makeMsg(3, { id: 'mm-late-3' })));
    expect(sync1.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 3, 4, 5]);
    sync1.stop();

    // Returning to the page replaces confirmed messages and loadedSeq (seq 5 is gone).
    const sync2 = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
    });
    sync2.start();
    await sync2.idle();
    expect(sync2.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 4]);
    expect(sync2.getSnapshot().log.loadedSeq).toBe(4);
    sync2.stop();
  });

  it('sends sequentially, fails followers when first fails for good, retries in order skipping conflict', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    let keySeq = 0;
    const postDeferred1 = deferred<MeetingMessage>();
    const postCalls: Array<{ key: string; body: string }> = [];
    let failFirstWithConflict = false;
    let refreshCalls = 0;

    const { transport } = createScriptedTransport((req) => {
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
        return { data: [], nextCursor: null };
      }
      if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/messages`) {
        const key = req.headers?.['Idempotency-Key'] ?? '';
        const body = (req.body as { body: string }).body;
        postCalls.push({ key, body });
        if (postCalls.length === 1) return postDeferred1.promise;
        if (failFirstWithConflict && body === 'first') {
          throw new ApiError({ status: 409, code: 'conflict', message: 'conflict' });
        }
        return makeMsg(postCalls.length, { senderId: SELF, body });
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    const sync = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
      newKey: () => `k-${++keySeq}`,
      sendRetryDelaysMs: [],
      onRefreshDetail: () => {
        refreshCalls += 1;
      },
    });
    sync.start();
    await sync.idle();

    sync.send('first');
    sync.send('second');

    // Second POST has NOT started while first is in flight.
    expect(postCalls).toEqual([{ key: 'k-1', body: 'first' }]);
    expect(sync.getSnapshot().unsent.map((u) => [u.key, u.status, u.hasStarted])).toEqual([
      ['k-1', 'sending', true],
      ['k-2', 'sending', false],
    ]);

    // First fails for good -> second is NOT sent and fails too.
    postDeferred1.reject(new ApiError({ status: 409, code: 'meeting_chat_disabled', message: 'off' }));
    await sync.idle();

    expect(postCalls).toHaveLength(1);
    expect(refreshCalls).toBe(1);
    expect(sync.getSnapshot().unsent).toEqual([
      {
        key: 'k-1',
        body: 'first',
        status: 'failed',
        reason: 'The host turned off chat.',
        canRetry: true,
        hasStarted: true,
      },
      {
        key: 'k-2',
        body: 'second',
        status: 'failed',
        reason: 'The host turned off chat.',
        canRetry: true,
        hasStarted: false,
      },
    ]);

    // Retry sends both in order with the same keys; if first gets conflict, it becomes non-retryable and is skipped on next retry.
    failFirstWithConflict = true;
    sync.retry();
    await sync.idle();

    expect(postCalls).toEqual([
      { key: 'k-1', body: 'first' },
      { key: 'k-1', body: 'first' },
    ]);
    expect(sync.getSnapshot().unsent[0]).toMatchObject({
      key: 'k-1',
      canRetry: false,
      reason: 'This message could not be sent. Remove it and write it again.',
    });
    expect(sync.getSnapshot().unsent[1]).toMatchObject({
      key: 'k-2',
      canRetry: true,
    });

    // Next retry skips conflict (k-1) and sends k-2 with its original key.
    sync.retry();
    await sync.idle();
    expect(postCalls[2]).toEqual({ key: 'k-2', body: 'second' });
    expect(sync.getSnapshot().unsent).toHaveLength(1);
    expect(sync.getSnapshot().unsent[0].key).toBe('k-1');

    sync.remove('k-1');
    expect(sync.getSnapshot().unsent).toEqual([]);
    sync.stop();
  });

  it('deduplicates a lost POST answer on retry and hides own pending row when frame arrives before POST answer', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    let keySeq = 0;
    const post1 = deferred<MeetingMessage>();
    const post2 = deferred<MeetingMessage>();
    let postAttempt = 0;

    const { transport } = createScriptedTransport((req) => {
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
        return { data: [], nextCursor: null };
      }
      if (req.method === 'POST') {
        postAttempt += 1;
        if (postAttempt === 1) return post1.promise;
        if (postAttempt === 2) {
          // Replay for k-1 returns the stored message with seq 1.
          return makeMsg(1, { id: 'mm-stored-1', senderId: SELF, body: 'lost answer' });
        }
        return post2.promise;
      }
      throw new Error(`unexpected ${req.path}`);
    });

    const sync = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
      newKey: () => `k-${++keySeq}`,
      sendRetryDelaysMs: [],
    });
    sync.start();
    await sync.idle();

    // Case 1: POST 1 fails with status 0 (lost answer); retry gets stored message -> one message.
    sync.send('lost answer');
    post1.reject(new ApiError({ status: 0, code: 'unavailable', message: 'net' }));
    await sync.idle();

    expect(sync.getSnapshot().unsent[0].reason).toBe('Not sent. Check your connection.');
    sync.retry();
    await sync.idle();
    expect(sync.getSnapshot().log.messages.map((m) => [m.id, m.seq])).toEqual([['mm-stored-1', 1]]);

    // Case 2: while second send is in flight, own live frame lands before POST answer -> shows one row.
    sync.send('before answer');
    await Promise.resolve();

    const msg2 = makeMsg(2, { id: 'mm-own-2', senderId: SELF, body: 'before answer' });
    ws.emitFrame(frameOf(msg2));
    // k-2's POST hasn't resolved yet, but the own frame matched it so unsent hides it (only one row shown).
    expect(sync.getSnapshot().log.messages.filter((m) => m.body === 'before answer')).toHaveLength(1);
    expect(sync.getSnapshot().unsent.filter((u) => u.body === 'before answer')).toHaveLength(0);
    expect(sync.getSnapshot().lastLive).toBeNull(); // own message never sets lastLive

    post2.resolve(msg2);
    await sync.idle();

    expect(sync.getSnapshot().log.messages.map((m) => [m.id, m.seq])).toEqual([
      ['mm-stored-1', 1],
      ['mm-own-2', 2],
    ]);
    expect(sync.getSnapshot().unsent).toEqual([]);
    sync.stop();
  });

  it('stop fails waiting and backoff sends with no more POSTs, coming back keeps order, and epoch change drops all', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const manual = createManualTimers();
    let keySeq = 0;
    const runningPost = deferred<MeetingMessage>();
    const postCalls: Array<{ key: string; body: string }> = [];

    const { transport } = createScriptedTransport((req) => {
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
        return { data: [], nextCursor: null };
      }
      if (req.method === 'POST') {
        const key = req.headers?.['Idempotency-Key'] ?? '';
        const body = (req.body as { body: string }).body;
        postCalls.push({ key, body });
        if (postCalls.length === 1) return runningPost.promise;
        if (postCalls.length === 2) {
          throw new ApiError({ status: 500, code: 'internal', message: 'oops' });
        }
        return makeMsg(postCalls.length, { senderId: SELF, body });
      }
      throw new Error(`unexpected ${req.path}`);
    });

    // Part A: stop while one is in backoff and another is waiting -> both immediately fail with "Not sent."
    const syncBackoff = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
      newKey: () => `kb-${++keySeq}`,
      sendRetryDelaysMs: [500, 2000],
      timers: manual.timers,
    });
    syncBackoff.start();
    await syncBackoff.idle();

    // Make first call fail immediately (call #2 after we use call #1 below? Actually let's test running first, then backoff).
    syncBackoff.send('run-1');
    syncBackoff.send('wait-2');
    expect(postCalls).toHaveLength(1); // run-1 is in flight, wait-2 is waiting

    syncBackoff.stop();
    // Waiting item is immediately failed; nothing new sends after stop.
    expect(syncBackoff.getSnapshot().unsent).toEqual([
      {
        key: 'kb-1',
        body: 'run-1',
        status: 'sending',
        reason: null,
        canRetry: true,
        hasStarted: true,
      },
      {
        key: 'kb-2',
        body: 'wait-2',
        status: 'failed',
        reason: 'Not sent.',
        canRetry: true,
        hasStarted: false,
      },
    ]);

    // Come straight back to the same meeting & epoch while run-1 is STILL running, and retry wait-2!
    const syncBack = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
      newKey: () => `kb-${++keySeq}`,
      sendRetryDelaysMs: [500, 2000],
      timers: manual.timers,
    });
    syncBack.start();
    syncBack.retry(); // kb-2 wants to send, but MUST wait for kb-1's running POST!
    await Promise.resolve();
    expect(postCalls).toHaveLength(1); // kb-2 did NOT overtake kb-1!

    // Now run-1 finishes -> updates the log, then kb-2 starts and hits 500 -> enters 500ms backoff.
    runningPost.resolve(makeMsg(1, { id: 'mm-run-1', senderId: SELF, body: 'run-1' }));
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(postCalls.map((c) => c.key)).toEqual(['kb-1', 'kb-2']);
    syncBack.send('wait-3'); // waiting behind kb-2 in backoff!
    expect(manual.pending.some((t) => !t.cancelled && t.ms === 500)).toBe(true);

    // Stop while kb-2 is in backoff and wait-3 is waiting -> NO row stays 'sending'!
    syncBack.stop();
    await syncBack.idle();
    expect(syncBack.getSnapshot().unsent.every((u) => u.status === 'failed')).toBe(true);
    expect(syncBack.getSnapshot().unsent.map((u) => [u.key, u.reason])).toEqual([
      ['kb-2', 'Not sent.'],
      ['kb-3', 'Not sent.'],
    ]);
    // Firing any remaining timers sends nothing after stop.
    for (const entry of manual.pending) {
      if (!entry.cancelled) entry.fn();
    }
    await Promise.resolve();
    expect(postCalls).toHaveLength(2);

    // Epoch change drops everything (empty log, no pending).
    const syncNextEpoch = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH + 1,
      meetingId: MEETING_ID,
      selfUserId: SELF,
      timers: manual.timers,
    });
    syncNextEpoch.start();
    await syncNextEpoch.idle();
    expect(qc.getQueryData(meetingChatKey(EPOCH + 1, MEETING_ID))).toMatchObject({
      messages: [],
      pending: [],
    });
    expect(syncNextEpoch.getSnapshot().unsent).toEqual([]);
    syncNextEpoch.stop();
  });

  it('marks an own message added by a catch-up as matching its unanswered POST', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    let keySeq = 0;
    const post = deferred<MeetingMessage>();
    const { transport } = createScriptedTransport((req) => {
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?limit=100`) {
        return { data: [makeMsg(1)], nextCursor: null };
      }
      if (req.path === `/v1/meetings/${MEETING_ID}/messages?afterSeq=1&limit=100`) {
        return {
          data: [makeMsg(2, { senderId: SELF, body: 'in flight' }), makeMsg(3)],
          nextCursor: null,
        };
      }
      if (req.method === 'POST') {
        return post.promise;
      }
      throw new Error(`unexpected ${req.method} ${req.path}`);
    });

    const sync = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
      newKey: () => `k-${++keySeq}`,
      sendRetryDelaysMs: [],
    });
    sync.start();
    await sync.idle();

    sync.send('in flight');
    await Promise.resolve();
    expect(sync.getSnapshot().unsent).toEqual([
      {
        key: 'k-1',
        body: 'in flight',
        status: 'sending',
        reason: null,
        canRetry: true,
        hasStarted: true,
      },
    ]);

    // A gap frame (seq 3 > 1 + 1) starts the catch-up; its page carries the own message.
    ws.emitFrame(frameOf(makeMsg(3)));
    // idle() would wait for the unanswered POST, so flush the catch-up by polling instead.
    for (let i = 0; i < 50 && sync.getSnapshot().unsent.length > 0; i += 1) {
      await Promise.resolve();
    }

    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(sync.getSnapshot().unsent).toEqual([]);

    post.resolve(makeMsg(2, { senderId: SELF, body: 'in flight' }));
    await sync.idle();
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(sync.getSnapshot().unsent).toEqual([]);
    sync.stop();
  });

  it('shows one row when every answer of a send is lost and the own frame comes after the failure', async () => {
    const ws = createFakeWs();
    const { transport } = createScriptedTransport((req) => {
      if (req.method === 'POST') throw new ApiError({ status: 0, code: 'unavailable', message: 'net' });
      return { data: [], nextCursor: null };
    });
    const sync = createMeetingChatSync({
      transport,
      ws,
      queryClient: new QueryClient(),
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
      newKey: () => 'k-1',
      sendRetryDelaysMs: [],
    });
    sync.start();
    await sync.idle();
    sync.send('mine');
    await sync.idle();
    expect(sync.getSnapshot().unsent.map((u) => u.status)).toEqual(['failed']);

    ws.emitFrame(frameOf(makeMsg(1, { senderId: SELF, body: 'mine' })));
    expect(sync.getSnapshot().log.messages.map((m) => m.body)).toEqual(['mine']);
    expect(sync.getSnapshot().unsent).toEqual([]);
    sync.stop();
  });

  it('coming back to the page ends the failed row of a send the server stored, not one with an older twin', async () => {
    const twin = makeMsg(1, { senderId: SELF, body: 'twin' });
    let stored: MeetingMessage[] = [twin];
    let keySeq = 0;
    const queryClient = new QueryClient();
    const { transport } = createScriptedTransport((req) => {
      if (req.method === 'POST') throw new ApiError({ status: 0, code: 'unavailable', message: 'net' });
      return { data: [...stored].reverse(), nextCursor: null };
    });
    const open = () => {
      const sync = createMeetingChatSync({
        transport,
        ws: createFakeWs(),
        queryClient,
        epoch: EPOCH,
        meetingId: MEETING_ID,
        selfUserId: SELF,
        newKey: () => `k-${++keySeq}`,
        sendRetryDelaysMs: [],
      });
      sync.start();
      return sync;
    };
    const first = open();
    await first.idle();
    first.send('mine');
    await first.idle();
    first.send('twin');
    await first.idle();
    expect(first.getSnapshot().unsent.map((u) => u.body)).toEqual(['mine', 'twin']);
    first.stop();

    stored = [twin, makeMsg(2, { senderId: SELF, body: 'mine' })];
    const second = open();
    await second.idle();
    expect(second.getSnapshot().log.messages.map((m) => m.body)).toEqual(['twin', 'mine']);
    expect(second.getSnapshot().unsent.map((u) => u.body)).toEqual(['twin']);
    second.stop();
  });
});

describe('markOwnPendingAddedByCatchUp', () => {
  const pendingRow = (overrides: Partial<MeetingPendingMessage> = {}): MeetingPendingMessage => ({
    key: 'k-1',
    body: 'hello',
    status: 'sending',
    retryable: true,
    reason: null,
    hasStarted: true,
    ...overrides,
  });

  const logWith = (
    messages: MeetingMessage[],
    pending: MeetingPendingMessage[]
  ): MeetingMessageLog => ({
    messages,
    loadedSeq: 0,
    olderCursor: null,
    hasOlder: false,
    pending,
    loaded: true,
  });

  it('marks the oldest started sending row per added own message, once per message', () => {
    const log = logWith([], [
      pendingRow({ key: 'k-1' }),
      pendingRow({ key: 'k-2', hasStarted: false }),
      pendingRow({ key: 'k-3', body: 'other' }),
    ]);
    const page = [
      makeMsg(2, { senderId: SELF, body: 'hello' }),
      makeMsg(3, { senderId: SELF, body: 'hello' }),
    ];
    const next = markOwnPendingAddedByCatchUp(log, page, SELF);
    expect(next.pending.map((p) => [p.key, p.confirmedByFrame])).toEqual([
      ['k-1', true],
      ['k-2', undefined],
      ['k-3', undefined],
    ]);
    expect(next.messages).toBe(log.messages);
  });

  it('drops a failed row whose answer was lost, but keeps a refused or never started one', () => {
    const log = logWith([], [
      pendingRow({ key: 'refused', status: 'failed', retryable: false }),
      pendingRow({ key: 'waiting', status: 'failed', hasStarted: false }),
      pendingRow({ key: 'lost', status: 'failed' }),
    ]);
    const next = markOwnPendingAddedByCatchUp(log, [makeMsg(2, { senderId: SELF, body: 'hello' })], SELF);
    expect(next.pending.map((p) => p.key)).toEqual(['refused', 'waiting']);
  });

  it('skips messages already in the log and messages from others, returning the same log then', () => {
    const inLog = makeMsg(2, { senderId: SELF, body: 'hello' });
    const log = logWith([inLog], [pendingRow()]);
    const page = [inLog, makeMsg(3, { senderId: OTHER, body: 'hello' })];
    expect(markOwnPendingAddedByCatchUp(log, page, SELF)).toBe(log);
  });
});
