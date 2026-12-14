import type { QueryClient } from '@tanstack/react-query';
import type { Transport } from '../../../api/http';
import type { WsTransport } from '../../../api/ws';
import { clearDraft } from '../../chat/state/composerDrafts';
import type { AdmissionState } from './meetingChatAccess';
import {
  DEFAULT_MEETING_CHAT_TIMERS,
  createCancellableSleeps,
  createMeetingChatLiveCoordinator,
  parseMeetingMessageCreatedFrame,
  type MeetingChatLiveMessage,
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
  toUnsentList,
  type MeetingChatUnsent,
  type MeetingMessageLog,
  type MeetingPendingMessage,
} from './meetingChatSendQueue';

export { parseMeetingMessageCreatedFrame };
export type {
  AdmissionState,
  MeetingChatLiveMessage,
  MeetingChatTimers,
  MeetingChatUnsent,
  MeetingMessageLog,
  MeetingPendingMessage,
};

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
  start(initialAdmissionState?: AdmissionState, initialSessionKey?: string): void;
  stop(): void;
  loadLatest(): Promise<void>;
  loadOlder(): Promise<void>;
  reload(): void;
  send(body: string): void;
  retry(): void;
  remove(key: string): void;
  handleAdmissionChange(next: AdmissionState, sessionKey?: string): void;
  recoverFrom404(admissionState: AdmissionState, sessionKey?: string): void;
  getSnapshot(): MeetingChatSnapshot;
  subscribe(listener: () => void): () => void;
  idle(): Promise<void>;
}

const DEFAULT_LIVE_SESSION_KEY = 'live:default';

function isLiveSessionKey(sessionKey: string): boolean {
  return sessionKey !== 'not-live';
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
  let blockedBy404 = false;
  let currentAdmission: AdmissionState | undefined;
  let currentSessionKey = DEFAULT_LIVE_SESSION_KEY;

  let unsubFrame: (() => void) | null = null;
  let unsubResync: (() => void) | null = null;
  let unsubCache: (() => void) | null = null;
  let unsubReset: (() => void) | null = null;
  let unsubActive: (() => void) | null = null;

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

  const updateAndNotify = (updater: (prev: MeetingMessageLog) => MeetingMessageLog) => {
    const next = updateLog(updater);
    notifyListeners();
    return next;
  };

  const loader = createMeetingChatLoader({
    transport,
    meetingId,
    selfUserId,
    verifyRetryDelaysMs: catchUpRetryDelaysMs,
    getGeneration: () => generation,
    isStale: (gen) => isInactive() || gen !== generation,
    isBlocked: () => blockedBy404,
    getLog,
    updateLog: updateAndNotify,
    setLoadStatus: (status) => {
      loadStatus = status;
    },
    sleepMs: sleepCancellable,
    onNotFound: handle404,
    onVerifySuccess: (finalLog) => live.pruneLastLive(finalLog),
    settleRememberedGapFrame: () => live.settleRememberedGapFrame(),
    ensureCatchUp: () => live.ensureCatchUp(),
    notify: notifyListeners,
    track,
  });

  const live = createMeetingChatLiveCoordinator({
    transport,
    meetingId,
    selfUserId,
    catchUpRetryDelaysMs,
    now,
    getGeneration: () => generation,
    isStale: (gen) => isInactive() || gen !== generation,
    isBlocked: () => blockedBy404,
    getLoadStatus: () => loadStatus,
    getLog,
    updateLog: updateAndNotify,
    sleepMs: sleepCancellable,
    onNotFound: handle404,
    notify: notifyListeners,
    track,
    verifyBridge: loader,
  });

  function getSnapshot(): MeetingChatSnapshot {
    const currentLog = getLog() ?? EMPTY_MEETING_LOG;
    const { isLoadingOlder, olderFailed } = loader.getOlderState();
    const lastLive = live.getLastLive();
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
    live.abort();
  }

  function handle404(): void {
    if (isReset()) return;
    blockedBy404 = true;
    generation += 1;
    bumpAccessGen();
    abortGetRequests();
    cancelSleeps();
    loader.clearNeedsVerify();
    loader.resetOlderFailed();
    live.clearLastLive();
    live.clearRememberedGapFrame();
    loadStatus = 'error';
    dropAllAndDraft();
    notifyListeners();
    onRefreshDetail?.();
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
    ensureCatchUp: live.ensureCatchUp,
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

  function applyStateChange(nextAdmission: AdmissionState, nextSessionKey: string): void {
    const prevAdmission = currentAdmission;
    const admissionChanged = nextAdmission !== prevAdmission;
    const sessionChanged = nextSessionKey !== currentSessionKey;
    currentAdmission = nextAdmission;
    currentSessionKey = nextSessionKey;

    generation += 1;
    bumpAccessGen();
    recordMeta(nextAdmission, nextSessionKey);
    blockedBy404 = false;
    abortGetRequests();
    cancelSleeps();
    loader.resetOlderFailed();

    if (!isReadableAdmission(nextAdmission)) {
      loader.clearNeedsVerify();
      live.clearLastLive();
      live.clearRememberedGapFrame();
      dropAllAndDraft();
      loadStatus = 'ready';
      notifyListeners();
      return;
    }

    const canSoftVerify =
      isReadableAdmission(prevAdmission) &&
      getLog()?.loaded === true &&
      (sessionChanged || (!isLiveSessionKey(nextSessionKey) && admissionChanged)) &&
      prevAdmission !== undefined;

    if (canSoftVerify) {
      live.clearRememberedGapFrame();
      loadStatus = 'ready';
      notifyListeners();
      void loader.startSoftVerify(true);
      return;
    }

    loader.clearNeedsVerify();
    live.clearLastLive();
    live.clearRememberedGapFrame();
    dropConfirmed();
    loadStatus = 'loading';
    notifyListeners();
    void loader.loadLatest();
  }

  function start(initialAdmissionState?: AdmissionState, initialSessionKey?: string): void {
    if (isReset() || (started && !stopped)) return;
    stopped = false;
    started = true;

    const sessionKey = initialSessionKey ?? DEFAULT_LIVE_SESSION_KEY;
    currentAdmission = initialAdmissionState;
    currentSessionKey = sessionKey;

    if (unsubFrame === null) unsubFrame = ws.onFrame(live.handleFrame);
    if (unsubResync === null) unsubResync = ws.onResync(live.handleSyncTrigger);
    if (unsubCache === null) unsubCache = subscribeCacheEvents(notifyListeners);
    if (unsubReset === null) unsubReset = subscribeMeetingChatReset(stop);
    if (unsubActive === null) {
      unsubActive = registerActiveEngine({ ensureCatchUp: live.ensureCatchUp, onNotFound: handle404 });
    }

    const recorded = getRecordedMeta();
    const metaChanged =
      recorded.hasRecorded &&
      (recorded.admission !== initialAdmissionState || recorded.sessionKey !== sessionKey);
    if (metaChanged) {
      bumpAccessGen();
    }
    recordMeta(initialAdmissionState, sessionKey);

    if (initialAdmissionState !== undefined && !isReadableAdmission(initialAdmissionState)) {
      dropAllAndDraft();
      loadStatus = 'ready';
      notifyListeners();
      return;
    }

    if (metaChanged) {
      dropConfirmed();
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
    // The next visit must not show a log that was never checked after the session changed.
    if (loader.needsVerify()) dropConfirmed();
    loader.clearNeedsVerify();
    live.clearLastLive();
    live.clearRememberedGapFrame();

    if (!isReset()) sendQueue.failWaitingOnStop();
    notifyListeners();
  }

  function handleAdmissionChange(next: AdmissionState, sessionKey = currentSessionKey): void {
    if (isInactive()) return;
    applyStateChange(next, sessionKey);
  }

  function recoverFrom404(admissionState: AdmissionState, sessionKey?: string): void {
    if (isInactive() || !blockedBy404) return;
    blockedBy404 = false;
    if (sessionKey !== undefined) currentSessionKey = sessionKey;
    currentAdmission = admissionState;
    recordMeta(currentAdmission, currentSessionKey);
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
