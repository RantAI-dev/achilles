import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { MeetingMessage, MeetingMessagePage } from '../../../../api/clients/meetings';
import { ApiError } from '../../../../api/errors';
import type { Transport, TransportRequest } from '../../../../api/http';
import type { WsState, WsTransport } from '../../../../api/ws';
import { resetAllStores } from '../../../../store/resetRegistry';
import { createMeetingChatLogCache, meetingChatKey } from '../meetingChatLogCache';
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
});
