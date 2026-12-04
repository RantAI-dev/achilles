import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { Conversation, Message } from '../../../api/clients/chat';
import type { Transport, TransportRequest } from '../../../api/http';
import type { WsTransport } from '../../../api/ws';
import { createChatSync } from '../state/chatSync';
import { markPendingEntered, pendingEnterElapsed } from '../state/pendingEnter';

const SELF = 'u-self';
const AT = '2026-12-04T08:30:00.000Z';

const conv: Conversation = {
  id: 'c-own-frame',
  kind: 'channel',
  name: 'Room',
  description: '',
  peer: null,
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

const sent: Message = {
  id: 'msg-own-1',
  conversationId: 'c-own-frame',
  seq: 1,
  senderId: SELF,
  kind: 'text',
  body: 'mine',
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
};

function fakeWs(): WsTransport & { emit(frame: unknown): void } {
  const handlers = new Set<(frame: unknown) => void>();
  return {
    connect() {},
    disconnect() {},
    send() {},
    onFrame(h) {
      handlers.add(h);
      return () => handlers.delete(h);
    },
    onResync() {
      return () => {};
    },
    state: () => 'open',
    emit(frame) {
      for (const h of [...handlers]) h(frame);
    },
  };
}

describe('own send enter hand-off', () => {
  it('hands the pending animation to the sent bubble when the own frame lands before the response', async () => {
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((r) => (releaseSend = r));
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.path.startsWith('/v1/conversations?')) return { data: [conv], nextCursor: null } as T;
        if (req.path === '/v1/conversations/c-own-frame/messages?limit=50') return { data: [], nextCursor: null } as T;
        if (req.method === 'POST') {
          await sendGate;
          return sent as T;
        }
        throw new Error(`unexpected ${req.method} ${req.path}`);
      },
    };
    const ws = fakeWs();
    const sync = createChatSync({ transport, ws, queryClient: new QueryClient(), epoch: 1, selfUserId: SELF, newKey: () => 'k-own-frame', retryDelaysMs: [] });
    sync.start();
    await sync.loadConversations();
    await sync.loadLatest('c-own-frame');

    const sending = sync.send('c-own-frame', 'mine');
    markPendingEntered('c-own-frame', 'k-own-frame');
    ws.emit({ type: 'event', event: { id: 'e1', type: 'message.created', data: { conversationId: 'c-own-frame', message: sent } } });

    // The sent bubble mounts now, while the send response is still on its way.
    expect(pendingEnterElapsed(sent.id)).not.toBeNull();

    releaseSend();
    await sending;
    sync.stop();
  });
});
