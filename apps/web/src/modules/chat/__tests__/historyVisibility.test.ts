import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { Conversation, Message } from '../../../api/clients/chat';
import type { Transport, TransportRequest } from '../../../api/http';
import { chatKeys } from '../../../api/queries/chatKeys';
import { createChatEventHandler } from '../state/chatEvents';
import { EMPTY_LOG, type MessageLog } from '../state/messageLog';
import { runAfterSeqCatchUp } from '../state/resyncPlan';
import { parseChatWsFrame } from '../state/wsFrame';

const EPOCH = 0;
const CONV_ID = 'c-history';
const AT = '2026-12-05T09:00:00.000Z';

function conv(over: Partial<Conversation> = {}): Conversation {
  return {
    id: CONV_ID,
    kind: 'channel',
    name: 'History room',
    description: '',
    peer: null,
    hasExternalGuests: false,
    isExternal: false,
    createdBy: 'u-owner',
    memberCount: 3,
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessageAt: AT,
    lastMessage: null,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    archivedBy: null,
    hiddenThroughSeq: null,
    historyVisibleToNewMembers: true,
    ...over,
  };
}

function msg(seq: number): Message {
  return {
    id: `m-${seq}`,
    conversationId: CONV_ID,
    seq,
    senderId: 'u-owner',
    kind: 'text',
    body: `message ${seq}`,
    attachments: [],
    createdAt: AT,
    threadRootId: null,
    replyCount: 0,
    lastReplyAt: null,
    reactions: [],
    pinnedAt: null,
    pinnedBy: null,
    mentionUserIds: [],
    mentionGroupIds: [],
    hasMentionAll: false,
    buzzedAt: null,
    rev: 0,
    card: null,
    system: null,
  } as Message;
}

function logThrough(seq: number): MessageLog {
  const messages = Array.from({ length: seq }, (_, i) => msg(i + 1));
  return { ...EMPTY_LOG, loaded: true, loadedSeq: seq, messages };
}

function eventFrame(type: string, data: Record<string, unknown>) {
  return { type: 'event', event: { type, data, occurredAt: AT } };
}

describe('W2-13 wire frame', () => {
  it('parses conversation.history_visibility_changed and refuses a non-boolean value', () => {
    expect(
      parseChatWsFrame(
        eventFrame('conversation.history_visibility_changed', {
          conversationId: CONV_ID,
          historyVisibleToNewMembers: false,
          changedBy: 'u-owner',
        })
      )
    ).toEqual({
      kind: 'conversation.history_visibility_changed',
      conversationId: CONV_ID,
      historyVisibleToNewMembers: false,
    });
    expect(
      parseChatWsFrame(
        eventFrame('conversation.history_visibility_changed', { conversationId: CONV_ID, historyVisibleToNewMembers: 'no' })
      )
    ).toBeNull();
  });
});

function handlerWith(qc: QueryClient, refreshes: string[]) {
  return createChatEventHandler({
    queryClient: qc,
    epoch: EPOCH,
    selfUserId: 'u-self',
    isStopped: () => false,
    track: (p) => p,
    fetchAndUpsertConversation: async () => null,
    ensureCatchUp: async () => {},
    refreshAndCatchUp: async () => {
      refreshes.push(CONV_ID);
    },
    hasLoadLatestInFlight: () => false,
    markLatestDirty: () => {},
    clearMarkReadTimer: () => {},
  });
}

describe('W2-13 client events', () => {
  it('clears the flag on turn-off without a reload, and reloads the timelines on turn-on', () => {
    const qc = new QueryClient();
    qc.setQueryData<Conversation[]>(chatKeys.conversations(EPOCH), [
      conv({ historyVisibleToNewMembers: true }),
    ]);
    const refreshes: string[] = [];
    const handler = handlerWith(qc, refreshes);

    handler.handleFrame(
      eventFrame('conversation.history_visibility_changed', {
        conversationId: CONV_ID,
        historyVisibleToNewMembers: false,
        changedBy: 'u-owner',
      })
    );
    expect(qc.getQueryData<Conversation[]>(chatKeys.conversations(EPOCH))?.[0].historyVisibleToNewMembers).toBe(false);
    expect(refreshes).toEqual([]);

    handler.handleFrame(
      eventFrame('conversation.history_visibility_changed', {
        conversationId: CONV_ID,
        historyVisibleToNewMembers: true,
        changedBy: 'u-owner',
      })
    );
    expect(qc.getQueryData<Conversation[]>(chatKeys.conversations(EPOCH))?.[0].historyVisibleToNewMembers).toBe(true);
    expect(refreshes).toEqual([CONV_ID]);
  });

  it('takes the unread count from the server instead of flooring it with the seq gap', () => {
    const qc = new QueryClient();
    qc.setQueryData<Conversation[]>(chatKeys.conversations(EPOCH), [
      conv({ lastSeq: 10, lastReadSeq: 0, unreadCount: 10, hiddenThroughSeq: 3 }),
    ]);
    const handler = handlerWith(qc, []);
    // Hidden replies leave seqs 1..4 unread-free: the server says 2 unread, the gap says 6.
    handler.handleFrame(
      eventFrame('conversation.read', { conversationId: CONV_ID, lastReadSeq: 4, unreadCount: 2 })
    );
    const row = qc.getQueryData<Conversation[]>(chatKeys.conversations(EPOCH))?.[0];
    expect(row?.lastReadSeq).toBe(4);
    expect(row?.unreadCount).toBe(2);
  });
});

describe('W2-13 catch-up snapshot', () => {
  function fakeTransport(onRequest: () => { data: Message[]; nextCursor: string | null }): Transport {
    return {
      async request<T>(_req: TransportRequest): Promise<T> {
        return onRequest() as T;
      },
    };
  }

  it('keeps an event for N+7 that arrives mid catch-up for the next run', async () => {
    let lastSeq = 6;
    let log = logThrough(5);
    const updateLog = (_id: string, up: (prev: MessageLog) => MessageLog) => {
      log = up(log);
      return log;
    };
    const transport = fakeTransport(() => {
      // A live event moves the counter to N+7 while the page is in flight.
      lastSeq = 13;
      return { data: [msg(6)], nextCursor: null };
    });

    await runAfterSeqCatchUp({
      id: CONV_ID,
      limit: 50,
      transport,
      isStopped: () => false,
      getLog: () => log,
      updateLog,
      lastSeqOf: () => lastSeq,
    });
    expect(log.loadedSeq).toBe(6);

    // The next run, which the event's dirty flag triggers, loads the rest up to 13.
    const next = fakeTransport(() => ({
      data: Array.from({ length: 7 }, (_, i) => msg(7 + i)),
      nextCursor: null,
    }));
    await runAfterSeqCatchUp({
      id: CONV_ID,
      limit: 50,
      transport: next,
      isStopped: () => false,
      getLog: () => log,
      updateLog,
      lastSeqOf: () => lastSeq,
    });
    expect(log.loadedSeq).toBe(13);
  });

  it('does not loop on a hidden tail: the run ends at the seq it fetched through', async () => {
    const lastSeq = 8; // seqs 7 and 8 are hidden replies
    let log = logThrough(6);
    const updateLog = (_id: string, up: (prev: MessageLog) => MessageLog) => {
      log = up(log);
      return log;
    };
    const transport = fakeTransport(() => ({ data: [], nextCursor: null }));
    await runAfterSeqCatchUp({
      id: CONV_ID,
      limit: 50,
      transport,
      isStopped: () => false,
      getLog: () => log,
      updateLog,
      lastSeqOf: () => lastSeq,
    });
    expect(log.loadedSeq).toBe(8);
  });
});
