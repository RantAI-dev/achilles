import type { QueryClient } from '@tanstack/react-query';
import {
  listMeetingMessages,
  type MeetingDetail,
  type MeetingMessage,
} from '../../../api/clients/meetings';
import { isApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import { meetingQueryClient } from '../../../api/queries/meetingKeys';
import type { WsTransport } from '../../../api/ws';
import { registerStoreReset } from '../../../store/resetRegistry';
import {
  advanceLoadedSeq,
  emptyMessageLog,
  mergeDedupeAndSort,
  mergeOlder,
} from '../../chat/state/messageLog';
import {
  DEFAULT_MEETING_CHAT_TIMERS,
  PAGE_LIMIT,
  createCancellableSleeps,
  isReadyFrame,
  parseMeetingMessageCreatedFrame,
  startCatchUpLoop,
  type CatchUpState,
  type MeetingChatTimers,
} from './meetingChatCatchUp';
import {
  createMeetingChatSendQueue,
  markMatchingOwnPending,
  toUnsentList,
  type MeetingChatUnsent,
  type MeetingMessageLog,
  type MeetingPendingMessage,
} from './meetingChatSendQueue';

export { parseMeetingMessageCreatedFrame };
export type { MeetingChatTimers, MeetingChatUnsent, MeetingMessageLog, MeetingPendingMessage };

export type AdmissionState = MeetingDetail['participants'][number]['admissionState'] | null;

export interface MeetingChatLiveMessage {
  message: MeetingMessage;
  at: number;
}

export interface MeetingChatSnapshot {
  status: 'loading' | 'error' | 'ready';
  log: MeetingMessageLog;
  unsent: readonly MeetingChatUnsent[];
  isLoadingOlder: boolean;
  olderFailed: boolean;
  lastLive: MeetingChatLiveMessage | null;
}

export interface MeetingChatSyncDeps {
  transport: Transport;
  ws: WsTransport;
  queryClient: QueryClient;
  epoch: number;
  meetingId: string;
  selfUserId: string;
  newKey?: () => string;
  sendRetryDelaysMs?: readonly number[];
  catchUpRetryDelaysMs?: readonly number[];
  timers?: MeetingChatTimers;
  now?: () => number;
  onRefreshDetail?: () => void;
}

export interface MeetingChatSync {
  start(initialAdmissionState?: AdmissionState): void;
  stop(): void;
  loadLatest(): Promise<void>;
  loadOlder(): Promise<void>;
  reload(): void;
  send(body: string): void;
  retry(): void;
  remove(key: string): void;
  handleAdmissionChange(next: AdmissionState): void;
  recoverFrom404(admissionState: AdmissionState): void;
  getSnapshot(): MeetingChatSnapshot;
  subscribe(listener: () => void): () => void;
  idle(): Promise<void>;
}

const EMPTY_MEETING_LOG: MeetingMessageLog = emptyMessageLog<MeetingMessage, MeetingPendingMessage>();

export const meetingChatKey = (epoch: number, meetingId: string) =>
  ['meeting-chat', epoch, meetingId] as const;

registerStoreReset(() => {
  meetingQueryClient.removeQueries({ predicate: (q) => q.queryKey[0] === 'meeting-chat' });
});

function isReadableAdmission(admissionState: AdmissionState | undefined): boolean {
  return admissionState !== 'rejected' && admissionState !== null;
}

export function createMeetingChatSync(deps: MeetingChatSyncDeps): MeetingChatSync {
  const {
    transport,
    ws,
    queryClient,
    epoch,
    meetingId,
    selfUserId,
    newKey,
    sendRetryDelaysMs,
    catchUpRetryDelaysMs,
    timers = DEFAULT_MEETING_CHAT_TIMERS,
    now = () => Date.now(),
    onRefreshDetail,
  } = deps;

  const queryKey = meetingChatKey(epoch, meetingId);

  // The log is written with setQueryData and has no query observer; the default gcTime would
  // collect it five minutes after the last write while the meeting is still open.
  queryClient.setQueryDefaults(['meeting-chat'], { gcTime: Infinity });

  let stopped = false;
  let started = false;
  let generation = 0;
  let loadStatus: 'loading' | 'error' | 'ready' = 'loading';
  let isLoadingOlder = false;
  let olderFailed = false;
  let lastLive: MeetingChatLiveMessage | null = null;
  let blockedBy404 = false;

  let unsubFrame: (() => void) | null = null;
  let unsubResync: (() => void) | null = null;
  let unsubCache: (() => void) | null = null;

  let loadLatestInFlight: { promise: Promise<void>; controller: AbortController; gen: number } | null =
    null;
  let latestDirty = false;
  let loadOlderInFlight: AbortController | null = null;
  let catchUpLock: CatchUpState | null = null;

  let inFlightCount = 0;
  const idleWaiters: Array<() => void> = [];
  const sleeps = createCancellableSleeps(timers);
  const listeners = new Set<() => void>();
  let cachedSnapshot: MeetingChatSnapshot | null = null;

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

  function getLog(): MeetingMessageLog | undefined {
    return queryClient.getQueryData<MeetingMessageLog>(queryKey);
  }

  function updateLog(updater: (prev: MeetingMessageLog) => MeetingMessageLog): MeetingMessageLog {
    const current = getLog() ?? EMPTY_MEETING_LOG;
    const next = updater(current);
    queryClient.setQueryData<MeetingMessageLog>(queryKey, next);
    return next;
  }

  function notifyListeners(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function getSnapshot(): MeetingChatSnapshot {
    const currentLog = getLog() ?? EMPTY_MEETING_LOG;
    if (
      cachedSnapshot &&
      cachedSnapshot.log === currentLog &&
      cachedSnapshot.status === loadStatus &&
      cachedSnapshot.isLoadingOlder === isLoadingOlder &&
      cachedSnapshot.olderFailed === olderFailed &&
      cachedSnapshot.lastLive === lastLive
    ) {
      return cachedSnapshot;
    }
    cachedSnapshot = {
      status: loadStatus,
      log: currentLog,
      unsent: toUnsentList(currentLog.pending),
      isLoadingOlder,
      olderFailed,
      lastLive,
    };
    return cachedSnapshot;
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function sleepCancellable(ms: number, genAtStart: number) {
    return sleeps.sleep(ms, () => stopped || generation !== genAtStart);
  }

  function cancelSleeps(): void {
    sleeps.cancelAll();
  }

  function abortGetRequests(): void {
    loadLatestInFlight?.controller.abort();
    loadLatestInFlight = null;
    latestDirty = false;
    loadOlderInFlight?.abort();
    loadOlderInFlight = null;
    if (catchUpLock) {
      catchUpLock.controller.abort();
      catchUpLock = null;
    }
    isLoadingOlder = false;
  }

  function dropConfirmedLog(): void {
    updateLog((prev) => ({
      ...prev,
      messages: [],
      loadedSeq: 0,
      olderCursor: null,
      hasOlder: false,
      loaded: false,
    }));
  }

  function handle404(): void {
    blockedBy404 = true;
    generation += 1;
    abortGetRequests();
    cancelSleeps();
    olderFailed = false;
    lastLive = null;
    loadStatus = 'error';
    dropConfirmedLog();
    notifyListeners();
    onRefreshDetail?.();
  }

  function ensureCatchUp(): Promise<void> {
    if (stopped || blockedBy404) return Promise.resolve();
    const current = getLog();
    if (!current || !current.loaded) {
      if (loadLatestInFlight !== null) latestDirty = true;
      return Promise.resolve();
    }
    if (catchUpLock) {
      catchUpLock.dirty = true;
      catchUpLock.wakeRetry?.();
      return catchUpLock.promise;
    }

    const gen = generation;
    const state = startCatchUpLoop({
      transport,
      meetingId,
      catchUpRetryDelaysMs,
      isStale: () => stopped || gen !== generation,
      getLog,
      updateLog: (updater) => {
        const next = updateLog(updater);
        notifyListeners();
        return next;
      },
      sleepMs: (ms) => sleepCancellable(ms, gen),
      onNotFound: handle404,
      onFinish: (finished) => {
        if (catchUpLock === finished) catchUpLock = null;
      },
      track,
    });

    catchUpLock = state;
    return state.promise;
  }

  function loadLatest(): Promise<void> {
    if (stopped || blockedBy404) return Promise.resolve();
    if (loadLatestInFlight && loadLatestInFlight.gen === generation) {
      return loadLatestInFlight.promise;
    }

    const gen = generation;
    const controller = new AbortController();
    latestDirty = false;
    olderFailed = false;
    loadStatus = 'loading';
    notifyListeners();

    const entry = {
      gen,
      controller,
      promise: undefined as unknown as Promise<void>,
    };

    entry.promise = track(
      (async () => {
        try {
          const page = await listMeetingMessages(
            transport,
            meetingId,
            { limit: PAGE_LIMIT },
            controller.signal
          );
          if (stopped || gen !== generation) return;

          // Replace confirmed messages and loadedSeq so sessions lost while away are dropped.
          const deduped = mergeDedupeAndSort<MeetingMessage>([], page.data);
          const maxSeq = deduped.length > 0 ? deduped[deduped.length - 1].seq : 0;
          updateLog((prev) => ({
            ...prev,
            messages: deduped,
            loadedSeq: maxSeq,
            olderCursor: page.nextCursor,
            hasOlder: page.nextCursor !== null,
            loaded: true,
          }));
          loadStatus = 'ready';
          notifyListeners();

          const dirty = latestDirty;
          latestDirty = false;
          if (loadLatestInFlight === entry) loadLatestInFlight = null;

          if (dirty && !stopped && gen === generation) {
            await ensureCatchUp();
          }
        } catch (err) {
          if (stopped || gen !== generation) return;
          if (isApiError(err) && err.status === 404) {
            handle404();
            return;
          }
          loadStatus = 'error';
          notifyListeners();
        } finally {
          if (loadLatestInFlight === entry) loadLatestInFlight = null;
        }
      })()
    );

    loadLatestInFlight = entry;
    return entry.promise;
  }

  async function loadOlder(): Promise<void> {
    if (stopped || blockedBy404 || isLoadingOlder) return;
    const current = getLog();
    if (!current || !current.loaded || !current.hasOlder || !current.olderCursor) return;

    const gen = generation;
    const cursor = current.olderCursor;
    const controller = new AbortController();
    loadOlderInFlight = controller;
    isLoadingOlder = true;
    olderFailed = false;
    notifyListeners();

    await track(
      (async () => {
        try {
          const page = await listMeetingMessages(
            transport,
            meetingId,
            { cursor, limit: PAGE_LIMIT },
            controller.signal
          );
          if (stopped || gen !== generation) return;
          updateLog((prev) => mergeOlder(prev, page.data, page.nextCursor));
          isLoadingOlder = false;
          olderFailed = false;
          notifyListeners();
        } catch (err) {
          if (stopped || gen !== generation) return;
          if (isApiError(err) && err.status === 404) {
            handle404();
            return;
          }
          isLoadingOlder = false;
          olderFailed = true;
          notifyListeners();
        } finally {
          if (loadOlderInFlight === controller) loadOlderInFlight = null;
        }
      })()
    );
  }

  function handleMessageCreated(msg: MeetingMessage): void {
    if (stopped || blockedBy404 || msg.meetingId !== meetingId) return;
    const current = getLog();
    if (!current || !current.loaded) {
      if (loadLatestInFlight !== null) latestDirty = true;
      return;
    }

    if (msg.seq > current.loadedSeq + 1) {
      void ensureCatchUp();
      return;
    }

    if (current.messages.some((m) => m.id === msg.id)) return;

    const nextMessages = mergeDedupeAndSort(current.messages, [msg]);
    if (!nextMessages.some((m) => m.id === msg.id)) return;

    const nextLoadedSeq =
      msg.seq === current.loadedSeq + 1
        ? advanceLoadedSeq(nextMessages, current.loadedSeq)
        : current.loadedSeq;

    const nextPending =
      msg.senderId === selfUserId
        ? markMatchingOwnPending(current.pending, msg.body)
        : current.pending;
    if (msg.senderId !== selfUserId) {
      lastLive = { message: msg, at: now() };
    }

    updateLog((prev) => ({
      ...prev,
      messages: nextMessages,
      loadedSeq: nextLoadedSeq,
      pending: nextPending,
    }));
    notifyListeners();
  }

  function handleFrame(frame: unknown): void {
    if (stopped) return;
    if (isReadyFrame(frame)) {
      if (blockedBy404) return;
      // The first `ready` while the initial load is still in flight must not cause a second load.
      if (getLog()?.loaded) {
        void ensureCatchUp();
      }
      return;
    }
    const created = parseMeetingMessageCreatedFrame(frame);
    if (created) {
      handleMessageCreated(created.message);
    }
  }

  function handleResync(): void {
    if (stopped || blockedBy404) return;
    if (getLog()?.loaded) {
      void ensureCatchUp();
    } else if (loadLatestInFlight !== null) {
      latestDirty = true;
    }
  }

  const sendQueue = createMeetingChatSendQueue({
    transport,
    epoch,
    meetingId,
    newKey,
    sendRetryDelaysMs,
    isStopped: () => stopped,
    getLog,
    updateLog,
    sleepMs: (ms) => sleepCancellable(ms, generation).promise,
    track,
    notify: notifyListeners,
    ensureCatchUp,
    onRefreshDetail,
  });

  function resetForAdmissionChange(next: AdmissionState): void {
    generation += 1;
    blockedBy404 = false;
    abortGetRequests();
    cancelSleeps();
    olderFailed = false;
    lastLive = null;
    dropConfirmedLog();

    if (!isReadableAdmission(next)) {
      loadStatus = 'ready';
      notifyListeners();
      return;
    }

    loadStatus = 'loading';
    notifyListeners();
    void loadLatest();
  }

  function start(initialAdmissionState?: AdmissionState): void {
    if (started && !stopped) return;
    stopped = false;
    started = true;

    if (unsubFrame === null) {
      unsubFrame = ws.onFrame(handleFrame);
    }
    if (unsubResync === null) {
      unsubResync = ws.onResync(handleResync);
    }
    if (unsubCache === null) {
      unsubCache = queryClient.getQueryCache().subscribe((event) => {
        if (
          event.query.queryKey[0] === 'meeting-chat' &&
          event.query.queryKey[1] === epoch &&
          event.query.queryKey[2] === meetingId
        ) {
          notifyListeners();
        }
      });
    }

    if (initialAdmissionState !== undefined && !isReadableAdmission(initialAdmissionState)) {
      dropConfirmedLog();
      loadStatus = 'ready';
      notifyListeners();
      return;
    }

    void loadLatest();
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    generation += 1;

    unsubFrame?.();
    unsubFrame = null;
    unsubResync?.();
    unsubResync = null;
    unsubCache?.();
    unsubCache = null;

    abortGetRequests();
    cancelSleeps();
    lastLive = null;

    sendQueue.failWaitingOnStop();
    notifyListeners();
  }

  function handleAdmissionChange(next: AdmissionState): void {
    if (stopped) return;
    resetForAdmissionChange(next);
  }

  function recoverFrom404(admissionState: AdmissionState): void {
    if (stopped || !blockedBy404) return;
    blockedBy404 = false;
    if (!isReadableAdmission(admissionState)) {
      dropConfirmedLog();
      loadStatus = 'ready';
      notifyListeners();
      return;
    }
    void loadLatest();
  }

  function reload(): void {
    if (stopped) return;
    blockedBy404 = false;
    void loadLatest();
  }

  return {
    start,
    stop,
    loadLatest,
    loadOlder,
    reload,
    send: sendQueue.send,
    retry: sendQueue.retry,
    remove: sendQueue.remove,
    handleAdmissionChange,
    recoverFrom404,
    getSnapshot,
    subscribe,
    idle,
  };
}
