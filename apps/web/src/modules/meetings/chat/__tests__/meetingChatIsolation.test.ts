import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { MeetingMessage, MeetingMessagePage } from '../../../../api/clients/meetings';
import { ApiError } from '../../../../api/errors';
import type { Transport, TransportRequest } from '../../../../api/http';
import type { WsState, WsTransport } from '../../../../api/ws';
import { resetAllStores } from '../../../../store/resetRegistry';
import { getDraftSnapshot, setDraftText } from '../../../chat/state/composerDrafts';
import { createMeetingChatLogCache, meetingChatKey } from '../meetingChatLogCache';
import { meetingDraftKey } from '../meetingChatRows';
import { createMeetingChatSync, type MeetingChatTimers } from '../meetingChatSync';

const EPOCH = 1;
const MEETING_ID = 'm-iso-1';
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
  fireAll(): Promise<void>;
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
    async fireAll() {
      for (const entry of [...pending]) {
        if (!entry.cancelled) {
          entry.cancelled = true;
          entry.fn();
        }
      }
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

function isLatestMessagesGet(req: TransportRequest): boolean {
  return (
    req.method === 'GET' &&
    req.path.startsWith(`/v1/meetings/${MEETING_ID}/messages?`) &&
    !req.path.includes('cursor=') &&
    !req.path.includes('afterSeq=')
  );
}

describe('meetingChatSync isolation', () => {
  it('inserts a frame with seq at or below loadedSeq without setting lastLive', async () => {
    const qc = new QueryClient();
    const ws = createFakeWs();
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (isLatestMessagesGet(req)) {
          return { data: [makeMsg(1), makeMsg(4), makeMsg(5)], nextCursor: null } as T;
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
    sync.start('admitted');
    await sync.idle();

    ws.emitFrame(frameOf(makeMsg(3, { id: 'mm-late-3' })));
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 3, 4, 5]);
    expect(sync.getSnapshot().lastLive).toBeNull();

    ws.emitFrame(frameOf(makeMsg(6)));
    expect(sync.getSnapshot().lastLive?.message.seq).toBe(6);

    ws.emitFrame(frameOf(makeMsg(2, { id: 'mm-late-2' })));
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(sync.getSnapshot().lastLive?.message.seq).toBe(6);
    sync.stop();
  });

  it('cache made before resetAllStores never writes again via updateLog or dropConfirmed', () => {
    const qc = new QueryClient();
    const cache = createMeetingChatLogCache({ queryClient: qc, epoch: EPOCH, meetingId: MEETING_ID });
    cache.updateLog((prev) => ({
      ...prev,
      messages: [makeMsg(1)],
      loadedSeq: 1,
      loaded: true,
    }));
    expect(qc.getQueryData(meetingChatKey(EPOCH, MEETING_ID))).toBeDefined();

    resetAllStores();
    expect(qc.getQueryData(meetingChatKey(EPOCH, MEETING_ID))).toBeUndefined();

    cache.updateLog((prev) => ({
      ...prev,
      messages: [makeMsg(2)],
      loadedSeq: 2,
      loaded: true,
    }));
    cache.dropConfirmed();
    expect(qc.getQueryData(meetingChatKey(EPOCH, MEETING_ID))).toBeUndefined();
  });

  it('store reset stops old engine requests/retries, ignores in-flight POST success/failure, and leaves empty log for next person', async () => {
    for (const outcome of ['success', 'failure'] as const) {
      const qc = new QueryClient();
      const ws = createFakeWs();
      const manual = createManualTimers();
      const post1 = deferred<MeetingMessage>();
      const secondLoad = deferred<MeetingMessagePage>();
      const requests: TransportRequest[] = [];
      let person: 'first' | 'second' = 'first';
      let catchUpAttempts = 0;

      const transport: Transport = {
        async request<T>(req: TransportRequest): Promise<T> {
          requests.push(req);
          if (person === 'first') {
            if (isLatestMessagesGet(req)) {
              return { data: [makeMsg(1, { body: 'secret-from-first' })], nextCursor: null } as T;
            }
            if (req.path.includes('afterSeq=')) {
              catchUpAttempts += 1;
              throw new ApiError({ status: 503, code: 'unavailable', message: 'busy' });
            }
            if (req.method === 'POST') return post1.promise as T;
          }
          if (person === 'second' && isLatestMessagesGet(req)) {
            return secondLoad.promise as T;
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
        newKey: () => 'k-1',
        sendRetryDelaysMs: [500],
        timers: manual.timers,
      });
      sync1.start('admitted');
      await sync1.idle();

      // Queue a gap catch-up retry AND a queued POST behind an in-flight POST.
      ws.emitFrame(frameOf(makeMsg(3)));
      await Promise.resolve();
      await Promise.resolve();
      expect(catchUpAttempts).toBe(1);

      sync1.send('in-flight-first');
      sync1.send('queued-second');
      const countBeforeReset = requests.length;

      resetAllStores();
      expect(qc.getQueryData(meetingChatKey(EPOCH, MEETING_ID))).toBeUndefined();

      // Firing pending timers and triggering sync/send/retry on old engine makes zero new requests.
      await manual.fireAll();
      sync1.send('after-reset');
      sync1.retry();
      sync1.reload();
      ws.emitFrame(frameOf(makeMsg(4)));
      ws.emitResync();
      await Promise.resolve();
      expect(requests).toHaveLength(countBeforeReset);

      if (outcome === 'success') {
        post1.resolve(makeMsg(2, { senderId: SELF, body: 'in-flight-first' }));
      } else {
        post1.reject(new ApiError({ status: 500, code: 'internal', message: 'boom' }));
      }
      await sync1.idle();

      // Query cache must hold nothing from the first person, and old engine sends no second POST.
      expect(qc.getQueryData(meetingChatKey(EPOCH, MEETING_ID))).toBeUndefined();
      expect(requests).toHaveLength(countBeforeReset);

      // Second person on the SAME epoch and meeting starts with an empty log.
      person = 'second';
      const sync2 = createMeetingChatSync({
        transport,
        ws,
        queryClient: qc,
        epoch: EPOCH,
        meetingId: MEETING_ID,
        selfUserId: OTHER,
        timers: manual.timers,
      });
      sync2.start('admitted');
      expect(sync2.getSnapshot().log.messages).toEqual([]);
      expect(sync2.getSnapshot().unsent).toEqual([]);

      secondLoad.resolve({ data: [makeMsg(10, { body: 'second-person-msg' })], nextCursor: null });
      await sync2.idle();
      expect(sync2.getSnapshot().log.messages.map((m) => m.body)).toEqual(['second-person-msg']);

      sync1.stop();
      sync2.stop();
    }
  });

  it('drops confirmed, unsent, and draft on kick or deny while POST is running (success or failure), and sends again after re-admit', async () => {
    for (const target of ['rejected', null] as const) {
      for (const outcome of ['success', 'failure'] as const) {
        resetAllStores();
        const qc = new QueryClient();
        const ws = createFakeWs();
        const post1 = deferred<MeetingMessage>();
        const postCalls: Array<{ key: string; body: string }> = [];
        const getCalls: string[] = [];
        let keySeq = 0;

        const transport: Transport = {
          async request<T>(req: TransportRequest): Promise<T> {
            if (req.method === 'GET') {
              getCalls.push(req.path);
              return { data: [makeMsg(1)], nextCursor: null } as T;
            }
            if (req.method === 'POST') {
              const key = req.headers?.['Idempotency-Key'] ?? '';
              const body = (req.body as { body: string }).body;
              postCalls.push({ key, body });
              if (postCalls.length === 1) return post1.promise as T;
              return makeMsg(3, { senderId: SELF, body }) as T;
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
          newKey: () => `k-${++keySeq}`,
          sendRetryDelaysMs: [],
        });
        sync.start('admitted');
        await sync.idle();

        const draftKey = meetingDraftKey(SELF, MEETING_ID);
        setDraftText(draftKey, 'unsent draft');
        sync.send('in-flight');
        const getsBefore = getCalls.length;

        sync.handleAdmissionChange(target);
        expect(sync.getSnapshot().log.messages).toEqual([]);
        expect(sync.getSnapshot().unsent).toEqual([]);
        expect(getDraftSnapshot(draftKey).text).toBe('');

        if (outcome === 'success') {
          post1.resolve(makeMsg(2, { senderId: SELF, body: 'in-flight' }));
        } else {
          post1.reject(new ApiError({ status: 409, code: 'meeting_rejected', message: 'out' }));
        }
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // No message put in log, no unsent row marked/re-added, and no catch-up GET while unreadable.
        expect(sync.getSnapshot().log.messages).toEqual([]);
        expect(sync.getSnapshot().unsent).toEqual([]);
        expect(getCalls).toHaveLength(getsBefore);

        // Let in again -> new message goes out.
        sync.handleAdmissionChange('admitted');
        await sync.idle();
        sync.send('after re-admit');
        await sync.idle();
        expect(sync.getSnapshot().log.messages.map((m) => m.body)).toEqual(['msg-1', 'after re-admit']);
        sync.stop();
      }
    }
  });

  it('drops confirmed, unsent, and draft when opening in rejected or null admission state', async () => {
    for (const initial of ['rejected', null] as const) {
      resetAllStores();
      const qc = new QueryClient();
      const ws = createFakeWs();
      const cache = createMeetingChatLogCache({ queryClient: qc, epoch: EPOCH, meetingId: MEETING_ID });
      cache.updateLog((prev) => ({
        ...prev,
        messages: [makeMsg(1)],
        loadedSeq: 1,
        loaded: true,
        pending: [{ key: 'k-old', body: 'old unsent', status: 'failed', retryable: true, reason: 'x', hasStarted: true }],
      }));
      const draftKey = meetingDraftKey(SELF, MEETING_ID);
      setDraftText(draftKey, 'old draft');

      const sync = createMeetingChatSync({
        transport: {
          async request() {
            throw new Error('should not request');
          },
        },
        ws,
        queryClient: qc,
        epoch: EPOCH,
        meetingId: MEETING_ID,
        selfUserId: SELF,
      });
      sync.start(initial);
      await sync.idle();

      expect(sync.getSnapshot().log.messages).toEqual([]);
      expect(sync.getSnapshot().unsent).toEqual([]);
      expect(getDraftSnapshot(draftKey).text).toBe('');
      sync.stop();
    }
  });

  it('lobby turned on keeps unsent rows and draft, catches up POST success if readable, and marks failure', async () => {
    for (const outcome of ['success', 'failure'] as const) {
      resetAllStores();
      const qc = new QueryClient();
      const ws = createFakeWs();
      const post1 = deferred<MeetingMessage>();
      let keySeq = 0;
      let catchUpReturnsMsg = false;
      let postCalls = 0;

      const transport: Transport = {
        async request<T>(req: TransportRequest): Promise<T> {
          if (isLatestMessagesGet(req)) {
            return { data: [makeMsg(1)], nextCursor: null } as T;
          }
          if (req.path.includes('afterSeq=')) {
            return {
              data: catchUpReturnsMsg ? [makeMsg(2, { senderId: SELF, body: 'sent-before-lobby' })] : [],
              nextCursor: null,
            } as T;
          }
          if (req.method === 'POST') {
            postCalls += 1;
            if (postCalls === 1) return post1.promise as T;
            return makeMsg(3, { senderId: SELF, body: 'after-admit' }) as T;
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
        newKey: () => `k-${++keySeq}`,
        sendRetryDelaysMs: [],
      });
      sync.start('admitted');
      await sync.idle();

      const draftKey = meetingDraftKey(SELF, MEETING_ID);
      setDraftText(draftKey, 'keep draft in lobby');
      sync.send('sent-before-lobby');

      sync.handleAdmissionChange('waiting');
      await Promise.resolve();
      await Promise.resolve();
      expect(getDraftSnapshot(draftKey).text).toBe('keep draft in lobby');
      expect(sync.getSnapshot().unsent).toHaveLength(1);

      if (outcome === 'success') {
        // Suppose the user had connected, so catch-up finds the message; if hidden, catch-up returns [].
        catchUpReturnsMsg = true;
        post1.resolve(makeMsg(2, { senderId: SELF, body: 'sent-before-lobby' }));
        await sync.idle();
        expect(sync.getSnapshot().unsent).toEqual([]);
        expect(sync.getSnapshot().log.messages.map((m) => m.body)).toEqual(['msg-1', 'sent-before-lobby']);
      } else {
        post1.reject(new ApiError({ status: 409, code: 'meeting_not_admitted', message: 'lobby' }));
        await sync.idle();
        expect(sync.getSnapshot().unsent[0]).toMatchObject({
          key: 'k-1',
          status: 'failed',
          canRetry: true,
        });
      }

      // After being let back in, a new message goes out.
      sync.handleAdmissionChange('admitted');
      await sync.idle();
      sync.send('after-admit');
      await sync.idle();
      expect(sync.getSnapshot().log.messages.some((m) => m.body === 'after-admit')).toBe(true);
      sync.stop();
    }
  });

  it('404 on list or POST drops confirmed, unsent, and draft while setting status error', async () => {
    for (const source of ['list', 'post-404'] as const) {
      for (const postOutcome of source === 'list' ? (['success', 'failure'] as const) : (['post-404'] as const)) {
        resetAllStores();
        const qc = new QueryClient();
        const ws = createFakeWs();
        const post1 = deferred<MeetingMessage>();
        let failListWith404 = false;
        let refreshCalls = 0;

        const transport: Transport = {
          async request<T>(req: TransportRequest): Promise<T> {
            if (req.method === 'GET') {
              if (failListWith404) throw new ApiError({ status: 404, code: 'not_found', message: 'gone' });
              return { data: [makeMsg(1)], nextCursor: null } as T;
            }
            if (req.method === 'POST') return post1.promise as T;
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
          newKey: () => 'k-1',
          sendRetryDelaysMs: [],
          onRefreshDetail: () => {
            refreshCalls += 1;
          },
        });
        sync.start('admitted');
        await sync.idle();

        const draftKey = meetingDraftKey(SELF, MEETING_ID);
        setDraftText(draftKey, 'draft before 404');
        sync.send('sending before 404');

        if (source === 'list') {
          failListWith404 = true;
          ws.emitResync();
          await Promise.resolve();
          await Promise.resolve();
          expect(sync.getSnapshot().status).toBe('error');
          expect(sync.getSnapshot().log.messages).toEqual([]);
          expect(sync.getSnapshot().unsent).toEqual([]);
          expect(getDraftSnapshot(draftKey).text).toBe('');

          if (postOutcome === 'success') {
            post1.resolve(makeMsg(2, { senderId: SELF, body: 'sending before 404' }));
          } else {
            post1.reject(new ApiError({ status: 500, code: 'internal', message: 'err' }));
          }
          await sync.idle();
        } else {
          post1.reject(new ApiError({ status: 404, code: 'not_found', message: 'gone' }));
          await sync.idle();
        }

        expect(sync.getSnapshot().status).toBe('error');
        expect(sync.getSnapshot().log.messages).toEqual([]);
        expect(sync.getSnapshot().unsent).toEqual([]);
        expect(getDraftSnapshot(draftKey).text).toBe('');
        expect(refreshCalls).toBeGreaterThan(0);
        sync.stop();
      }
    }
  });

  it('new engine kick is seen by stopped old engine whose POST is still running', async () => {
    for (const outcome of ['success', 'failure'] as const) {
      resetAllStores();
      const qc = new QueryClient();
      const ws = createFakeWs();
      const post1 = deferred<MeetingMessage>();
      const getCalls: string[] = [];

      const transport: Transport = {
        async request<T>(req: TransportRequest): Promise<T> {
          if (req.method === 'GET') {
            getCalls.push(req.path);
            return { data: [makeMsg(1)], nextCursor: null } as T;
          }
          if (req.method === 'POST') return post1.promise as T;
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
        newKey: () => 'k-1',
        sendRetryDelaysMs: [],
      });
      sync1.start('admitted');
      await sync1.idle();

      sync1.send('from-sync1');
      sync1.stop();

      const sync2 = createMeetingChatSync({
        transport,
        ws,
        queryClient: qc,
        epoch: EPOCH,
        meetingId: MEETING_ID,
        selfUserId: SELF,
      });
      sync2.start('admitted');
      await sync2.idle();
      sync2.handleAdmissionChange('rejected');
      const getsAtKick = getCalls.length;

      if (outcome === 'success') {
        post1.resolve(makeMsg(2, { senderId: SELF, body: 'from-sync1' }));
      } else {
        post1.reject(new ApiError({ status: 500, code: 'internal', message: 'err' }));
      }
      await sync1.idle();
      await sync2.idle();

      expect(sync2.getSnapshot().log.messages).toEqual([]);
      expect(sync2.getSnapshot().unsent).toEqual([]);
      expect(getCalls).toHaveLength(getsAtKick);
      sync2.stop();
    }
  });

  it('does not leave later queued rows stuck on sending when an earlier row is removed in backoff or in flight', async () => {
    resetAllStores();
    const qc = new QueryClient();
    const ws = createFakeWs();
    const manual = createManualTimers();
    let keySeq = 0;
    const postInFlight = deferred<MeetingMessage>();
    const postCalls: Array<{ key: string; body: string }> = [];

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (isLatestMessagesGet(req)) return { data: [], nextCursor: null } as T;
        if (req.method === 'POST') {
          const key = req.headers?.['Idempotency-Key'] ?? '';
          const body = (req.body as { body: string }).body;
          postCalls.push({ key, body });
          if (body === 'fail-then-remove') {
            throw new ApiError({ status: 500, code: 'internal', message: 'retryable' });
          }
          if (body === 'inflight-then-remove') {
            return postInFlight.promise as T;
          }
          return makeMsg(postCalls.length, { senderId: SELF, body }) as T;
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
      newKey: () => `k-${++keySeq}`,
      sendRetryDelaysMs: [500],
      timers: manual.timers,
    });
    sync.start('admitted');
    await sync.idle();

    // Case 1: removed during backoff sleep -> follower sends and succeeds.
    sync.send('fail-then-remove');
    sync.send('follower-1');
    await Promise.resolve();
    await Promise.resolve();
    expect(manual.pending.some((t) => !t.cancelled && t.ms === 500)).toBe(true);

    sync.remove('k-1');
    await manual.fireAll();
    await sync.idle();
    expect(postCalls.filter((c) => c.body === 'fail-then-remove')).toHaveLength(1);
    expect(sync.getSnapshot().log.messages.map((m) => m.body)).toEqual(['follower-1']);
    expect(sync.getSnapshot().unsent).toEqual([]);

    // Case 2: removed while POST is in flight and that POST rejects -> follower sends and succeeds.
    sync.send('inflight-then-remove');
    sync.send('follower-2');
    await Promise.resolve();
    sync.remove('k-3');
    postInFlight.reject(new ApiError({ status: 400, code: 'invalid_request', message: 'bad' }));
    await sync.idle();

    expect(sync.getSnapshot().log.messages.map((m) => m.body)).toEqual(['follower-1', 'follower-2']);
    expect(sync.getSnapshot().unsent).toEqual([]);
    sync.stop();
  });

  it('a 404 for a send from before a kick does not close the chat of a person let in again', async () => {
    resetAllStores();
    const post = deferred<MeetingMessage>();
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'POST') return post.promise as T;
        return { data: [makeMsg(1)], nextCursor: null } as T;
      },
    };
    const sync = createMeetingChatSync({
      transport,
      ws: createFakeWs(),
      queryClient: new QueryClient(),
      epoch: EPOCH,
      meetingId: MEETING_ID,
      selfUserId: SELF,
      sendRetryDelaysMs: [],
    });
    sync.start('admitted');
    await Promise.resolve();
    sync.send('before the kick');
    sync.handleAdmissionChange('rejected');
    sync.handleAdmissionChange('admitted');
    post.reject(new ApiError({ status: 404, code: 'not_found', message: 'gone' }));
    await sync.idle();
    expect(sync.getSnapshot().status).toBe('ready');
    expect(sync.getSnapshot().log.messages.map((m) => m.seq)).toEqual([1]);
    expect(sync.getSnapshot().unsent).toEqual([]);
    sync.stop();
  });
});
