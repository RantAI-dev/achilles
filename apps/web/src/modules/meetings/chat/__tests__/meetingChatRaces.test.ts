import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { MeetingMessage, MeetingMessagePage } from '../../../../api/clients/meetings';
import { ApiError } from '../../../../api/errors';
import type { Transport, TransportRequest } from '../../../../api/http';
import type { WsState, WsTransport } from '../../../../api/ws';
import { resetAllStores } from '../../../../store/resetRegistry';
import { mergeSoftVerifiedLog } from '../meetingChatLoader';
import { createMeetingChatSync, type MeetingChatTimers } from '../meetingChatSync';

const EPOCH = 1;
const MEETING_ID = 'm-races-1';
const SELF = 'u-self';
const OTHER = 'u-other';
const LIVE_1 = 'live:2036-06-15T10:00:00.000Z';
const LIVE_2 = 'live:2036-06-15T11:00:00.000Z';
const NOT_LIVE = 'not-live';

function makeMsg(seq: number, overrides: Partial<MeetingMessage> = {}): MeetingMessage {
  return {
    id: `mr-${seq}`,
    meetingId: MEETING_ID,
    sessionNumber: 1,
    seq,
    senderId: OTHER,
    body: `msg-${seq}`,
    createdAt: `2036-06-15T10:00:${String(seq % 60).padStart(2, '0')}.000Z`,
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

function createFakeWs(): WsTransport & { emitFrame(frame: unknown): void; emitResync(): void } {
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

function isLatestGet(req: TransportRequest): boolean {
  return (
    req.method === 'GET' &&
    req.path.startsWith(`/v1/meetings/${MEETING_ID}/messages?`) &&
    !req.path.includes('cursor=') &&
    !req.path.includes('afterSeq=')
  );
}

function makeSync(transport: Transport, ws: WsTransport, qc: QueryClient, extra = {}) {
  return createMeetingChatSync({
    transport,
    ws,
    queryClient: qc,
    epoch: EPOCH,
    meetingId: MEETING_ID,
    selfUserId: SELF,
    ...extra,
  });
}

describe('meetingChatRaces', () => {
  it('soft check failing with a non-retryable error drops confirmed messages, keeps unsent rows, and reload recovers', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    let latestCalls = 0;
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (isLatestGet(req)) {
          latestCalls += 1;
          if (latestCalls === 1) {
            return { data: [makeMsg(1), makeMsg(2)], nextCursor: null } as T;
          }
          if (latestCalls === 2) {
            throw new ApiError({ status: 400, code: 'invalid_request', message: 'bad' });
          }
          return { data: [makeMsg(7, { sessionNumber: 2 })], nextCursor: null } as T;
        }
        if (req.method === 'POST') {
          throw new ApiError({ status: 503, code: 'unavailable', message: 'net' });
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };
    let keySeq = 0;
    const sync = makeSync(transport, ws, qc, {
      newKey: () => `k-${++keySeq}`,
      sendRetryDelaysMs: [],
    });
    sync.start('admitted', LIVE_1);
    await sync.idle();
    sync.send('mine-unsent');
    await sync.idle();
    expect(sync.getSnapshot().unsent.map((u) => u.body)).toEqual(['mine-unsent']);

    ws.emitFrame(frameOf(makeMsg(3)));
    expect(sync.getSnapshot().lastLive?.message.seq).toBe(3);

    sync.handleAdmissionChange('admitted', LIVE_2);
    await sync.idle();

    expect(sync.getSnapshot().log.messages).toEqual([]);
    expect(sync.getSnapshot().lastLive).toBeNull();
    expect(sync.getSnapshot().unsent.map((u) => u.body)).toEqual(['mine-unsent']);
    expect(sync.getSnapshot().status).toBe('error');

    sync.reload();
    await sync.idle();
    expect(sync.getSnapshot().status).toBe('ready');
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([7]);

    ws.emitFrame(frameOf(makeMsg(8, { sessionNumber: 2 })));
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([7, 8]);
    expect(sync.getSnapshot().lastLive?.message.seq).toBe(8);
    sync.stop();
  });

  it('mergeSoftVerifiedLog keeps only messages below the page whose session occurs in the page', () => {
    const logOf = (rows: Array<[number, number]>, olderCursor: string | null) => ({
      messages: rows.map(([seq, sessionNumber]) => makeMsg(seq, { sessionNumber })),
      loadedSeq: rows[rows.length - 1][0],
      olderCursor,
      hasOlder: olderCursor !== null,
      pending: [],
      loaded: true,
    });

    // Session 1 is absent from the page: its messages below the page go, cursor follows the page.
    const partial = mergeSoftVerifiedLog(
      logOf(
        [
          [1, 1],
          [2, 2],
          [3, 2],
          [4, 3],
        ],
        'old-cur'
      ),
      {
        data: [makeMsg(3, { sessionNumber: 2 }), makeMsg(4, { sessionNumber: 3 }), makeMsg(5, { sessionNumber: 3 })],
        nextCursor: 'page-cur',
      },
      SELF
    );
    expect(partial.messages.map((m) => m.seq)).toEqual([2, 3, 4, 5]);
    expect(partial.olderCursor).toBe('page-cur');
    expect(partial.hasOlder).toBe(true);

    // Nothing had to go: the old cursor stays.
    const kept = mergeSoftVerifiedLog(
      logOf(
        [
          [1, 2],
          [2, 2],
          [3, 2],
        ],
        'old-cur'
      ),
      {
        data: [makeMsg(2, { sessionNumber: 2 }), makeMsg(3, { sessionNumber: 2 }), makeMsg(4, { sessionNumber: 3 })],
        nextCursor: 'page-cur',
      },
      SELF
    );
    expect(kept.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(kept.olderCursor).toBe('old-cur');
    expect(kept.hasOlder).toBe(true);
  });

  it('after a partial soft-verify merge, loading older gives every readable message once in order', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    let latestCalls = 0;
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.path.includes('cursor=cur-3')) {
          return {
            data: [makeMsg(2, { sessionNumber: 2 }), makeMsg(3, { sessionNumber: 2 })],
            nextCursor: null,
          } as T;
        }
        if (isLatestGet(req)) {
          latestCalls += 1;
          if (latestCalls === 1) {
            return {
              data: [
                makeMsg(1, { sessionNumber: 1 }),
                makeMsg(2, { sessionNumber: 2 }),
                makeMsg(3, { sessionNumber: 2 }),
                makeMsg(4, { sessionNumber: 3 }),
              ],
              nextCursor: null,
            } as T;
          }
          return {
            data: [
              makeMsg(3, { sessionNumber: 2 }),
              makeMsg(4, { sessionNumber: 3 }),
              makeMsg(5, { sessionNumber: 3 }),
            ],
            nextCursor: 'cur-3',
          } as T;
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };
    const sync = makeSync(transport, ws, qc);
    sync.start('admitted', LIVE_1);
    await sync.idle();

    sync.handleAdmissionChange('admitted', LIVE_2);
    await sync.idle();
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([2, 3, 4, 5]);
    expect(sync.getSnapshot().log.olderCursor).toBe('cur-3');

    await sync.loadOlder();
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([2, 3, 4, 5]);
    sync.stop();
  });

  it('during a soft check a late frame at or below loadedSeq is not remembered but still marks dirty', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    const verifyPage = deferred<MeetingMessagePage>();
    const afterSeqCalls: string[] = [];
    let latestCalls = 0;
    const lateMsg = makeMsg(2, { id: 'mr-late-2', body: 'late-gap-fill' });
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.path.includes('afterSeq=')) {
          afterSeqCalls.push(req.path);
          return { data: [], nextCursor: null } as T;
        }
        if (isLatestGet(req)) {
          latestCalls += 1;
          if (latestCalls === 1) {
            return { data: [makeMsg(1), makeMsg(2)], nextCursor: null } as T;
          }
          return verifyPage.promise as T;
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };
    const sync = makeSync(transport, ws, qc);
    sync.start('admitted', LIVE_1);
    await sync.idle();

    sync.handleAdmissionChange('admitted', LIVE_2);
    ws.emitFrame(frameOf(lateMsg));
    expect(sync.getSnapshot().lastLive).toBeNull();

    verifyPage.resolve({
      data: [makeMsg(1), lateMsg, makeMsg(3, { sessionNumber: 2 })],
      nextCursor: null,
    });
    await sync.idle();

    expect(sync.getSnapshot().log.messages.map((m) => m.id)).toEqual(['mr-1', 'mr-late-2', 'mr-3']);
    expect(sync.getSnapshot().lastLive).toBeNull();
    expect(afterSeqCalls).toHaveLength(1);
    sync.stop();
  });

  it('row removed in the same tick its backoff is cancelled does not strand later sending rows', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    const manual = createManualTimers();
    const postBodies: string[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (isLatestGet(req)) {
          return { data: [makeMsg(1)], nextCursor: null } as T;
        }
        if (req.method === 'POST') {
          const body = (req.body as { body: string }).body;
          postBodies.push(body);
          if (postBodies.length === 1) {
            throw new ApiError({ status: 503, code: 'unavailable', message: 'busy' });
          }
          return makeMsg(2, { senderId: SELF, body }) as T;
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };
    let keySeq = 0;
    const sync = makeSync(transport, ws, qc, {
      newKey: () => `k-${++keySeq}`,
      sendRetryDelaysMs: [500],
      timers: manual.timers,
    });
    sync.start('admitted', LIVE_1);
    await sync.idle();

    sync.send('row-a');
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    expect(manual.pending.some((t) => !t.cancelled && t.ms === 500)).toBe(true);
    sync.send('row-b');

    // Same tick: the session change cancels the backoff sleep, then row-a is removed.
    sync.handleAdmissionChange('admitted', LIVE_2);
    sync.remove('k-1');
    await sync.idle();

    expect(postBodies).toEqual(['row-a', 'row-b']);
    expect(sync.getSnapshot().unsent).toEqual([]);
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(sync.getSnapshot().log.pending.every((p) => p.status !== 'sending')).toBe(true);
    sync.stop();
  });

  it('mergeSoftVerifiedLog ends unsent rows only for page messages newer than loadedSeq', () => {
    const prev = {
      messages: [makeMsg(1), makeMsg(5)],
      loadedSeq: 5,
      olderCursor: null,
      hasOlder: false,
      pending: [
        { key: 'k-old', body: 'old-hi', status: 'sending' as const, retryable: true, reason: null, hasStarted: true },
        { key: 'k-new', body: 'new-hi', status: 'sending' as const, retryable: true, reason: null, hasStarted: true },
      ],
      loaded: true,
    };
    const next = mergeSoftVerifiedLog(
      prev,
      {
        data: [
          makeMsg(3, { id: 'mr-own-3', senderId: SELF, body: 'old-hi' }),
          makeMsg(6, { id: 'mr-own-6', senderId: SELF, body: 'new-hi' }),
        ],
        nextCursor: null,
      },
      SELF
    );
    expect(next.pending.map((p) => [p.key, p.confirmedByFrame])).toEqual([
      ['k-old', undefined],
      ['k-new', true],
    ]);
  });

  it('loadLatest ends a soft check waiting for its retry without another request or write', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    const manual = createManualTimers();
    let latestCalls = 0;
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (isLatestGet(req)) {
          latestCalls += 1;
          if (latestCalls === 1) return { data: [makeMsg(1)], nextCursor: null } as T;
          if (latestCalls === 2) {
            throw new ApiError({ status: 503, code: 'unavailable', message: 'busy' });
          }
          if (latestCalls === 3) {
            return { data: [makeMsg(9, { sessionNumber: 2 })], nextCursor: null } as T;
          }
          return { data: [makeMsg(1)], nextCursor: null } as T;
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };
    const sync = makeSync(transport, ws, qc, { timers: manual.timers });
    sync.start('admitted', LIVE_1);
    await sync.idle();

    sync.handleAdmissionChange('admitted', LIVE_2);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    expect(manual.pending.map((t) => t.ms)).toEqual([1000]);

    await sync.loadLatest();
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([9]);
    expect(latestCalls).toBe(3);

    if (manual.pending.some((t) => !t.cancelled)) await manual.fireNext();
    await sync.idle();
    expect(latestCalls).toBe(3);
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([9]);
    expect(sync.getSnapshot().status).toBe('ready');
    sync.stop();
  });

  it('frame-confirmed row whose POST finally fails is removed; followers fail visibly and retry first', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    const postA = deferred<MeetingMessage>();
    const postBodies: string[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (isLatestGet(req)) {
          return { data: [makeMsg(1)], nextCursor: null } as T;
        }
        if (req.method === 'POST') {
          const body = (req.body as { body: string }).body;
          postBodies.push(body);
          if (postBodies.length === 1) return postA.promise as T;
          return makeMsg(3, { senderId: SELF, body }) as T;
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };
    let keySeq = 0;
    const sync = makeSync(transport, ws, qc, {
      newKey: () => `k-${++keySeq}`,
      sendRetryDelaysMs: [],
    });
    sync.start('admitted', LIVE_1);
    await sync.idle();

    sync.send('mine');
    sync.send('behind');
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    ws.emitFrame(frameOf(makeMsg(2, { senderId: SELF, body: 'mine' })));
    expect(
      sync.getSnapshot().log.pending.map((p) => [p.key, p.confirmedByFrame])
    ).toEqual([
      ['k-1', true],
      ['k-2', undefined],
    ]);

    postA.reject(new ApiError({ status: 400, code: 'invalid_request', message: 'bad' }));
    await sync.idle();

    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(sync.getSnapshot().log.pending.map((p) => p.key)).toEqual(['k-2']);
    expect(sync.getSnapshot().unsent).toEqual([
      expect.objectContaining({ key: 'k-2', status: 'failed', reason: 'Not sent.', canRetry: true }),
    ]);

    sync.retry();
    await sync.idle();
    expect(postBodies).toEqual(['mine', 'behind']);
    expect(sync.getSnapshot().log.messages.map((m) => m.body)).toEqual(['msg-1', 'mine', 'behind']);
    sync.stop();
  });

  it('retryable POST failure from before an access change fails its row without retrying by itself', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    const manual = createManualTimers();
    const post = deferred<MeetingMessage>();
    const postBodies: string[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (isLatestGet(req)) {
          return { data: [makeMsg(1)], nextCursor: null } as T;
        }
        if (req.method === 'POST') {
          const body = (req.body as { body: string }).body;
          postBodies.push(body);
          if (postBodies.length === 1) return post.promise as T;
          return makeMsg(2, { senderId: SELF, body }) as T;
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };
    let keySeq = 0;
    const sync = makeSync(transport, ws, qc, {
      newKey: () => `k-${++keySeq}`,
      sendRetryDelaysMs: [500],
      timers: manual.timers,
    });
    sync.start('admitted', LIVE_1);
    await sync.idle();

    sync.send('mine');
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(postBodies).toEqual(['mine']);

    // Access change bumps the generation the in-flight POST started under; its row stays.
    sync.handleAdmissionChange('waiting');
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    post.reject(new ApiError({ status: 503, code: 'unavailable', message: 'busy' }));
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await sync.idle();

    expect(sync.getSnapshot().unsent).toEqual([
      expect.objectContaining({
        key: 'k-1',
        status: 'failed',
        canRetry: true,
        reason: 'Meetings are not available right now.',
      }),
    ]);

    if (manual.pending.some((t) => !t.cancelled)) await manual.fireNext();
    await sync.idle();
    expect(postBodies).toEqual(['mine']);
    sync.stop();
  });

  it('a frame remembered during a failed check is never announced after a reload', async () => {
    resetAllStores();
    const ws = createFakeWs();
    const check = deferred<MeetingMessagePage>();
    let latestCalls = 0;
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (isLatestGet(req)) {
          latestCalls += 1;
          if (latestCalls === 1) return { data: [makeMsg(1)], nextCursor: null } as T;
          if (latestCalls === 2) return (await check.promise) as T;
          return { data: [1, 2, 3, 4].map((n) => makeMsg(n)), nextCursor: null } as T;
        }
        return { data: [], nextCursor: null } as T;
      },
    };
    const sync = makeSync(transport, ws, new QueryClient());
    sync.start('admitted', LIVE_1);
    await sync.idle();
    sync.handleAdmissionChange('admitted', LIVE_2);
    ws.emitFrame(frameOf(makeMsg(3)));
    check.reject(new ApiError({ status: 403, code: 'forbidden', message: 'no' }));
    await sync.idle();
    sync.reload();
    await sync.idle();
    ws.emitResync();
    await sync.idle();
    expect(sync.getSnapshot().log.loadedSeq).toBe(4);
    expect(sync.getSnapshot().lastLive).toBeNull();
    sync.stop();
  });

  it('loadLatest that replaces a check and fails shows no unchecked message', async () => {
    resetAllStores();
    const ws = createFakeWs();
    const manual = createManualTimers();
    let latestCalls = 0;
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (isLatestGet(req) && ++latestCalls === 1) {
          return { data: [makeMsg(1)], nextCursor: null } as T;
        }
        throw new ApiError({ status: 503, code: 'unavailable', message: 'busy' });
      },
    };
    const sync = makeSync(transport, ws, new QueryClient(), { timers: manual.timers });
    sync.start('admitted', LIVE_1);
    await sync.idle();
    ws.emitFrame(frameOf(makeMsg(2)));
    sync.handleAdmissionChange('admitted', LIVE_2);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await sync.loadLatest();
    expect(sync.getSnapshot().status).toBe('error');
    expect(sync.getSnapshot().log.messages).toEqual([]);
    expect(sync.getSnapshot().lastLive).toBeNull();
    sync.stop();
  });

  it('a late own frame from before the loaded page leaves an unsent row with the same text', async () => {
    resetAllStores();
    const ws = createFakeWs();
    const post = deferred<MeetingMessage>();
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'POST') return (await post.promise) as T;
        return { data: [makeMsg(60), makeMsg(61)], nextCursor: 'older' } as T;
      },
    };
    const sync = makeSync(transport, ws, new QueryClient());
    sync.start('admitted', LIVE_1);
    await sync.idle();
    sync.send('ok');
    ws.emitFrame(frameOf(makeMsg(5, { senderId: SELF, body: 'ok' })));
    expect(sync.getSnapshot().unsent.map((u) => u.body)).toEqual(['ok']);
    post.resolve(makeMsg(62, { senderId: SELF, body: 'ok' }));
    await sync.idle();
    expect(sync.getSnapshot().unsent).toEqual([]);
    sync.stop();
  });
});
