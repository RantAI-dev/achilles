import type { QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { takeSelfDissolved } from './selfDissolved';
import type { Conversation, Member, Message } from '../../../api/clients/chat';
import type { PendingBuzz } from '../../../api/clients/chatBuzz';
import { chatKeys } from '../../../api/queries/chatKeys';
import { conversationDisplayName } from '../chatHelpers';
import { chatNav } from './chatNav';
import { applyMessageSummaryToConversation, upsertConversation } from './conversationList';
import { applyCreated, type MessageLog } from './messageLog';
import { applyUpdated } from './messagePatches';
import {
  applyBuzzAcknowledged,
  applyBuzzed,
  dropConversation,
  type MessageBuzzAcknowledgedEvent,
  type MessageBuzzedEvent,
  patchBuzzReceiptsAcknowledged,
  pendingBuzzesQueryKey,
  type PendingBuzzReloadDelta,
  recordLiveBuzzAcknowledged,
  recordLiveBuzzed,
  recordLiveConversationLeft,
} from './pendingBuzzes';
import {
  applyThreadCreated,
  applyThreadUpdated,
  messageQueryKey,
  pinsQueryKey,
  type PinsLog,
  type ThreadLog,
  threadNeedsCatchUp,
  threadQueryKey,
} from './threadLog';
import { markMessageLive } from './liveMessages';
import { handOffMatchingPending } from './pendingEnter';
import { parseChatWsFrame } from './wsFrame';

export interface ChatEventsDeps {
  queryClient: QueryClient;
  epoch: number;
  selfUserId: string;
  isStopped: () => boolean;
  isConversationActive?: (id: string) => boolean;
  /** Live deltas of the pending-buzz reload in flight, or `null` when none is running. */
  pendingBuzzDelta?: () => PendingBuzzReloadDelta | null;
  track: <T>(p: Promise<T>) => Promise<T>;
  fetchAndUpsertConversation: (id: string) => Promise<Conversation | null>;
  ensureCatchUp: (id: string) => Promise<void>;
  ensureThreadCatchUp?: (conversationId: string, rootId: string) => Promise<void>;
  refreshAndCatchUp: () => Promise<void>;
  hasLoadLatestInFlight: (id: string) => boolean;
  markLatestDirty: (id: string) => void;
  clearMarkReadTimer: (id: string) => void;
}

export interface ChatEventHandler {
  handleFrame(frame: unknown): void;
  applyMessageToConversationList(conversationId: string, message: Message): void;
  applySenderReadToMembersCache(conversationId: string, senderId: string, seq: number): void;
  evictConversation(conversationId: string): void;
}

export function createChatEventHandler(deps: ChatEventsDeps): ChatEventHandler {
  const {
    queryClient,
    epoch,
    selfUserId,
    isStopped,
    isConversationActive,
    pendingBuzzDelta,
    track,
    fetchAndUpsertConversation,
    ensureCatchUp,
    ensureThreadCatchUp,
    refreshAndCatchUp,
    hasLoadLatestInFlight,
    markLatestDirty,
    clearMarkReadTimer,
  } = deps;

  function getConversations(): Conversation[] | undefined {
    return queryClient.getQueryData<Conversation[]>(chatKeys.conversations(epoch));
  }

  function setConversations(
    updater: (prev: Conversation[] | undefined) => Conversation[]
  ): Conversation[] {
    const next = updater(getConversations());
    queryClient.setQueryData<Conversation[]>(chatKeys.conversations(epoch), next);
    return next;
  }

  function patchMember(
    conversationId: string,
    userId: string,
    patch: (member: Member) => Member | null
  ): void {
    queryClient.setQueryData<Member[]>(chatKeys.members(epoch, conversationId), (prev) => {
      if (!prev) return prev;
      let changed = false;
      const next: Member[] = [];
      for (const m of prev) {
        if (m.userId !== userId) {
          next.push(m);
          continue;
        }
        const updated = patch(m);
        if (updated === null) {
          changed = true;
        } else {
          if (updated !== m) changed = true;
          next.push(updated);
        }
      }
      return changed ? next : prev;
    });
  }

  function applySenderReadToMembersCache(
    conversationId: string,
    senderId: string,
    seq: number
  ): void {
    patchMember(conversationId, senderId, (m) => {
      const nextSeq = Math.max(m.lastReadSeq, seq);
      return nextSeq === m.lastReadSeq ? m : { ...m, lastReadSeq: nextSeq };
    });
  }

  function applyMessageToConversationList(conversationId: string, message: Message): void {
    const list = getConversations();
    const existing = list?.find((c) => c.id === conversationId);
    if (!existing) {
      void fetchAndUpsertConversation(conversationId).catch(() => {});
      return;
    }
    if (message.seq <= existing.lastSeq) return;

    const senderDisplayName = queryClient
      .getQueryData<Member[]>(chatKeys.members(epoch, conversationId))
      ?.find((m) => m.userId === message.senderId)?.displayName;

    const updated = applyMessageSummaryToConversation(
      existing,
      message,
      selfUserId,
      isConversationActive?.(conversationId) ?? false,
      senderDisplayName
    );
    setConversations((prev) => upsertConversation(prev, updated));
  }

  function handleMessageCreated(conversationId: string, message: Message): void {
    applyMessageToConversationList(conversationId, message);
    applySenderReadToMembersCache(conversationId, message.senderId, message.seq);

    if (message.threadRootId !== null) {
      const tKey = threadQueryKey(epoch, conversationId, message.threadRootId);
      const tLog = queryClient.getQueryData<ThreadLog>(tKey);
      if (tLog?.loaded) {
        const nextThread = applyThreadCreated(tLog, message);
        if (nextThread !== tLog) {
          queryClient.setQueryData<ThreadLog>(tKey, nextThread);
        }
      }
    }

    const log = queryClient.getQueryData<MessageLog>(chatKeys.messages(epoch, conversationId));
    // No log, or one holding only own sends, was never loaded: it must not page history for a gap.
    // If its initial load is in flight, mark it dirty so the load catches up past its page.
    if (!log || !log.loaded) {
      if (hasLoadLatestInFlight(conversationId)) markLatestDirty(conversationId);
      return;
    }

    const applied = applyCreated(log, message);
    if (applied.gap) {
      void ensureCatchUp(conversationId).catch(() => {});
    } else if (applied.log !== log) {
      queryClient.setQueryData<MessageLog>(chatKeys.messages(epoch, conversationId), applied.log);
      // The bubble animates only for this live append, never for history or catch-up pages. An own
      // send is already animating as the pending bubble; if the socket frame lands before the send
      // response, marking it here would replay the animation on the pending-to-sent switch.
      if (message.senderId !== selfUserId) {
        markMessageLive(queryClient, epoch, conversationId, message.id);
      } else {
        handOffMatchingPending(conversationId, log.pending, message);
      }
    }
  }

  function handleMessageUpdated(conversationId: string, message: Message): void {
    const log = queryClient.getQueryData<MessageLog>(chatKeys.messages(epoch, conversationId));
    if (log && log.loaded) {
      const applied = applyUpdated(log, message);
      if (applied.dirty) {
        // The id is older than the loaded window; the page that later loads it carries its current
        // state. Unloading the log here would make message.created drop every new message.
        if (hasLoadLatestInFlight(conversationId)) markLatestDirty(conversationId);
      } else if (applied.log !== log) {
        queryClient.setQueryData<MessageLog>(chatKeys.messages(epoch, conversationId), applied.log);
      }
    } else if (hasLoadLatestInFlight(conversationId)) {
      markLatestDirty(conversationId);
    }

    if (message.threadRootId !== null) {
      const tKey = threadQueryKey(epoch, conversationId, message.threadRootId);
      const tLog = queryClient.getQueryData<ThreadLog>(tKey);
      if (tLog?.loaded) {
        const nextThread = applyThreadUpdated(tLog, message);
        if (nextThread !== tLog) {
          queryClient.setQueryData<ThreadLog>(tKey, nextThread);
        }
      }
    } else {
      const tKey = threadQueryKey(epoch, conversationId, message.id);
      const tLog = queryClient.getQueryData<ThreadLog>(tKey);
      if (tLog?.loaded && threadNeedsCatchUp(tLog, message)) {
        void ensureThreadCatchUp?.(conversationId, message.id).catch(() => {});
      }
    }

    queryClient.setQueryData<Message>(
      messageQueryKey(epoch, conversationId, message.id),
      (prev) => (prev && message.rev > prev.rev ? message : prev)
    );

    const pKey = pinsQueryKey(epoch, conversationId);
    const pinsLog = queryClient.getQueryData<PinsLog>(pKey);
    if (pinsLog?.loaded) {
      const idx = pinsLog.pins.findIndex((m) => m.id === message.id);
      if (message.pinnedAt === null) {
        if (idx !== -1 && message.rev > pinsLog.pins[idx].rev) {
          queryClient.setQueryData<PinsLog>(pKey, {
            ...pinsLog,
            pins: pinsLog.pins.filter((m) => m.id !== message.id),
          });
        }
      } else if (idx !== -1) {
        if (message.rev > pinsLog.pins[idx].rev) {
          queryClient.setQueryData<PinsLog>(pKey, {
            ...pinsLog,
            pins: pinsLog.pins.map((m, i) => (i === idx ? message : m)),
          });
        }
      } else {
        void queryClient.invalidateQueries({ queryKey: pKey });
      }
    }
  }

  function handleConversationRead(
    conversationId: string,
    lastReadSeq: number,
    eventUnreadCount: number | undefined
  ): void {
    const existing = getConversations()?.find((c) => c.id === conversationId);
    if (!existing) {
      void fetchAndUpsertConversation(conversationId).catch(() => {});
      return;
    }
    if (lastReadSeq < existing.lastReadSeq) return;

    const nextRead = Math.max(existing.lastReadSeq, lastReadSeq);
    // W2-13: with hidden replies the seq gap is not the unread count, so the server's count stands.
    const unreadCount =
      typeof existing.hiddenThroughSeq === 'number' && eventUnreadCount !== undefined
        ? Math.max(0, eventUnreadCount)
        : Math.max(0, eventUnreadCount ?? 0, existing.lastSeq - nextRead);
    setConversations((prev) =>
      upsertConversation(prev, {
        ...existing,
        lastReadSeq: nextRead,
        unreadCount,
      })
    );
  }

  function handleMembersAdded(conversationId: string): void {
    void track(
      queryClient.invalidateQueries({ queryKey: chatKeys.members(epoch, conversationId) })
    ).catch(() => {});
    void fetchAndUpsertConversation(conversationId).catch(() => {});
  }

  function evictConversation(conversationId: string): void {
    const delta = pendingBuzzDelta?.() ?? null;
    if (delta) recordLiveConversationLeft(delta, conversationId);
    clearMarkReadTimer(conversationId);
    queryClient.setQueryData<Conversation[]>(chatKeys.conversations(epoch), (prev) =>
      prev ? prev.filter((c) => c.id !== conversationId) : prev
    );
    queryClient.removeQueries({ queryKey: chatKeys.messages(epoch, conversationId), exact: true });
    queryClient.removeQueries({ queryKey: chatKeys.members(epoch, conversationId), exact: true });
    queryClient.removeQueries({ queryKey: ['chat', epoch, 'thread', conversationId] });
    queryClient.removeQueries({ queryKey: ['chat', epoch, 'pins', conversationId] });
    queryClient.removeQueries({ queryKey: ['chat', epoch, 'message', conversationId] });
    queryClient.removeQueries({ queryKey: ['chat', epoch, 'buzzReceipts', conversationId] });
    queryClient.removeQueries({ queryKey: ['chat', epoch, 'live', conversationId] });
    queryClient.setQueryData<PendingBuzz[]>(pendingBuzzesQueryKey(epoch), (prev) =>
      prev ? dropConversation(prev, conversationId) : prev
    );
    if (chatNav.getSnapshot().activeConversationId === conversationId) {
      chatNav.setActiveConversationId(null);
    }
  }

  function handleMessageBuzzed(event: MessageBuzzedEvent): void {
    const delta = pendingBuzzDelta?.() ?? null;
    if (delta) recordLiveBuzzed(delta, event, selfUserId);
    queryClient.setQueryData<PendingBuzz[]>(pendingBuzzesQueryKey(epoch), (prev) => {
      const base = prev ?? [];
      const next = applyBuzzed(base, event, selfUserId);
      return next === base ? prev : next;
    });
  }

  function handleMessageBuzzAcknowledged(event: MessageBuzzAcknowledgedEvent): void {
    const delta = pendingBuzzDelta?.() ?? null;
    if (delta) recordLiveBuzzAcknowledged(delta, event, selfUserId);
    queryClient.setQueryData<PendingBuzz[]>(pendingBuzzesQueryKey(epoch), (prev) =>
      prev ? applyBuzzAcknowledged(prev, event, selfUserId) : prev
    );
    patchBuzzReceiptsAcknowledged(queryClient, epoch, event);
  }

  function handleMembersRemoved(conversationId: string, userIds: string[]): void {
    if (userIds.length > 0) {
      const removed = new Set(userIds);
      queryClient.setQueryData<Member[]>(chatKeys.members(epoch, conversationId), (prev) =>
        prev ? prev.filter((m) => !removed.has(m.userId)) : prev
      );
    }
    void fetchAndUpsertConversation(conversationId).catch(() => {});
  }

  /** Patches the archive fields in the list, which the open room reads too; an unknown group is fetched. */
  function handleArchiveChanged(
    conversationId: string,
    archivedAt: string | null,
    archivedBy: string | null
  ): void {
    const list = getConversations();
    if (!list?.some((c) => c.id === conversationId)) {
      void fetchAndUpsertConversation(conversationId).catch(() => {});
      return;
    }
    setConversations((prev) =>
      (prev ?? []).map((c) =>
        c.id === conversationId && (c.archivedAt !== archivedAt || c.archivedBy !== archivedBy)
          ? { ...c, archivedAt, archivedBy }
          : c
      )
    );
    // A list fetch that started before this event may answer with the old archive state. Invalidating
    // cancels that fetch and runs a fresh one, so the stale answer never overwrites the patch.
    void queryClient.invalidateQueries({ queryKey: chatKeys.conversations(epoch) });
  }

  /** A role or ownership change: refetch the list, which carries every member's role. */
  function handleRolesChanged(conversationId: string): void {
    void track(
      queryClient.invalidateQueries({ queryKey: chatKeys.members(epoch, conversationId) })
    ).catch(() => {});
  }

  /** The removed user's room closes like a leave; they are told which group it was. */
  function notifyRemoved(conversationId: string): void {
    const conv = getConversations()?.find((c) => c.id === conversationId);
    const name = conv ? conversationDisplayName(conv) : 'a group';
    toast(`You were removed from ${name}`);
  }

  /** A dissolve removes the room for everyone in it; the toast names the group before the room is evicted. */
  function notifyDissolved(conversationId: string): void {
    if (takeSelfDissolved(conversationId)) return;
    const conv = getConversations()?.find((c) => c.id === conversationId);
    const name = conv ? conversationDisplayName(conv) : 'A group';
    toast(`${name} was dissolved. You no longer have access to it.`);
  }

  /**
   * W2-13. Turning the setting off changes nothing a member already holds. Turning it on lifts every
   * cut: the list is refetched, the open timeline reloads, and the other loaded timelines reload on
   * their next open (the resync plan unloads them).
   */
  function handleHistoryVisibilityChanged(conversationId: string, historyVisibleToNewMembers: boolean): void {
    const list = getConversations();
    if (!list?.some((c) => c.id === conversationId)) {
      void fetchAndUpsertConversation(conversationId).catch(() => {});
      return;
    }
    setConversations((prev) =>
      (prev ?? []).map((c) =>
        c.id === conversationId && c.historyVisibleToNewMembers !== historyVisibleToNewMembers
          ? { ...c, historyVisibleToNewMembers }
          : c
      )
    );
    if (historyVisibleToNewMembers) {
      // Every cut is lifted, so read receipts count those members again (W2-21).
      queryClient.setQueryData<Member[]>(chatKeys.members(epoch, conversationId), (prev) =>
        prev?.some((m) => m.hiddenThroughSeq !== null)
          ? prev.map((m) => (m.hiddenThroughSeq === null ? m : { ...m, hiddenThroughSeq: null }))
          : prev
      );
      void refreshAndCatchUp().catch(() => {});
    }
  }

  function handleMemberUpdated(conversationId: string, userId: string, isActive: boolean): void {
    patchMember(conversationId, userId, (m) => (m.isActive === isActive ? m : { ...m, isActive }));
  }

  function handleMemberRead(conversationId: string, userId: string, lastReadSeq: number): void {
    patchMember(conversationId, userId, (m) => {
      const nextSeq = Math.max(m.lastReadSeq, lastReadSeq);
      return nextSeq === m.lastReadSeq ? m : { ...m, lastReadSeq: nextSeq };
    });
  }

  function handleFrame(frame: unknown): void {
    if (isStopped()) return;
    const parsed = parseChatWsFrame(frame);
    if (!parsed) return;

    switch (parsed.kind) {
      case 'ready':
        void refreshAndCatchUp();
        break;
      case 'message.created':
        handleMessageCreated(parsed.conversationId, parsed.message);
        break;
      case 'message.updated':
        handleMessageUpdated(parsed.conversationId, parsed.message);
        break;
      case 'message.buzzed':
        handleMessageBuzzed(parsed);
        break;
      case 'message.buzz_acknowledged':
        handleMessageBuzzAcknowledged(parsed);
        break;
      case 'conversation.created':
        void fetchAndUpsertConversation(parsed.conversationId).catch(() => {});
        break;
      case 'conversation.read':
        handleConversationRead(parsed.conversationId, parsed.lastReadSeq, parsed.unreadCount);
        break;
      case 'conversation.members_added':
        handleMembersAdded(parsed.conversationId);
        break;
      case 'conversation.left':
        if (parsed.reason === 'removed') notifyRemoved(parsed.conversationId);
        if (parsed.reason === 'dissolved') notifyDissolved(parsed.conversationId);
        evictConversation(parsed.conversationId);
        break;
      case 'conversation.roles_changed':
        handleRolesChanged(parsed.conversationId);
        break;
      case 'conversation.members_removed':
        handleMembersRemoved(parsed.conversationId, parsed.userIds);
        break;
      case 'conversation.member_updated':
        handleMemberUpdated(parsed.conversationId, parsed.userId, parsed.isActive);
        break;
      case 'conversation.member_read':
        handleMemberRead(parsed.conversationId, parsed.userId, parsed.lastReadSeq);
        break;
      case 'conversation.archived':
        handleArchiveChanged(parsed.conversationId, parsed.archivedAt, parsed.archivedBy);
        break;
      case 'conversation.unarchived':
        handleArchiveChanged(parsed.conversationId, null, null);
        break;
      case 'conversation.history_visibility_changed':
        handleHistoryVisibilityChanged(parsed.conversationId, parsed.historyVisibleToNewMembers);
        break;
    }
  }

  return {
    handleFrame,
    applyMessageToConversationList,
    applySenderReadToMembersCache,
    evictConversation,
  };
}
