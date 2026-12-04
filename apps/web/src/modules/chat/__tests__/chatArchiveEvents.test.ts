import { describe, expect, it } from 'bun:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { ApiError } from '../../../api/errors';
import { chatKeys } from '../../../api/queries/chatKeys';
import type { Conversation } from '../../../api/clients/chat';
import { canArchiveGroup } from '../groupPermissions';
import { refreshIfArchived } from '../state/archivedRefresh';
import { mergeServerConversations } from '../state/conversationList';
import { createChatEventHandler } from '../state/chatEvents';
import { isRetryableSendError } from '../state/messagePatches';
import { parseChatWsFrame } from '../state/wsFrame';

const EPOCH = 0;
const CONV_ID = 'c-archive-events';
const ACTOR = 'u-chris';
const AT = '2026-12-04T09:00:00.000Z';

function conv(over: Partial<Conversation> = {}): Conversation {
  const at = '2026-12-01T09:00:00.000Z';
  return {
    id: CONV_ID,
    kind: 'channel',
    name: 'Product Team',
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 2,
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessageAt: at,
    lastMessage: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    archivedBy: null,
    ...over,
  };
}

function eventFrame(type: string, data: Record<string, unknown>) {
  return { type: 'event', event: { type, data, occurredAt: AT } };
}

function handlerFor(qc: QueryClient, fetched: string[]) {
  return createChatEventHandler({
    queryClient: qc,
    epoch: EPOCH,
    selfUserId: 'u-self',
    isStopped: () => false,
    track: (p) => p,
    fetchAndUpsertConversation: async (id) => {
      fetched.push(id);
      return null;
    },
    ensureCatchUp: async () => {},
    refreshAndCatchUp: async () => {},
    hasLoadLatestInFlight: () => false,
    markLatestDirty: () => {},
    clearMarkReadTimer: () => {},
  });
}

describe('canArchiveGroup', () => {
  it('is false for every DM kind, whatever the roles', () => {
    expect(canArchiveGroup({ kind: 'dm', callerRole: 'owner', orgRole: 'owner', sameOrg: true })).toBe(false);
    expect(canArchiveGroup({ kind: 'ext_dm', callerRole: 'admin', orgRole: 'admin', sameOrg: true })).toBe(false);
  });

  it('is true for a channel owner or admin, or an org owner or admin, and false otherwise', () => {
    expect(canArchiveGroup({ kind: 'channel', callerRole: 'owner', orgRole: 'guest', sameOrg: true })).toBe(true);
    expect(canArchiveGroup({ kind: 'channel', callerRole: 'admin', orgRole: 'member', sameOrg: true })).toBe(true);
    expect(canArchiveGroup({ kind: 'channel', callerRole: undefined, orgRole: 'admin', sameOrg: true })).toBe(true);
    expect(canArchiveGroup({ kind: 'channel', callerRole: 'member', orgRole: 'member', sameOrg: true })).toBe(false);
    expect(canArchiveGroup({ kind: 'channel', callerRole: 'member', orgRole: 'guest', sameOrg: true })).toBe(false);
  });
});

describe('wsFrame: archive events', () => {
  it('parses conversation.archived with its archiver', () => {
    expect(
      parseChatWsFrame(eventFrame('conversation.archived', { conversationId: CONV_ID, archivedAt: AT, archivedBy: ACTOR }))
    ).toEqual({ kind: 'conversation.archived', conversationId: CONV_ID, archivedAt: AT, archivedBy: ACTOR });
  });

  it('parses conversation.archived for an automatic archive with a null archiver', () => {
    expect(
      parseChatWsFrame(eventFrame('conversation.archived', { conversationId: CONV_ID, archivedAt: AT, archivedBy: null }))
    ).toEqual({ kind: 'conversation.archived', conversationId: CONV_ID, archivedAt: AT, archivedBy: null });
  });

  it('drops conversation.archived without a timestamp', () => {
    expect(parseChatWsFrame(eventFrame('conversation.archived', { conversationId: CONV_ID }))).toBeNull();
  });

  it('parses conversation.unarchived', () => {
    expect(
      parseChatWsFrame(eventFrame('conversation.unarchived', { conversationId: CONV_ID, unarchivedBy: ACTOR }))
    ).toEqual({ kind: 'conversation.unarchived', conversationId: CONV_ID, unarchivedBy: ACTOR });
  });
});

describe('chat event reducer: archive events patch the cached list', () => {
  it('sets archivedAt and archivedBy on conversation.archived, and clears them on conversation.unarchived', () => {
    const qc = new QueryClient();
    qc.setQueryData<Conversation[]>(chatKeys.conversations(EPOCH), [conv()]);
    const fetched: string[] = [];
    const handler = handlerFor(qc, fetched);

    handler.handleFrame(eventFrame('conversation.archived', { conversationId: CONV_ID, archivedAt: AT, archivedBy: ACTOR }));
    const archived = qc.getQueryData<Conversation[]>(chatKeys.conversations(EPOCH))?.[0];
    expect(archived?.archivedAt).toBe(AT);
    expect(archived?.archivedBy).toBe(ACTOR);

    handler.handleFrame(eventFrame('conversation.unarchived', { conversationId: CONV_ID, unarchivedBy: ACTOR }));
    const restored = qc.getQueryData<Conversation[]>(chatKeys.conversations(EPOCH))?.[0];
    expect(restored?.archivedAt).toBeNull();
    expect(restored?.archivedBy).toBeNull();
    expect(fetched).toEqual([]);
  });

  it('a list fetch that started before the archive event cannot flip the group back to writable', async () => {
    const qc = new QueryClient();
    const key = chatKeys.conversations(EPOCH);
    qc.setQueryData<Conversation[]>(key, [conv()]);
    const handler = handlerFor(qc, []);
    const tick = () => new Promise((r) => setTimeout(r, 10));

    // The first list request is answered only after the archive event. The second one sees the archive.
    let serverCalls = 0;
    let answerFirst!: (list: Conversation[]) => void;
    const serverList = (): Promise<Conversation[]> => {
      serverCalls += 1;
      if (serverCalls === 1) {
        return new Promise<Conversation[]>((resolve) => {
          answerFirst = resolve;
        });
      }
      return Promise.resolve([conv({ archivedAt: AT, archivedBy: ACTOR })]);
    };
    // Mirrors fetchConversations in useChat.ts: the merge runs when the response lands.
    const queryFn = async (): Promise<Conversation[]> => {
      const startSnapshot = qc.getQueryData<Conversation[]>(key);
      const fresh = await serverList();
      return mergeServerConversations(startSnapshot, qc.getQueryData<Conversation[]>(key), fresh);
    };

    const observer = new QueryObserver(qc, { queryKey: key, queryFn });
    const unsubscribe = observer.subscribe(() => {});
    await tick();
    expect(serverCalls).toBe(1);

    handler.handleFrame(eventFrame('conversation.archived', { conversationId: CONV_ID, archivedAt: AT, archivedBy: ACTOR }));
    await tick();
    answerFirst([conv()]);
    await tick();
    await tick();
    unsubscribe();

    const list = qc.getQueryData<Conversation[]>(key);
    expect(list?.[0]?.archivedAt).toBe(AT);
    expect(list?.[0]?.archivedBy).toBe(ACTOR);
  });

  it('fetches a group that is not in the cached list yet', () => {
    const qc = new QueryClient();
    qc.setQueryData<Conversation[]>(chatKeys.conversations(EPOCH), []);
    const fetched: string[] = [];
    handlerFor(qc, fetched).handleFrame(
      eventFrame('conversation.archived', { conversationId: CONV_ID, archivedAt: AT, archivedBy: null })
    );
    expect(fetched).toEqual([CONV_ID]);
  });
});

describe('refreshIfArchived', () => {
  function countingClient(): { qc: QueryClient; refetches: number } {
    const qc = new QueryClient();
    const state = { qc, refetches: 0 };
    qc.invalidateQueries = (filters) => {
      if (JSON.stringify(filters?.queryKey) === JSON.stringify(chatKeys.conversations(EPOCH))) {
        state.refetches += 1;
      }
      return Promise.resolve();
    };
    return state;
  }

  it('refetches the conversation list on conversation_archived', () => {
    const client = countingClient();
    refreshIfArchived(new ApiError({ status: 409, code: 'conversation_archived', message: 'x' }), client.qc, EPOCH);
    expect(client.refetches).toBe(1);
  });

  it('leaves the cache alone for any other error', () => {
    const client = countingClient();
    refreshIfArchived(new ApiError({ status: 409, code: 'conflict', message: 'x' }), client.qc, EPOCH);
    refreshIfArchived(new Error('network down'), client.qc, EPOCH);
    expect(client.refetches).toBe(0);
  });
});

describe('send retries: an archived room is not retried', () => {
  it('treats conversation_archived as not retryable, with or without a retryable status', () => {
    expect(isRetryableSendError(new ApiError({ status: 409, code: 'conversation_archived', message: 'x' }))).toBe(false);
    expect(isRetryableSendError(new ApiError({ status: 503, code: 'conversation_archived', message: 'x' }))).toBe(false);
    expect(isRetryableSendError(new ApiError({ status: 0, code: 'unavailable', message: 'x' }))).toBe(true);
  });
});
