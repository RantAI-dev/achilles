import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { Conversation } from '../../../api/clients/chat';
import { chatKeys } from '../../../api/queries/chatKeys';
import { createChatEventHandler } from '../state/chatEvents';
import { parseChatWsFrame } from '../state/wsFrame';

const CONV_ID = 'c-dissolve-events';
const EPOCH = 0;

function conv(over: Partial<Conversation> = {}): Conversation {
  const at = '2026-12-01T09:00:00.000Z';
  return {
    id: CONV_ID, kind: 'channel', name: 'Product Team', description: '', peer: null, hasExternalGuests: false,
    memberCount: 2, lastSeq: 0, lastReadSeq: 0, unreadCount: 0, lastMessageAt: at, lastMessage: null,
    createdAt: at, updatedAt: at, archivedAt: null, archivedBy: null, ...over,
  };
}

function eventFrame(kind: string, data: Record<string, unknown>) {
  return { type: 'event', event: { type: kind, data } };
}

describe('wsFrame: dissolve and owner events', () => {
  it('parses conversation.left with reason dissolved', () => {
    expect(parseChatWsFrame(eventFrame('conversation.left', { conversationId: CONV_ID, reason: 'dissolved' })))
      .toEqual({ kind: 'conversation.left', conversationId: CONV_ID, reason: 'dissolved' });
  });

  it('parses conversation.left with an unknown reason without throwing', () => {
    expect(parseChatWsFrame(eventFrame('conversation.left', { conversationId: CONV_ID, reason: 'something_new' })))
      .toEqual({ kind: 'conversation.left', conversationId: CONV_ID, reason: 'something_new' });
  });

  it('parses conversation.owner_transferred with a null fromUserId as a roles change', () => {
    expect(
      parseChatWsFrame(
        eventFrame('conversation.owner_transferred', {
          conversationId: CONV_ID, fromUserId: null, toUserId: 'u-new', reason: 'assigned',
        })
      )
    ).toEqual({ kind: 'conversation.roles_changed', conversationId: CONV_ID });
  });
});

describe('chat event reducer: dissolve', () => {
  it('drops the room from the list and closes it when the caller is told it was dissolved', () => {
    const qc = new QueryClient();
    qc.setQueryData<Conversation[]>(chatKeys.conversations(EPOCH), [conv()]);
    const handler = createChatEventHandler({
      queryClient: qc,
      epoch: EPOCH,
      selfUserId: 'u-self',
      isStopped: () => false,
      track: <T,>(p: Promise<T>) => p,
      fetchAndUpsertConversation: async () => null,
      ensureCatchUp: async () => {},
      refreshAndCatchUp: async () => {},
      hasLoadLatestInFlight: () => false,
      markLatestDirty: () => {},
      clearMarkReadTimer: () => {},
    } as Parameters<typeof createChatEventHandler>[0]);

    handler.handleFrame(eventFrame('conversation.left', { conversationId: CONV_ID, reason: 'dissolved' }));
    expect(qc.getQueryData<Conversation[]>(chatKeys.conversations(EPOCH))).toEqual([]);
  });
});
