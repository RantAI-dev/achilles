import type { QueryClient } from '@tanstack/react-query';
import {
  getConversation,
  listConversations,
  listMessages,
  markRead as markReadApi,
  sendMessage,
  type Conversation,
  type Message,
} from '../../../api/clients/chat';
import { isApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import { chatKeys } from '../../../api/queries/chatKeys';
import type { WsTransport } from '../../../api/ws';
import {
  applyMessageSummaryToConversation,
  mergeServerConversations,
  upsertConversation,
} from './conversationList';
import {
  EMPTY_LOG,
  addPending,
  applyCreated,
  failPending,
  mergeLatest,
  mergeNewer,
  mergeOlder,
  resolvePending,
  type MessageLog,
} from './messageLog';
import { parseChatWsFrame } from './wsFrame';

export { compareConversationsDesc, dedupeAndSortConversations, upsertConversation } from './conversationList';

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
}

export interface ChatSync {
  start(): void;
  stop(): void;
  loadConversations(): Promise<Conversation[]>;
  loadLatest(id: string): Promise<MessageLog>;
  loadOlder(id: string): Promise<MessageLog>;
  send(id: string, body: string, attachmentIds?: string[]): Promise<Message | null>;
  retry(id: string, key: string): Promise<Message | null>;
  markRead(id: string): void;
  idle(): Promise<void>;
}

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [500, 2000];
const DEFAULT_MARK_READ_DEBOUNCE_MS = 500;
const PAGE_LIMIT = 50;
const CATCH_UP_LIMIT = 100;

function defaultNewKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Door 1 over plain HTTP on a LAN IP lacks a secure context for randomUUID.
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `k-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function isRetryableSendError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AbortError') return false;
  if (!isApiError(err)) return true;
  return err.status === 0 || err.status === 429 || err.status >= 500;
}

export function createChatSync(deps: ChatSyncDeps): ChatSync {
  const {
    transport,
    ws,
    queryClient,
    epoch,
    selfUserId,
    newKey = defaultNewKey,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    markReadDebounceMs = DEFAULT_MARK_READ_DEBOUNCE_MS,
    isConversationActive,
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
  // drains them through ensureCatchUp so the shared per-conversation lock keeps the event from
  // being lost (decision 22).
  const latestDirty = new Set<string>();
  const loadOlderLocks = new Map<string, Promise<MessageLog>>();
  const markReadTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sleepTimers = new Set<{ timer: ReturnType<typeof setTimeout>; resolve: (ok: boolean) => void }>();
  let refreshLock: { promise: Promise<void>; dirty: boolean } | null = null;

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
        const list = await listConversations(transport);
        const merged = mergeServerConversations(getConversations(), list);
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

  async function runAfterSeqLoop(id: string): Promise<void> {
    const current = getLog(id);
    // Catch-up pages a loaded log forward; an unloaded log holds sends until its page is loaded.
    if (!current || !current.loaded) return;
    let cursor: string | undefined;
    const afterSeq = current.loadedSeq;

    for (;;) {
      if (stopped) return;
      const page = await listMessages(
        transport,
        id,
        cursor !== undefined ? { cursor, limit: CATCH_UP_LIMIT } : { afterSeq, limit: CATCH_UP_LIMIT }
      );
      if (stopped) return;
      if (page.data.length > 0) {
        updateLog(id, (prev) => mergeNewer(prev, page.data));
      }
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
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
            await runAfterSeqLoop(id);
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
            const convs = await loadConversations();
            if (stopped) return;
            const catchUps: Promise<void>[] = [];
            for (const conv of convs) {
              const log = getLog(conv.id);
              if (log?.loaded) {
                if (conv.lastSeq > log.loadedSeq) {
                  catchUps.push(ensureCatchUp(conv.id));
                }
              } else if (loadLatestLocks.has(conv.id) && conv.lastSeq > 0) {
                // The initial load is still in flight (the log may already hold own sends);
                // marking it dirty makes the load drain the tail through the shared lock (decision 22).
                latestDirty.add(conv.id);
              }
            }
            if (catchUps.length > 0) {
              await Promise.all(catchUps);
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
          const merged = updateLog(id, (prev) => mergeLatest(prev, page.data, page.nextCursor));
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

  function applyMessageToConversationList(conversationId: string, message: Message): void {
    const list = getConversations();
    const existing = list?.find((c) => c.id === conversationId);
    if (!existing) {
      void fetchAndUpsertConversation(conversationId).catch(() => {});
      return;
    }
    if (message.seq <= existing.lastSeq) return;

    const updated = applyMessageSummaryToConversation(
      existing,
      message,
      selfUserId,
      isConversationActive?.(conversationId) ?? false
    );
    setConversations((prev) => upsertConversation(prev, updated));
  }

  function handleMessageCreated(conversationId: string, message: Message): void {
    applyMessageToConversationList(conversationId, message);

    const log = getLog(conversationId);
    // No log, or one holding only own sends, was never loaded: it must not page history for a gap.
    // If its initial load is in flight, mark it dirty so the load catches up past its page.
    if (!log || !log.loaded) {
      if (loadLatestLocks.has(conversationId)) latestDirty.add(conversationId);
      return;
    }

    const applied = applyCreated(log, message);
    if (applied.gap) {
      void ensureCatchUp(conversationId).catch(() => {});
    } else if (applied.log !== log) {
      queryClient.setQueryData<MessageLog>(chatKeys.messages(epoch, conversationId), applied.log);
    }
  }

  function handleConversationRead(conversationId: string, lastReadSeq: number): void {
    const existing = getConversations()?.find((c) => c.id === conversationId);
    if (existing && lastReadSeq > existing.lastReadSeq) {
      const nextRead = Math.max(existing.lastReadSeq, lastReadSeq);
      setConversations((prev) =>
        upsertConversation(prev, {
          ...existing,
          lastReadSeq: nextRead,
          unreadCount: nextRead >= existing.lastSeq ? 0 : existing.unreadCount,
        })
      );
    }
    void fetchAndUpsertConversation(conversationId).catch(() => {});
  }

  function handleMembersAdded(conversationId: string): void {
    void track(
      queryClient.invalidateQueries({ queryKey: chatKeys.members(epoch, conversationId) })
    ).catch(() => {});
    void fetchAndUpsertConversation(conversationId).catch(() => {});
  }

  function handleFrame(frame: unknown): void {
    if (stopped) return;
    const parsed = parseChatWsFrame(frame);
    if (!parsed) return;

    switch (parsed.kind) {
      case 'ready':
        void refreshAndCatchUp();
        break;
      case 'message.created':
        handleMessageCreated(parsed.conversationId, parsed.message);
        break;
      case 'conversation.created':
        void fetchAndUpsertConversation(parsed.conversationId).catch(() => {});
        break;
      case 'conversation.read':
        handleConversationRead(parsed.conversationId, parsed.lastReadSeq);
        break;
      case 'conversation.members_added':
        handleMembersAdded(parsed.conversationId);
        break;
    }
  }

  async function performSendWithRetries(
    id: string,
    key: string,
    body: string,
    attachmentIds: string[]
  ): Promise<Message | null> {
    const totalAttempts = 1 + retryDelaysMs.length;
    for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
      if (stopped) {
        updateLog(id, (prev) => failPending(prev, key, true));
        return null;
      }
      try {
        const msg = await sendMessage(transport, id, key, body, attachmentIds);
        const beforeLog = getLog(id);
        // A log that only holds pending sends was never loaded; a resolved send is simply held.
        const hadLoadedLog = beforeLog?.loaded === true;
        const prevLoadedSeq = beforeLog?.loadedSeq ?? 0;

        updateLog(id, (prev) => resolvePending(prev, key, msg));
        applyMessageToConversationList(id, msg);

        if (hadLoadedLog && msg.seq > prevLoadedSeq + 1) {
          void ensureCatchUp(id).catch(() => {});
        }
        return msg;
      } catch (err) {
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
    attachmentIds: string[] = []
  ): Promise<Message | null> {
    const key = newKey();
    updateLog(id, (prev) =>
      addPending(prev, {
        key,
        body,
        attachmentIds: [...attachmentIds],
        status: 'sending',
        retryable: true,
      })
    );
    return performSendWithRetries(id, key, body, attachmentIds);
  }

  async function retry(id: string, key: string): Promise<Message | null> {
    const pending = getLog(id)?.pending.find((p) => p.key === key);
    if (!pending || !pending.retryable) return null;
    updateLog(id, (prev) =>
      addPending(prev, {
        ...pending,
        status: 'sending',
      })
    );
    return performSendWithRetries(id, key, pending.body, pending.attachmentIds);
  }

  function markRead(id: string): void {
    const seq = getLog(id)?.loadedSeq ?? 0;
    const conv = getConversations()?.find((c) => c.id === id);
    if (seq <= 0 || (conv && seq <= conv.lastReadSeq)) return;

    const prevTimer = markReadTimers.get(id);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
    }

    const timer = setTimeout(() => {
      markReadTimers.delete(id);
      if (stopped) return;
      const latestSeq = getLog(id)?.loadedSeq ?? 0;
      const latestConv = getConversations()?.find((c) => c.id === id);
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

  function start(): void {
    stopped = false;
    if (unsubFrame === null) {
      unsubFrame = ws.onFrame(handleFrame);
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
    idle,
  };
}
