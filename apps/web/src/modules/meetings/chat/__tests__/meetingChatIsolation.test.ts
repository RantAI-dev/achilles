import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { MeetingMessage } from '../../../../api/clients/meetings';
import type { Transport, TransportRequest } from '../../../../api/http';
import type { WsState, WsTransport } from '../../../../api/ws';
import { createMeetingChatSync } from '../meetingChatSync';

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
});
