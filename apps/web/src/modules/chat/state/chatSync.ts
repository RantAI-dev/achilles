import type { QueryClient } from '@tanstack/react-query';
import {
  getConversation,
  leaveConversation,
  listConversations,
  listMessages,
  markRead as markReadApi,
  sendMessage,
  type Conversation,
  type Message,
  type SendMentions,
} from '../../../api/clients/chat';
import { isApiError } from '../../../api/errors';
import { refreshIfArchived } from './archivedRefresh';
import type { Transport } from '../../../api/http';
import { chatKeys } from '../../../api/queries/chatKeys';
import type { WsTransport } from '../../../api/ws';
import { createChatEventHandler } from './chatEvents';
import { clearMessageLive } from './liveMessages';
import { chatNav, hasChatNavigated } from './chatNav';
import { mergeServerConversations, upsertConversation } from './conversationList';
import {
  EMPTY_LOG,
  addPending,
  failPending,
  mergeLatest,
  mergeOlder,
  resolvePending,
  type MessageLog,
} from './messageLog';
import { defaultIdempotencyKey, isRetryableSendError, mainTimeline } from './messagePatches';
import { createPendingBuzzReloadScope } from './pendingBuzzes';
import { handOffPendingEnter } from './pendingEnter';
import { findQuotedMessage, quotedSummaryFromMessage } from './quoteReply';
import { catchUpLoadedConversations, executeResyncPlan, readableSeq, runAfterSeqCatchUp } from './resyncPlan';
import {
  applyThreadCreated,
  catchUpThreadReplies,
  threadQueryKey,
  type ThreadLog,
} from './threadLog';

export { compareConversationsDesc, dedupeAndSortConversations, upsertConversation } from './conversationList';

export interface ResyncTargetSnapshot {
  openConversationId: string | null;
  openThreadRootId: string | null;
  pinsOpen: boolean;
}

export interface ChatSyncDeps {
  transport: Transport;
  ws: WsTransport;
  queryClient: QueryClient;
  epoch: number;
  selfUserId: string;
  newKey?: () => string;
  retryDelaysMs?: readonly number[];
  markReadDebounceMs?: number;
  isConversationActive?: (id: string) => boolean;
  getResyncTarget?: () => ResyncTargetSnapshot;
}

export interface ChatSync {
  start(): void;
  stop(): void;
  loadConversations(): Promise<Conversation[]>;
  loadLatest(id: string): Promise<MessageLog>;
  loadOlder(id: string): Promise<MessageLog>;
  send(
    id: string,
    body: string,
    attachmentIds?: string[],
    threadRootId?: string | null,
    mentions?: SendMentions,
    replyToMessageId?: string | null
  ): Promise<Message | null>;
  retry(id: string, key: string): Promise<Message | null>;
  markRead(id: string): void;
  leave(id: string, transferTo?: string): Promise<void>;
  idle(): Promise<void>;
}

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [500, 2000];
const DEFAULT_MARK_READ_DEBOUNCE_MS = 500;
const PAGE_LIMIT = 50;
const CATCH_UP_LIMIT = 100;

export function createChatSync(deps: ChatSyncDeps): ChatSync {
  const {
    transport,
    ws,
    queryClient,
    epoch,
    selfUserId,
    newKey = defaultIdempotencyKey,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    markReadDebounceMs = DEFAULT_MARK_READ_DEBOUNCE_MS,
    isConversationActive,
    getResyncTarget,
  } = deps;

  let stopped = false;
  let unsubFrame: (() => void) | null = null;
  let unsubResync: (() => void) | null = null;

  let inFlightCount = 0;
  const idleWaiters: Array<() => void> = [];

  const catchUpLocks = new Map<string, { promise: Promise<void>; dirty: boolean }>();
  const convFetchLocks = new Map<string, Promise<Conversation | null>>();
  const loadLatestLocks = new Map<string, Promise<MessageLog>>();
  // Conversations whose in-flight initial load already missed a message.created event; loadLatest
  // drains them through ensureCatchUp so the shared lock keeps the event (decision 22).
  const latestDirty = new Set<string>();
  const loadOlderLocks = new Map<string, Promise<MessageLog>>();
  const markReadTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sleepTimers = new Set<{ timer: ReturnType<typeof setTimeout>; resolve: (ok: boolean) => void }>();
  let refreshLock: { promise: Promise<void>; dirty: boolean } | null = null;
  // Coordinates route-24 reloads with the live buzz events so a reload cannot overwrite them.
  const pendingBuzzReload = createPendingBuzzReloadScope();

  function track<T>(p: Promise<T>): Promise<T> {
    inFlightCount += 1;
    return p.finally(() => {
      inFlightCount -= 1;
      if (inFlightCount === 0) {
        const waiters = idleWaiters.splice(0, idleWaiters.length);
        for (const resolve of waiters) resolve();
      }
    });
  }

  function idle(): Promise<void> {
    if (inFlightCount === 0) return Promise.resolve();
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
    });
  }

  function sleepCancellable(ms: number): Promise<boolean> {
    if (stopped) return Promise.resolve(false);
    return new Promise((resolve) => {
      const entry = {
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
        resolve,
      };
      entry.timer = setTimeout(() => {
        sleepTimers.delete(entry);
        resolve(!stopped);
      }, ms);
      sleepTimers.add(entry);
    });
  }

  function getConversations(): Conversation[] | undefined {
    return queryClient.getQueryData<Conversation[]>(chatKeys.conversations(epoch));
  }

  function setConversations(updater: (prev: Conversation[] | undefined) => Conversation[]): Conversation[] {
    const next = updater(getConversations());
    queryClient.setQueryData<Conversation[]>(chatKeys.conversations(epoch), next);
    return next;
  }

  function getLog(id: string): MessageLog | undefined {
    return queryClient.getQueryData<MessageLog>(chatKeys.messages(epoch, id));
  }

  function updateLog(id: string, updater: (prev: MessageLog) => MessageLog): MessageLog {
    const current = getLog(id) ?? EMPTY_LOG;
    const next = updater(current);
    queryClient.setQueryData<MessageLog>(chatKeys.messages(epoch, id), next);
    return next;
  }

  async function loadConversations(): Promise<Conversation[]> {
    return track(
      (async () => {
        const startSnapshot = getConversations();
        const list = await listConversations(transport);
        const merged = mergeServerConversations(startSnapshot, getConversations(), list);
        queryClient.setQueryData<Conversation[]>(chatKeys.conversations(epoch), merged);
        return merged;
      })()
    );
  }

  async function fetchAndUpsertConversation(id: string): Promise<Conversation | null> {
    const existing = convFetchLocks.get(id);
    if (existing) return existing;

    const promise = track(
      (async () => {
        try {
          const conv = await getConversation(transport, id);
          if (stopped) return null;
          setConversations((prev) => upsertConversation(prev, conv));
          return conv;
        } catch (err) {
          if (isApiError(err) && (err.status === 404 || err.status === 403)) {
            return null;
          }
          throw err;
        } finally {
          convFetchLocks.delete(id);
        }
      })()
    );

    convFetchLocks.set(id, promise);
    return promise;
  }

  function ensureCatchUp(id: string): Promise<void> {
    const existing = catchUpLocks.get(id);
    if (existing) {
      existing.dirty = true;
      return existing.promise;
    }

    const state = { dirty: false, promise: undefined as unknown as Promise<void> };
    state.promise = track(
      (async () => {
        try {
          do {
            state.dirty = false;
            await runAfterSeqCatchUp({
              id,
              limit: CATCH_UP_LIMIT,
              transport,
              isStopped: () => stopped,
              getLog,
              updateLog,
              lastSeqOf: (convId) => getConversations()?.find((c) => c.id === convId)?.lastSeq ?? 0,
            });
          } while (state.dirty && !stopped);
        } finally {
          catchUpLocks.delete(id);
        }
      })()
    );

    catchUpLocks.set(id, state);
    return state.promise;
  }

  function refreshAndCatchUp(): Promise<void> {
    if (refreshLock) {
      refreshLock.dirty = true;
      return refreshLock.promise;
    }

    const state = { dirty: false, promise: undefined as unknown as Promise<void> };
    state.promise = track(
      (async () => {
        try {
          do {
            state.dirty = false;
            const [convs] = await Promise.all([
              loadConversations(),
              pendingBuzzReload.run(transport, queryClient, epoch, () => stopped),
            ]);
            if (stopped) return;

            const navTarget = getResyncTarget
              ? getResyncTarget()
              : hasChatNavigated()
                ? {
                    openConversationId: chatNav.getSnapshot().activeConversationId,
                    openThreadRootId: chatNav.getSnapshot().openThreadRootId,
                    pinsOpen: chatNav.getSnapshot().pinsOpen,
                  }
                : null;

            if (navTarget !== null) {
              await executeResyncPlan({
                navTarget,
                convs,
                transport,
                queryClient,
                epoch,
                pageLimit: PAGE_LIMIT,
                isStopped: () => stopped,
                getLog,
                updateLog,
                hasLoadLatestInFlight: (id) => loadLatestLocks.has(id),
                markLatestDirty: (id) => latestDirty.add(id),
                ensureCatchUp,
              });
            } else {
              await catchUpLoadedConversations({
                convs,
                getLog,
                hasLoadLatestInFlight: (id) => loadLatestLocks.has(id),
                markLatestDirty: (id) => latestDirty.add(id),
                ensureCatchUp,
              });
            }
          } while (state.dirty && !stopped);
        } catch {
          // Transient refresh errors should not break future live frames or reconnects.
        } finally {
          refreshLock = null;
        }
      })()
    );

    refreshLock = state;
    return state.promise;
  }

  async function loadLatest(id: string): Promise<MessageLog> {
    const existing = loadLatestLocks.get(id);
    if (existing) return existing;

    const promise = track(
      (async () => {
        try {
          const page = await listMessages(transport, id, { limit: PAGE_LIMIT });
          const dirty = latestDirty.delete(id);
          clearMessageLive(queryClient, epoch, id);
          let merged = updateLog(id, (prev) => mergeLatest(prev, page.data, page.nextCursor));
          if (merged.messages.some((m) => m.threadRootId !== null)) {
            for (let extra = 0; extra < 3; extra += 1) {
              if (stopped || !merged.hasOlder || !merged.olderCursor) break;
              if (mainTimeline(merged.messages).length >= 20) break;
              const olderPage = await listMessages(transport, id, {
                cursor: merged.olderCursor,
                limit: PAGE_LIMIT,
              });
              if (stopped) break;
              merged = updateLog(id, (prev) => mergeOlder(prev, olderPage.data, olderPage.nextCursor));
            }
          }
          if (!dirty) return merged;
          // Events that landed mid-load sit past the page's loadedSeq; catch up via the shared
          // afterSeq loop so they are not dropped (decision 22).
          await ensureCatchUp(id);
          return getLog(id) ?? merged;
        } finally {
          loadLatestLocks.delete(id);
          latestDirty.delete(id);
        }
      })()
    );

    loadLatestLocks.set(id, promise);
    return promise;
  }

  async function loadOlder(id: string): Promise<MessageLog> {
    const current = getLog(id);
    if (!current || !current.hasOlder || !current.olderCursor) {
      return current ?? EMPTY_LOG;
    }

    const existing = loadOlderLocks.get(id);
    if (existing) return existing;

    const cursor = current.olderCursor;
    const promise = track(
      (async () => {
        try {
          const page = await listMessages(transport, id, { cursor, limit: PAGE_LIMIT });
          return updateLog(id, (prev) => mergeOlder(prev, page.data, page.nextCursor));
        } finally {
          loadOlderLocks.delete(id);
        }
      })()
    );

    loadOlderLocks.set(id, promise);
    return promise;
  }

  const events = createChatEventHandler({
    queryClient,
    epoch,
    selfUserId,
    isStopped: () => stopped,
    isConversationActive,
    track,
    pendingBuzzDelta: pendingBuzzReload.current,
    fetchAndUpsertConversation,
    ensureCatchUp,
    ensureThreadCatchUp: (conversationId, rootId) =>
      track(catchUpThreadReplies(transport, queryClient, epoch, conversationId, rootId, () => stopped)),
    refreshAndCatchUp,
    hasLoadLatestInFlight: (id) => loadLatestLocks.has(id),
    markLatestDirty: (id) => {
      latestDirty.add(id);
    },
    clearMarkReadTimer: (id) => {
      const timer = markReadTimers.get(id);
      if (timer !== undefined) {
        clearTimeout(timer);
        markReadTimers.delete(id);
      }
    },
  });

  async function performSendWithRetries(
    id: string,
    key: string,
    body: string,
    attachmentIds: string[],
    threadRootId: string | null = null,
    mentions?: SendMentions,
    replyToMessageId: string | null = null
  ): Promise<Message | null> {
    const totalAttempts = 1 + retryDelaysMs.length;
    for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
      if (stopped) {
        updateLog(id, (prev) => failPending(prev, key, true));
        return null;
      }
      try {
        const msg = await sendMessage(transport, id, key, body, attachmentIds, threadRootId, mentions, replyToMessageId);
        const beforeLog = getLog(id);
        // A log that only holds pending sends was never loaded; a resolved send is simply held.
        const hadLoadedLog = beforeLog?.loaded === true;
        const prevLoadedSeq = beforeLog?.loadedSeq ?? 0;

        handOffPendingEnter(id, key, msg.id);
        updateLog(id, (prev) => resolvePending(prev, key, msg));
        if (msg.threadRootId !== null) {
          const tKey = threadQueryKey(epoch, id, msg.threadRootId);
          const tLog = queryClient.getQueryData<ThreadLog>(tKey);
          if (tLog?.loaded) {
            const nextThread = applyThreadCreated(tLog, msg);
            if (nextThread !== tLog) queryClient.setQueryData<ThreadLog>(tKey, nextThread);
          }
        }
        events.applyMessageToConversationList(id, msg);
        events.applySenderReadToMembersCache(id, msg.senderId, msg.seq);

        if (hadLoadedLog && msg.seq > prevLoadedSeq + 1) {
          void ensureCatchUp(id).catch(() => {});
        }
        return msg;
      } catch (err) {
        refreshIfArchived(err, queryClient, epoch);
        const retryable = isRetryableSendError(err);
        if (!retryable || attempt >= retryDelaysMs.length) {
          updateLog(id, (prev) => failPending(prev, key, retryable));
          return null;
        }
        const ok = await sleepCancellable(retryDelaysMs[attempt]);
        if (!ok) {
          updateLog(id, (prev) => failPending(prev, key, true));
          return null;
        }
      }
    }
    updateLog(id, (prev) => failPending(prev, key, true));
    return null;
  }

  async function send(
    id: string,
    body: string,
    attachmentIds: string[] = [],
    threadRootId: string | null = null,
    mentions?: SendMentions,
    replyToMessageId?: string | null
  ): Promise<Message | null> {
    const key = newKey();
    const groupIds = mentions?.mentionGroupIds ?? [];
    const storedMentions =
      mentions && (mentions.mentionUserIds.length > 0 || mentions.hasMentionAll || groupIds.length > 0)
        ? {
            mentionUserIds: [...mentions.mentionUserIds],
            hasMentionAll: mentions.hasMentionAll,
            ...(groupIds.length > 0 ? { mentionGroupIds: [...groupIds] } : {}),
          }
        : undefined;
    const quoted = replyToMessageId
      ? quotedSummaryFromMessage(findQuotedMessage(queryClient, epoch, id, replyToMessageId))
      : undefined;
    updateLog(id, (prev) =>
      addPending(prev, {
        key,
        body,
        attachmentIds: [...attachmentIds],
        ...(threadRootId ? { threadRootId } : {}),
        ...(storedMentions ? { mentions: storedMentions } : {}),
        ...(replyToMessageId ? { replyToMessageId, quoted } : {}),
        status: 'sending',
        retryable: true,
      })
    );
    return performSendWithRetries(id, key, body, attachmentIds, threadRootId, storedMentions, replyToMessageId ?? null);
  }

  async function retry(id: string, key: string): Promise<Message | null> {
    const pending = getLog(id)?.pending.find((p) => p.key === key);
    if (!pending || !pending.retryable) return null;
    updateLog(id, (prev) => addPending(prev, { ...pending, status: 'sending' }));
    return performSendWithRetries(
      id,
      key,
      pending.body,
      pending.attachmentIds,
      pending.threadRootId ?? null,
      pending.mentions,
      pending.replyToMessageId ?? null
    );
  }

  function markRead(id: string): void {
    const conv = getConversations()?.find((c) => c.id === id);
    const seq = readableSeq(getLog(id), conv);
    if (seq <= 0 || (conv && seq <= conv.lastReadSeq)) return;

    const prevTimer = markReadTimers.get(id);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
    }

    const timer = setTimeout(() => {
      markReadTimers.delete(id);
      if (stopped) return;
      const latestConv = getConversations()?.find((c) => c.id === id);
      const latestSeq = readableSeq(getLog(id), latestConv);
      if (latestSeq <= 0 || (latestConv && latestSeq <= latestConv.lastReadSeq)) return;

      void track(
        markReadApi(transport, id, latestSeq)
          .then((readState) => {
            if (stopped) return;
            const currentConv = getConversations()?.find((c) => c.id === id);
            if (!currentConv) return;
            const nextRead = Math.max(currentConv.lastReadSeq, readState.lastReadSeq);
            setConversations((prev) =>
              upsertConversation(prev, {
                ...currentConv,
                lastReadSeq: nextRead,
                unreadCount: nextRead >= currentConv.lastSeq ? 0 : readState.unreadCount,
              })
            );
          })
          .catch(() => {})
      );
    }, markReadDebounceMs);

    markReadTimers.set(id, timer);
  }

  async function leave(id: string, transferTo?: string): Promise<void> {
    return track(
      (async () => {
        await leaveConversation(transport, id, transferTo);
        events.evictConversation(id);
      })()
    );
  }

  function start(): void {
    stopped = false;
    if (unsubFrame === null) {
      unsubFrame = ws.onFrame(events.handleFrame);
    }
    if (unsubResync === null) {
      unsubResync = ws.onResync(() => {
        if (!stopped) void refreshAndCatchUp();
      });
    }
  }

  function stop(): void {
    stopped = true;
    unsubFrame?.();
    unsubFrame = null;
    unsubResync?.();
    unsubResync = null;
    for (const timer of markReadTimers.values()) {
      clearTimeout(timer);
    }
    markReadTimers.clear();
    for (const entry of sleepTimers) {
      clearTimeout(entry.timer);
      entry.resolve(false);
    }
    sleepTimers.clear();
  }

  return {
    start,
    stop,
    loadConversations,
    loadLatest,
    loadOlder,
    send,
    retry,
    markRead,
    leave,
    idle,
  };
}
