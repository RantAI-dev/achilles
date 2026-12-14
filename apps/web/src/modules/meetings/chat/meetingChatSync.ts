import type { QueryClient } from '@tanstack/react-query';
import type { MeetingMessage } from '../../../api/clients/meetings';
import type { Transport } from '../../../api/http';
import type { WsTransport } from '../../../api/ws';
import { clearDraft } from '../../chat/state/composerDrafts';
import { advanceLoadedSeq, mergeDedupeAndSort } from '../../chat/state/messageLog';
import type { AdmissionState } from './meetingChatAccess';
import {
  DEFAULT_MEETING_CHAT_TIMERS,
  createCancellableSleeps,
  isReadyFrame,
  parseMeetingMessageCreatedFrame,
  startCatchUpLoop,
  type CatchUpState,
  type MeetingChatTimers,
} from './meetingChatCatchUp';
import { createMeetingChatLoader } from './meetingChatLoader';
import {
  createMeetingChatLogCache,
  EMPTY_MEETING_LOG,
  subscribeMeetingChatReset,
} from './meetingChatLogCache';
import { meetingDraftKey } from './meetingChatRows';
import {
  createMeetingChatSendQueue,
  markMatchingOwnPending,
  toUnsentList,
  type MeetingChatUnsent,
  type MeetingMessageLog,
  type MeetingPendingMessage,
} from './meetingChatSendQueue';

export { parseMeetingMessageCreatedFrame };
export type {
  AdmissionState,
  MeetingChatTimers,
  MeetingChatUnsent,
  MeetingMessageLog,
  MeetingPendingMessage,
};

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

  const {
    isReset,
    getLog,
    updateLog,
    dropConfirmed,
    dropAll,
    getAccessGen,
    bumpAccessGen,
    getRecordedMeta,
    recordMeta,
    registerActiveEngine,
    requestActiveCatchUp,
    notifyActiveNotFound,
    subscribeCacheEvents,
  } = createMeetingChatLogCache({
    queryClient,
    epoch,
    meetingId,
  });

  let stopped = false;
  let started = false;
  const isInactive = () => stopped || isReset();
  let generation = 0;
  let loadStatus: 'loading' | 'error' | 'ready' = 'loading';
  let lastLive: MeetingChatLiveMessage | null = null;
  let rememberedGapFrame: MeetingMessage | null = null;
  let blockedBy404 = false;

  let unsubFrame: (() => void) | null = null;
  let unsubResync: (() => void) | null = null;
  let unsubCache: (() => void) | null = null;
  let unsubReset: (() => void) | null = null;
  let unsubActive: (() => void) | null = null;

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

  function notifyListeners(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function sleepCancellable(ms: number, genAtStart: number) {
    return sleeps.sleep(ms, () => isInactive() || generation !== genAtStart);
  }

  function cancelSleeps(): void {
    sleeps.cancelAll();
  }

  function dropAllAndDraft(): void {
    dropAll();
    if (!isReset()) {
      clearDraft(meetingDraftKey(selfUserId, meetingId));
    }
  }

  const loader = createMeetingChatLoader({
    transport,
    meetingId,
    selfUserId,
    getGeneration: () => generation,
    isStale: (gen) => isInactive() || gen !== generation,
    isBlocked: () => blockedBy404,
    getLog,
    updateLog: (updater) => {
      const next = updateLog(updater);
      notifyListeners();
      return next;
    },
    setLoadStatus: (status) => {
      loadStatus = status;
    },
    onNotFound: handle404,
    ensureCatchUp: () => ensureCatchUp(),
    notify: notifyListeners,
    track,
  });

  function getSnapshot(): MeetingChatSnapshot {
    const currentLog = getLog() ?? EMPTY_MEETING_LOG;
    const { isLoadingOlder, olderFailed } = loader.getOlderState();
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

  function abortGetRequests(): void {
    loader.abort();
    if (catchUpLock) {
      catchUpLock.controller.abort();
      catchUpLock = null;
    }
  }

  function handle404(): void {
    if (isReset()) return;
    blockedBy404 = true;
    generation += 1;
    bumpAccessGen();
    abortGetRequests();
    cancelSleeps();
    loader.resetOlderFailed();
    lastLive = null;
    rememberedGapFrame = null;
    loadStatus = 'error';
    dropAllAndDraft();
    notifyListeners();
    onRefreshDetail?.();
  }

  function ensureCatchUp(): Promise<void> {
    if (isInactive() || blockedBy404) return Promise.resolve();
    const current = getLog();
    if (!current || !current.loaded) {
      if (loader.isLoadingLatest()) loader.markLatestDirty();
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
      selfUserId,
      catchUpRetryDelaysMs,
      isStale: () => isInactive() || gen !== generation,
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
        settleRememberedGapFrame();
      },
      track,
    });

    catchUpLock = state;
    return state.promise;
  }

  function handleMessageCreated(msg: MeetingMessage): void {
    if (isInactive() || blockedBy404 || msg.meetingId !== meetingId) return;
    const current = getLog();
    if (!current || !current.loaded) {
      if (loader.isLoadingLatest()) loader.markLatestDirty();
      return;
    }

    if (msg.seq > current.loadedSeq + 1) {
      if (msg.senderId !== selfUserId && (!rememberedGapFrame || msg.seq > rememberedGapFrame.seq)) {
        rememberedGapFrame = msg;
      }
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
    if (msg.senderId !== selfUserId && msg.seq > current.loadedSeq) {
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

  // A gap frame is not live until a catch-up actually lands it in the log; a message that came
  // only by the catch-up never announces, and a newer direct frame keeps lastLive.
  function settleRememberedGapFrame(): void {
    const remembered = rememberedGapFrame;
    if (!remembered || isInactive()) return;
    const current = getLog();
    if (!current || !current.messages.some((m) => m.id === remembered.id)) return;
    rememberedGapFrame = null;
    if (lastLive === null || remembered.seq > lastLive.message.seq) {
      lastLive = { message: remembered, at: now() };
      notifyListeners();
    }
  }

  // `ready` and `resync` behave the same: catch up when the log is loaded, set the dirty flag while
  // a load runs, and restart a failed first load so the panel recovers when the connection is back.
  function handleSyncTrigger(): void {
    if (isInactive() || blockedBy404) return;
    if (getLog()?.loaded) {
      void ensureCatchUp();
      return;
    }
    if (loader.isLoadingLatest()) {
      loader.markLatestDirty();
      return;
    }
    if (loadStatus === 'error') void loader.loadLatest();
  }

  function handleFrame(frame: unknown): void {
    if (isInactive()) return;
    if (isReadyFrame(frame)) {
      handleSyncTrigger();
      return;
    }
    const created = parseMeetingMessageCreatedFrame(frame);
    if (created) {
      handleMessageCreated(created.message);
    }
  }

  const sendQueue = createMeetingChatSendQueue({
    transport,
    epoch,
    meetingId,
    newKey,
    sendRetryDelaysMs,
    isStopped: isInactive,
    getLog,
    updateLog,
    getAccessGen,
    sleepMs: (ms) => sleepCancellable(ms, generation),
    track,
    notify: notifyListeners,
    ensureCatchUp,
    requestCatchUp: requestActiveCatchUp,
    onNotFound: () => {
      if (isReset()) return;
      if (!stopped) {
        handle404();
        return;
      }
      if (!notifyActiveNotFound()) {
        bumpAccessGen();
        dropAllAndDraft();
        onRefreshDetail?.();
      }
    },
    onRefreshDetail,
  });

  function resetForAdmissionChange(next: AdmissionState): void {
    generation += 1;
    bumpAccessGen();
    recordMeta(next, '');
    blockedBy404 = false;
    abortGetRequests();
    cancelSleeps();
    loader.resetOlderFailed();
    lastLive = null;
    rememberedGapFrame = null;

    if (!isReadableAdmission(next)) {
      dropAllAndDraft();
      loadStatus = 'ready';
      notifyListeners();
      return;
    }

    dropConfirmed();
    loadStatus = 'loading';
    notifyListeners();
    void loader.loadLatest();
  }

  function start(initialAdmissionState?: AdmissionState): void {
    if (isReset() || (started && !stopped)) return;
    stopped = false;
    started = true;

    if (unsubFrame === null) unsubFrame = ws.onFrame(handleFrame);
    if (unsubResync === null) unsubResync = ws.onResync(handleSyncTrigger);
    if (unsubCache === null) unsubCache = subscribeCacheEvents(notifyListeners);
    if (unsubReset === null) unsubReset = subscribeMeetingChatReset(stop);
    if (unsubActive === null) {
      unsubActive = registerActiveEngine({ ensureCatchUp, onNotFound: handle404 });
    }

    const recorded = getRecordedMeta();
    if (recorded.hasRecorded && recorded.admission !== initialAdmissionState) {
      bumpAccessGen();
    }
    recordMeta(initialAdmissionState, '');

    if (initialAdmissionState !== undefined && !isReadableAdmission(initialAdmissionState)) {
      dropAllAndDraft();
      loadStatus = 'ready';
      notifyListeners();
      return;
    }

    void loader.loadLatest();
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
    unsubReset?.();
    unsubReset = null;
    unsubActive?.();
    unsubActive = null;

    abortGetRequests();
    cancelSleeps();
    lastLive = null;
    rememberedGapFrame = null;

    if (!isReset()) sendQueue.failWaitingOnStop();
    notifyListeners();
  }

  function handleAdmissionChange(next: AdmissionState): void {
    if (isInactive()) return;
    resetForAdmissionChange(next);
  }

  function recoverFrom404(admissionState: AdmissionState): void {
    if (isInactive() || !blockedBy404) return;
    blockedBy404 = false;
    if (!isReadableAdmission(admissionState)) {
      dropAllAndDraft();
      loadStatus = 'ready';
      notifyListeners();
      return;
    }
    void loader.loadLatest();
  }

  function reload(): void {
    if (isInactive()) return;
    blockedBy404 = false;
    void loader.loadLatest();
  }

  return {
    start,
    stop,
    loadLatest: loader.loadLatest,
    loadOlder: loader.loadOlder,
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
