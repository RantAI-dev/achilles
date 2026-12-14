import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { MeetingMessage, MeetingMessagePage } from '../../../../api/clients/meetings';
import { ApiError } from '../../../../api/errors';
import type { Transport, TransportRequest } from '../../../../api/http';
import type { WsState, WsTransport } from '../../../../api/ws';
import { resetAllStores } from '../../../../store/resetRegistry';
import { getDraftSnapshot, setDraftText } from '../../../chat/state/composerDrafts';
import { PAGE_LIMIT } from '../meetingChatCatchUp';
import { meetingDraftKey } from '../meetingChatRows';
import { mergeSoftVerifiedLog } from '../meetingChatLoader';
import { createMeetingChatSync, type MeetingChatTimers } from '../meetingChatSync';

const EPOCH = 1;
const MEETING_ID = 'm-verify-1';
const SELF = 'u-self';
const OTHER = 'u-other';
const LIVE_1 = 'live:2036-06-15T10:00:00.000Z';
const LIVE_2 = 'live:2036-06-15T11:00:00.000Z';
const NOT_LIVE = 'not-live';

function makeMsg(seq: number, overrides: Partial<MeetingMessage> = {}): MeetingMessage {
  return {
    id: `mv-${seq}`,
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

function createFakeWs(): WsTransport & {
  emitFrame(frame: unknown): void;
  emitResync(): void;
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

describe('meetingChatSync soft verification', () => {
  it('replaces log with page and clears lastLive on lost session while keeping unsent rows and draft', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    let latestCalls = 0;

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (isLatestGet(req)) {
          latestCalls += 1;
          if (latestCalls === 1) {
            return { data: [makeMsg(1, { sessionNumber: 1 })], nextCursor: null } as T;
          }
          // Session 2 was lost: server returns only session 1.
          return {
            data: [
              makeMsg(1, { sessionNumber: 1 }),
              makeMsg(4, { sessionNumber: 1, senderId: SELF, body: 'stored-own' }),
            ],
            nextCursor: null,
          } as T;
        }
        if (req.method === 'POST') {
          throw new ApiError({ status: 0, code: 'unavailable', message: 'net' });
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
      newKey: (() => {
        let i = 0;
        return () => `k-${++i}`;
      })(),
      sendRetryDelaysMs: [],
    });
    sync.start('admitted', LIVE_2);
    await sync.idle();

    // Receive live message in session 2, plus one failed unsent row, one stored-in-page unsent row, and draft.
    ws.emitFrame(frameOf(makeMsg(2, { sessionNumber: 2 })));
    expect(sync.getSnapshot().lastLive?.message.seq).toBe(2);

    const draftKey = meetingDraftKey(SELF, MEETING_ID);
    setDraftText(draftKey, 'keep draft across session change');
    sync.send('stored-own');
    await sync.idle();
    sync.send('still-unsent');
    await sync.idle();

    sync.handleAdmissionChange('admitted', NOT_LIVE);
    expect(sync.getSnapshot().status).toBe('ready');
    await sync.idle();

    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 4]);
    expect(sync.getSnapshot().lastLive).toBeNull();
    expect(sync.getSnapshot().unsent.map((u) => u.body)).toEqual(['still-unsent']);
    expect(getDraftSnapshot(draftKey).text).toBe('keep draft across session change');
    sync.stop();
  });

  it('normal end keeps older loaded pages and cursor with no loading status in between', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    const statuses: Array<string> = [];
    const page1 = [makeMsg(3, { sessionNumber: 1 }), makeMsg(4, { sessionNumber: 1 })];
    const olderPage = [makeMsg(1, { sessionNumber: 1 }), makeMsg(2, { sessionNumber: 1 })];
    const verifyDeferred = deferred<MeetingMessagePage>();
    let latestCalls = 0;

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (isLatestGet(req)) {
          latestCalls += 1;
          if (latestCalls === 1) return { data: page1, nextCursor: 'cur-older' } as T;
          return verifyDeferred.promise as T;
        }
        if (req.path.includes('cursor=cur-older')) {
          return { data: olderPage, nextCursor: null } as T;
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
    const unsub = sync.subscribe(() => {
      statuses.push(sync.getSnapshot().status);
    });
    sync.start('admitted', LIVE_1);
    await sync.idle();
    await sync.loadOlder();
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(sync.getSnapshot().log.hasOlder).toBe(false);

    ws.emitFrame(frameOf(makeMsg(5, { sessionNumber: 1 })));
    expect(sync.getSnapshot().lastLive?.message.seq).toBe(5);
    statuses.length = 0;

    // Normal end: status never enters 'loading', screen keeps all 5 messages.
    sync.handleAdmissionChange('pending', NOT_LIVE);
    expect(statuses.includes('loading')).toBe(false);
    expect(sync.getSnapshot().status).toBe('ready');
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);

    verifyDeferred.resolve({
      data: [makeMsg(4, { sessionNumber: 1 }), makeMsg(5, { sessionNumber: 1 })],
      nextCursor: 'cur-4',
    });
    await sync.idle();

    expect(statuses.includes('loading')).toBe(false);
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(sync.getSnapshot().log.hasOlder).toBe(false);
    expect(sync.getSnapshot().log.olderCursor).toBeNull();
    expect(sync.getSnapshot().lastLive?.message.seq).toBe(5);
    unsub();
    sync.stop();
  });

  it('reconnect into next session with more than a page of new messages replaces log with newest page', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    let latestCalls = 0;
    const nextSessionPage = Array.from({ length: PAGE_LIMIT }, (_, idx) =>
      makeMsg(100 + idx, { sessionNumber: 2 })
    );

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (isLatestGet(req)) {
          latestCalls += 1;
          if (latestCalls === 1) {
            return { data: [makeMsg(1, { sessionNumber: 1 }), makeMsg(2, { sessionNumber: 1 })], nextCursor: null } as T;
          }
          return { data: nextSessionPage, nextCursor: 'cur-100' } as T;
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
    sync.start('admitted', LIVE_1);
    await sync.idle();

    sync.handleAdmissionChange('admitted', LIVE_2);
    await sync.idle();

    expect(sync.getSnapshot().log.messages).toHaveLength(PAGE_LIMIT);
    expect(sync.getSnapshot().log.messages[0].seq).toBe(100);
    expect(sync.getSnapshot().log.olderCursor).toBe('cur-100');
    expect(sync.getSnapshot().log.hasOlder).toBe(true);
    sync.stop();
  });

  it('handles frames, ensureCatchUp, and stale loadOlder during soft verify, and retries failures at 1s/3s/10s and on ready/resync', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    const manual = createManualTimers();
    const olderBeforeVerify = deferred<MeetingMessagePage>();
    const afterSeqCalls: string[] = [];
    let latestCalls = 0;

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.path.includes('cursor=cur-older')) {
          return olderBeforeVerify.promise as T;
        }
        if (req.path.includes('afterSeq=')) {
          afterSeqCalls.push(req.path);
          return { data: [makeMsg(3, { sessionNumber: 2 }), makeMsg(4, { sessionNumber: 2 })], nextCursor: null } as T;
        }
        if (isLatestGet(req)) {
          latestCalls += 1;
          if (latestCalls === 1) {
            return { data: [makeMsg(2, { sessionNumber: 1 })], nextCursor: 'cur-older' } as T;
          }
          // Fail attempts 2..5 (first 4 soft-verify tries), succeed on 6th call!
          if (latestCalls <= 5) {
            throw new ApiError({ status: 503, code: 'unavailable', message: 'busy' });
          }
          return { data: [makeMsg(2, { sessionNumber: 1 })], nextCursor: 'cur-older' } as T;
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
      timers: manual.timers,
    });
    sync.start('admitted', LIVE_1);
    await sync.idle();

    // Start loadOlder BEFORE soft verify.
    const olderPromise = sync.loadOlder();
    await Promise.resolve();

    // Start soft verify -> attempt 1 fails -> schedules 1000ms retry.
    sync.handleAdmissionChange('admitted', LIVE_2);
    await Promise.resolve();
    await Promise.resolve();
    expect(manual.pending.map((t) => t.ms)).toEqual([1000]);

    // Stale loadOlder resolves now -> MUST be thrown away!
    olderBeforeVerify.resolve({ data: [makeMsg(1, { sessionNumber: 1 })], nextCursor: null });
    await olderPromise;
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([2]);

    // Frame arriving while soft verify is retrying must NOT insert directly or start catch-up yet.
    ws.emitFrame(frameOf(makeMsg(3, { sessionNumber: 2 })));
    ws.emitFrame(frameOf(makeMsg(4, { sessionNumber: 2 }), 'ev-4'));
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([2]);
    expect(afterSeqCalls).toHaveLength(0);

    // Retry schedule: 1s -> 3s -> 10s -> 10s, then `ready` wakes immediately!
    await manual.fireNext();
    expect(manual.pending.map((t) => t.ms)).toEqual([1000, 3000]);
    await manual.fireNext();
    expect(manual.pending.map((t) => t.ms)).toEqual([1000, 3000, 10_000]);
    await manual.fireNext();
    expect(manual.pending.map((t) => t.ms)).toEqual([1000, 3000, 10_000, 10_000]);

    // `ready` wakes the 10s sleep at once and succeeds -> catch-up runs and announces newest frame (seq 4).
    ws.emitFrame({ type: 'ready' });
    await sync.idle();

    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([2, 3, 4]);
    expect(sync.getSnapshot().lastLive?.message.seq).toBe(4);
    expect(afterSeqCalls).toHaveLength(1);
    sync.stop();
  });

  it('softly verifies on admission change while not live, and drops confirmed messages on start when recorded meta differs', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    const pendingVerify = deferred<MeetingMessagePage>();
    const pendingRemount = deferred<MeetingMessagePage>();
    let latestCalls = 0;

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (isLatestGet(req)) {
          latestCalls += 1;
          if (latestCalls === 1) return { data: [makeMsg(1, { sessionNumber: 1 })], nextCursor: null } as T;
          if (latestCalls === 2) return pendingVerify.promise as T;
          return pendingRemount.promise as T;
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };

    const sync1 = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
    });
    sync1.start('waiting', NOT_LIVE);
    await sync1.idle();
    expect(sync1.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1]);

    // Readable admission change while not live -> soft verify (status stays 'ready', keeps message).
    sync1.handleAdmissionChange('admitted', NOT_LIVE);
    expect(sync1.getSnapshot().status).toBe('ready');
    expect(sync1.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1]);
    pendingVerify.resolve({ data: [makeMsg(1, { sessionNumber: 1 })], nextCursor: null });
    await sync1.idle();
    sync1.stop();

    // New engine starts with a different sessionKey -> drops confirmed messages before loading!
    const sync2 = createMeetingChatSync({
      transport,
      ws,
      queryClient: qc,
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
    });
    sync2.start('admitted', LIVE_1);
    expect(sync2.getSnapshot().log.messages).toEqual([]);
    expect(sync2.getSnapshot().status).toBe('loading');
    pendingRemount.resolve({ data: [makeMsg(1, { sessionNumber: 1 }), makeMsg(2, { sessionNumber: 2 })], nextCursor: null });
    await sync2.idle();
    expect(sync2.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2]);
    sync2.stop();
  });

  it('resync while soft verify HTTP is in flight sets dirty flag, and resync while sleeping retries at once', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    const manual = createManualTimers();
    const inFlightVerify = deferred<MeetingMessagePage>();
    const afterSeqCalls: string[] = [];
    let latestCalls = 0;

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.path.includes('afterSeq=')) {
          afterSeqCalls.push(req.path);
          return { data: [makeMsg(3, { sessionNumber: 2 })], nextCursor: null } as T;
        }
        if (isLatestGet(req)) {
          latestCalls += 1;
          if (latestCalls === 1) return { data: [makeMsg(1, { sessionNumber: 1 })], nextCursor: null } as T;
          if (latestCalls === 2) return inFlightVerify.promise as T;
          if (latestCalls === 3) throw new ApiError({ status: 503, code: 'unavailable', message: 'busy' });
          return { data: [makeMsg(1, { sessionNumber: 1 }), makeMsg(2, { sessionNumber: 2 })], nextCursor: null } as T;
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
      timers: manual.timers,
    });
    sync.start('admitted', LIVE_1);
    await sync.idle();

    // Resync while soft verify HTTP is in flight only marks dirty; catch-up runs after verify settles.
    sync.handleAdmissionChange('admitted', LIVE_2);
    ws.emitResync();
    expect(afterSeqCalls).toHaveLength(0);

    inFlightVerify.resolve({ data: [makeMsg(1, { sessionNumber: 1 }), makeMsg(2, { sessionNumber: 2 })], nextCursor: null });
    await sync.idle();
    expect(afterSeqCalls).toHaveLength(1);
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 3]);

    // Resync while sleeping after a failed verify retries at once.
    sync.handleAdmissionChange('admitted', NOT_LIVE);
    await Promise.resolve();
    await Promise.resolve();
    expect(manual.pending.map((t) => t.ms)).toEqual([1000]);

    ws.emitResync();
    await sync.idle();
    expect(latestCalls).toBe(4);
    sync.stop();
  });

  it('joins the old log and the page only when nothing can be missing between them', () => {
    const logOf = (seqs: number[], olderCursor: string | null) => ({
      messages: seqs.map((seq) => makeMsg(seq)),
      loadedSeq: seqs[seqs.length - 1],
      olderCursor,
      hasOlder: olderCursor !== null,
      pending: [],
      loaded: true,
    });
    const merge = (seqs: number[], cursor: string | null, page: number[], pageCursor: string | null) => {
      const next = mergeSoftVerifiedLog(
        logOf(seqs, cursor),
        { data: page.map((seq) => makeMsg(seq)), nextCursor: pageCursor },
        SELF
      );
      return [next.messages.map((m) => m.seq), next.olderCursor];
    };
    expect(merge([1, 2, 3], null, [3, 4], 'page')).toEqual([[1, 2, 3, 4], null]);
    // Same session, but 4 to 8 are in neither: the older pages must come from the page's cursor.
    expect(merge([1, 2, 3], null, [9, 10], 'page')).toEqual([[9, 10], 'page']);
    // The page reaches further back than the old log.
    expect(merge([3, 4], 'old', [2, 3, 4], 'page')).toEqual([[2, 3, 4], 'page']);
    // The page is everything the person may read.
    expect(merge([1, 2, 3], null, [3], null)).toEqual([[3], null]);
  });

  it('leaving the page before the check worked leaves no unchecked message behind', async () => {
    resetAllStores();
    const queryClient = new QueryClient();
    let fail = false;
    const transport: Transport = {
      async request<T>(): Promise<T> {
        if (fail) throw new ApiError({ status: 0, code: 'unavailable', message: 'net' });
        return { data: [makeMsg(1)], nextCursor: null } as T;
      },
    };
    const open = () =>
      createMeetingChatSync({
        transport,
        ws: createFakeWs(),
        queryClient,
        epoch: EPOCH,
        meetingId: MEETING_ID,
        selfUserId: SELF,
        timers: createManualTimers().timers,
      });
    const first = open();
    first.start('admitted', LIVE_1);
    await first.idle();
    fail = true;
    first.handleAdmissionChange('admitted', NOT_LIVE);
    await Promise.resolve();
    expect(first.getSnapshot().log.messages).toHaveLength(1);
    first.stop();

    const second = open();
    second.start('admitted', NOT_LIVE);
    expect(second.getSnapshot().log.messages).toEqual([]);
    second.stop();
  });
});
