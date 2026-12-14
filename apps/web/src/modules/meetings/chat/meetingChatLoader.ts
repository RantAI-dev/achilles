import {
  listMeetingMessages,
  type MeetingMessage,
  type MeetingMessagePage,
} from '../../../api/clients/meetings';
import { isApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import { mergeDedupeAndSort, mergeOlder } from '../../chat/state/messageLog';
import { isRetryableSendError } from '../../chat/state/messagePatches';
import { PAGE_LIMIT, type SleepReason } from './meetingChatCatchUp';
import { markOwnPendingAddedByCatchUp, type MeetingMessageLog } from './meetingChatSendQueue';

const DEFAULT_VERIFY_RETRY_DELAYS_MS: readonly number[] = [1000, 3000, 10_000];

/**
 * Merges a soft-verified newest page into an existing log:
 * keeps older messages below the page and the old cursor if session N is still present,
 * otherwise replaces the log with the page while preserving unsent rows.
 */
export function mergeSoftVerifiedLog(
  prev: MeetingMessageLog,
  page: MeetingMessagePage,
  selfUserId: string
): MeetingMessageLog {
  const dedupedPage = mergeDedupeAndSort<MeetingMessage>([], page.data);
  // Only messages newer than the log may end an unsent row, as in loadLatest.
  const marked = markOwnPendingAddedByCatchUp(
    prev,
    dedupedPage.filter((m) => m.seq > prev.loadedSeq),
    selfUserId
  );
  const maxPageSeq = dedupedPage.length > 0 ? dedupedPage[dedupedPage.length - 1].seq : 0;

  if (prev.messages.length === 0) {
    return {
      ...marked,
      messages: dedupedPage,
      loadedSeq: maxPageSeq,
      olderCursor: page.nextCursor,
      hasOlder: page.nextCursor !== null,
      loaded: true,
    };
  }

  let maxSession = prev.messages[0].sessionNumber;
  for (const m of prev.messages) {
    if (m.sessionNumber > maxSession) maxSession = m.sessionNumber;
  }

  const keepsSessionN = dedupedPage.some((m) => m.sessionNumber === maxSession);
  const minPageSeq = dedupedPage.length > 0 ? dedupedPage[0].seq : 0;
  // The page only proves the sessions it holds, so older messages of other sessions are dropped.
  const pageSessions = new Set(dedupedPage.map((m) => m.sessionNumber));
  const belowPage = prev.messages.filter((m) => m.seq < minPageSeq);
  const olderKept = belowPage.filter((m) => pageSessions.has(m.sessionNumber));
  const droppedOlder = olderKept.length !== belowPage.length;
  // A page that is the whole history needs nothing from the old log, and one that starts beyond it
  // leaves messages in between that nobody would load.
  const joins = page.nextCursor !== null && minPageSeq <= prev.loadedSeq + 1;
  if (keepsSessionN && joins && olderKept.length > 0) {
    return {
      ...marked,
      messages: mergeDedupeAndSort(olderKept, dedupedPage),
      loadedSeq: maxPageSeq,
      // Dropped older messages may leave a gap only the page cursor can walk back over.
      olderCursor: droppedOlder ? page.nextCursor : prev.olderCursor,
      hasOlder: droppedOlder ? true : prev.hasOlder,
      loaded: true,
    };
  }

  return {
    ...marked,
    messages: dedupedPage,
    loadedSeq: maxPageSeq,
    olderCursor: page.nextCursor,
    hasOlder: page.nextCursor !== null,
    loaded: true,
  };
}

export interface MeetingChatLoaderDeps {
  transport: Transport;
  meetingId: string;
  selfUserId: string;
  verifyRetryDelaysMs?: readonly number[];
  getGeneration: () => number;
  isStale: (gen: number) => boolean;
  isBlocked: () => boolean;
  getLog: () => MeetingMessageLog | undefined;
  updateLog: (updater: (prev: MeetingMessageLog) => MeetingMessageLog) => MeetingMessageLog;
  setLoadStatus: (status: 'loading' | 'error' | 'ready') => void;
  sleepMs: (ms: number, gen: number) => { promise: Promise<SleepReason>; wake: () => void };
  onNotFound: () => void;
  pruneLastLive: (log: MeetingMessageLog) => void;
  settleRememberedGapFrame: () => void;
  ensureCatchUp: () => Promise<void>;
  notify: () => void;
  track: <T>(p: Promise<T>) => Promise<T>;
}

export interface MeetingChatLoader {
  loadLatest(): Promise<void>;
  startSoftVerify(resetDirty?: boolean): Promise<void>;
  loadOlder(): Promise<void>;
  abort(): void;
  clearNeedsVerify(): void;
  resetOlderFailed(): void;
  isLoadingLatest(): boolean;
  markLatestDirty(): void;
  needsVerify(): boolean;
  markVerifyDirty(): void;
  getVerifyPromise(): Promise<void> | null;
  onVerifySyncTrigger(): void;
  getOlderState(): { isLoadingOlder: boolean; olderFailed: boolean };
}

interface SoftVerifyState {
  gen: number;
  controller: AbortController;
  wakeRetry: (() => void) | null;
  promise: Promise<void>;
  cancelled: boolean;
}

/** Owns latest-page, soft-verification, and older-page loading for the meeting chat engine. */
export function createMeetingChatLoader(deps: MeetingChatLoaderDeps): MeetingChatLoader {
  const {
    transport,
    meetingId,
    selfUserId,
    verifyRetryDelaysMs = DEFAULT_VERIFY_RETRY_DELAYS_MS,
    getGeneration,
    isStale,
    isBlocked,
    getLog,
    updateLog,
    setLoadStatus,
    sleepMs,
    onNotFound,
    pruneLastLive,
    settleRememberedGapFrame,
    ensureCatchUp,
    notify,
    track,
  } = deps;

  let loadLatestInFlight: { promise: Promise<void>; controller: AbortController; gen: number } | null =
    null;
  let latestDirty = false;
  let softVerifyState: SoftVerifyState | null = null;
  let needsSoftVerify = false;
  let verifyDirty = false;
  let loadOlderInFlight: AbortController | null = null;
  let isLoadingOlder = false;
  let olderFailed = false;

  function abort(): void {
    loadLatestInFlight?.controller.abort();
    loadLatestInFlight = null;
    latestDirty = false;
    softVerifyState?.controller.abort();
    softVerifyState = null;
    loadOlderInFlight?.abort();
    loadOlderInFlight = null;
    isLoadingOlder = false;
  }

  function clearNeedsVerify(): void {
    needsSoftVerify = false;
    verifyDirty = false;
  }

  function resetOlderFailed(): void {
    olderFailed = false;
  }

  function loadLatest(): Promise<void> {
    const gen = getGeneration();
    if (isStale(gen) || isBlocked()) return Promise.resolve();
    if (softVerifyState) {
      // A fresh load supersedes the check: wake it so its loop exits without another request.
      const abandoned = softVerifyState;
      softVerifyState = null;
      abandoned.cancelled = true;
      abandoned.controller.abort();
      abandoned.wakeRetry?.();
    }
    if (loadLatestInFlight && loadLatestInFlight.gen === gen) {
      return loadLatestInFlight.promise;
    }

    const controller = new AbortController();
    latestDirty = false;
    olderFailed = false;
    clearNeedsVerify();
    setLoadStatus('loading');
    notify();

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
          if (isStale(gen)) return;

          // Replace confirmed messages and loadedSeq so sessions lost while away are dropped.
          const deduped = mergeDedupeAndSort<MeetingMessage>([], page.data);
          const maxSeq = deduped.length > 0 ? deduped[deduped.length - 1].seq : 0;
          updateLog((prev) => ({
            // Coming back: an own message stored while away ends its unsent row, as in a catch-up.
            ...(prev.loaded
              ? markOwnPendingAddedByCatchUp(
                  prev,
                  deduped.filter((m) => m.seq > prev.loadedSeq),
                  selfUserId
                )
              : prev),
            messages: deduped,
            loadedSeq: maxSeq,
            olderCursor: page.nextCursor,
            hasOlder: page.nextCursor !== null,
            loaded: true,
          }));
          setLoadStatus('ready');
          notify();

          const dirty = latestDirty;
          latestDirty = false;
          if (loadLatestInFlight === entry) loadLatestInFlight = null;

          if (dirty && !isStale(gen)) {
            await ensureCatchUp();
          }
        } catch (err) {
          if (isStale(gen)) return;
          if (isApiError(err) && err.status === 404) {
            onNotFound();
            return;
          }
          setLoadStatus('error');
          notify();
        } finally {
          if (loadLatestInFlight === entry) loadLatestInFlight = null;
        }
      })()
    );

    loadLatestInFlight = entry;
    return entry.promise;
  }

  function startSoftVerify(resetDirty = true): Promise<void> {
    const gen = getGeneration();
    if (isStale(gen) || isBlocked()) return Promise.resolve();

    needsSoftVerify = true;
    if (resetDirty) verifyDirty = false;

    const state: SoftVerifyState = {
      gen,
      controller: new AbortController(),
      wakeRetry: null,
      promise: undefined as unknown as Promise<void>,
      cancelled: false,
    };
    softVerifyState = state;

    state.promise = track(
      (async () => {
        let retryAttempt = 0;
        try {
          for (;;) {
            if (isStale(gen)) return;
            const attemptController = new AbortController();
            state.controller = attemptController;
            try {
              const page = await listMeetingMessages(
                transport,
                meetingId,
                { limit: PAGE_LIMIT },
                attemptController.signal
              );
              if (state.cancelled || isStale(gen)) return;

              let finalLog!: MeetingMessageLog;
              updateLog((prev) => {
                finalLog = mergeSoftVerifiedLog(prev, page, selfUserId);
                return finalLog;
              });
              needsSoftVerify = false;
              pruneLastLive(finalLog);
              notify();

              const dirty = verifyDirty;
              verifyDirty = false;
              if (softVerifyState === state) softVerifyState = null;

              if (dirty && !isStale(gen)) {
                await ensureCatchUp();
              } else {
                settleRememberedGapFrame();
              }
              return;
            } catch (err) {
              if (state.cancelled || isStale(gen)) return;
              if (isApiError(err) && err.status === 404) {
                clearNeedsVerify();
                onNotFound();
                return;
              }
              if (!isRetryableSendError(err)) {
                // An unchecked log must not stay readable: drop confirmed rows, keep unsent ones.
                const emptied = updateLog((prev) => ({
                  ...prev,
                  messages: [],
                  loadedSeq: 0,
                  olderCursor: null,
                  hasOlder: false,
                  loaded: false,
                }));
                // The last live message is still announced and previewed, so it goes as well.
                pruneLastLive(emptied);
                clearNeedsVerify();
                setLoadStatus('error');
                notify();
                return;
              }

              const delayIdx = Math.min(retryAttempt, verifyRetryDelaysMs.length - 1);
              const delay = verifyRetryDelaysMs[delayIdx] ?? 10_000;
              retryAttempt += 1;

              const sleep = sleepMs(delay, gen);
              state.wakeRetry = sleep.wake;
              const reason = await sleep.promise;
              state.wakeRetry = null;
              if (reason === 'stopped' || isStale(gen) || state.cancelled) return;
              if (reason === 'woken') retryAttempt = 0;
            }
          }
        } finally {
          if (softVerifyState === state) softVerifyState = null;
        }
      })()
    );

    return state.promise;
  }

  function onVerifySyncTrigger(): void {
    if (!needsSoftVerify) return;
    if (softVerifyState) {
      if (softVerifyState.wakeRetry) {
        softVerifyState.wakeRetry();
      } else {
        verifyDirty = true;
      }
      return;
    }
    void startSoftVerify(false);
  }

  async function loadOlder(): Promise<void> {
    const gen = getGeneration();
    if (isStale(gen) || isBlocked() || needsSoftVerify || isLoadingOlder) return;
    const current = getLog();
    if (!current || !current.loaded || !current.hasOlder || !current.olderCursor) return;

    const cursor = current.olderCursor;
    const controller = new AbortController();
    loadOlderInFlight = controller;
    isLoadingOlder = true;
    olderFailed = false;
    notify();

    await track(
      (async () => {
        try {
          const page = await listMeetingMessages(
            transport,
            meetingId,
            { cursor, limit: PAGE_LIMIT },
            controller.signal
          );
          if (isStale(gen)) return;
          updateLog((prev) => mergeOlder(prev, page.data, page.nextCursor));
          isLoadingOlder = false;
          olderFailed = false;
          notify();
        } catch (err) {
          if (isStale(gen)) return;
          if (isApiError(err) && err.status === 404) {
            onNotFound();
            return;
          }
          isLoadingOlder = false;
          olderFailed = true;
          notify();
        } finally {
          if (loadOlderInFlight === controller) loadOlderInFlight = null;
        }
      })()
    );
  }

  return {
    loadLatest,
    startSoftVerify,
    loadOlder,
    abort,
    clearNeedsVerify,
    resetOlderFailed,
    isLoadingLatest: () => loadLatestInFlight !== null,
    markLatestDirty: () => {
      latestDirty = true;
    },
    needsVerify: () => needsSoftVerify,
    markVerifyDirty: () => {
      verifyDirty = true;
    },
    getVerifyPromise: () => softVerifyState?.promise ?? null,
    onVerifySyncTrigger,
    getOlderState: () => ({ isLoadingOlder, olderFailed }),
  };
}
