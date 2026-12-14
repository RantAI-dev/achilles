import { listMeetingMessages, type MeetingMessage } from '../../../api/clients/meetings';
import { isApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import { asRecord } from '../../../lib/frameRecord';
import { advanceLoadedSeq, mergeDedupeAndSort } from '../../chat/state/messageLog';
import { isRetryableSendError } from '../../chat/state/messagePatches';
import {
  markMatchingOwnPending,
  markOwnPendingAddedByCatchUp,
  type MeetingMessageLog,
} from './meetingChatSendQueue';

/** The most the API gives, so a late joiner's first page can fill the unread badge up to 99+. */
export const PAGE_LIMIT = 100;
const DEFAULT_CATCH_UP_RETRY_DELAYS_MS: readonly number[] = [1000, 3000, 10_000];

export interface MeetingChatTimers {
  schedule(fn: () => void, ms: number): unknown;
  cancel(handle: unknown): void;
}

export const DEFAULT_MEETING_CHAT_TIMERS: MeetingChatTimers = {
  schedule: (fn, ms) => setTimeout(fn, ms),
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type SleepReason = 'elapsed' | 'woken' | 'stopped';

export function createCancellableSleeps(timers: MeetingChatTimers) {
  const entries = new Set<{ handle: unknown; resolve: (reason: SleepReason) => void }>();

  function sleep(ms: number, isStale: () => boolean): { promise: Promise<SleepReason>; wake: () => void } {
    if (isStale()) return { promise: Promise.resolve('stopped'), wake: () => {} };
    let entry!: { handle: unknown; resolve: (reason: SleepReason) => void };
    const promise = new Promise<SleepReason>((resolve) => {
      entry = { handle: undefined, resolve };
      entry.handle = timers.schedule(() => {
        entries.delete(entry);
        resolve(isStale() ? 'stopped' : 'elapsed');
      }, ms);
      entries.add(entry);
    });
    const wake = () => {
      if (!entries.has(entry)) return;
      entries.delete(entry);
      timers.cancel(entry.handle);
      entry.resolve(isStale() ? 'stopped' : 'woken');
    };
    return { promise, wake };
  }

  function cancelAll(): void {
    for (const entry of [...entries]) {
      timers.cancel(entry.handle);
      entries.delete(entry);
      entry.resolve('stopped');
    }
  }

  return { sleep, cancelAll };
}

export function parseMeetingMessageCreatedFrame(
  frame: unknown
): { meetingId: string; message: MeetingMessage } | null {
  const obj = asRecord(frame);
  if (!obj || obj.type !== 'event') return null;
  const event = asRecord(obj.event);
  if (!event || event.type !== 'meeting.message_created') return null;
  const data = asRecord(event.data);
  if (!data || typeof data.meetingId !== 'string' || data.meetingId.length === 0) return null;
  const msg = asRecord(data.message);
  if (
    !msg ||
    typeof msg.id !== 'string' ||
    typeof msg.meetingId !== 'string' ||
    typeof msg.sessionNumber !== 'number' ||
    typeof msg.seq !== 'number' ||
    typeof msg.senderId !== 'string' ||
    typeof msg.body !== 'string' ||
    typeof msg.createdAt !== 'string'
  ) {
    return null;
  }
  return {
    meetingId: data.meetingId,
    message: msg as unknown as MeetingMessage,
  };
}

export function isReadyFrame(frame: unknown): boolean {
  const obj = asRecord(frame);
  return obj !== null && obj.type === 'ready';
}

export async function runMeetingChatCatchUpPass(opts: {
  transport: Transport;
  meetingId: string;
  selfUserId: string;
  signal: AbortSignal;
  isStale: () => boolean;
  getLog: () => MeetingMessageLog | undefined;
  updateLog: (updater: (prev: MeetingMessageLog) => MeetingMessageLog) => MeetingMessageLog;
}): Promise<void> {
  const { transport, meetingId, selfUserId, signal, isStale, getLog, updateLog } = opts;
  const current = getLog();
  if (!current || !current.loaded) return;

  // An empty log loads the newest page instead of walking forward from seq 0.
  if (current.loadedSeq === 0) {
    const page = await listMeetingMessages(transport, meetingId, { limit: PAGE_LIMIT }, signal);
    if (isStale()) return;
    const deduped = mergeDedupeAndSort<MeetingMessage>([], page.data);
    const maxSeq = deduped.length > 0 ? deduped[deduped.length - 1].seq : 0;
    updateLog((prev) => {
      const marked = markOwnPendingAddedByCatchUp(prev, page.data, selfUserId);
      return {
        ...marked,
        messages: mergeDedupeAndSort(marked.messages, deduped),
        loadedSeq: Math.max(prev.loadedSeq, maxSeq),
        olderCursor: page.nextCursor,
        hasOlder: page.nextCursor !== null,
      };
    });
    return;
  }

  const afterSeq = current.loadedSeq;
  let maxFetchedSeq = afterSeq;
  let cursor: string | undefined;

  for (;;) {
    if (isStale()) return;
    const page = await listMeetingMessages(
      transport,
      meetingId,
      cursor !== undefined ? { cursor, limit: PAGE_LIMIT } : { afterSeq, limit: PAGE_LIMIT },
      signal
    );
    if (isStale()) return;
    if (page.data.length > 0) {
      for (const m of page.data) {
        if (m.seq > maxFetchedSeq) maxFetchedSeq = m.seq;
      }
      updateLog((prev) => {
        const marked = markOwnPendingAddedByCatchUp(prev, page.data, selfUserId);
        return { ...marked, messages: mergeDedupeAndSort(marked.messages, page.data) };
      });
    }
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }

  // Advance loadedSeq to the largest seq fetched so a hidden-session gap is crossed once.
  updateLog((prev) =>
    prev.loadedSeq < maxFetchedSeq ? { ...prev, loadedSeq: maxFetchedSeq } : prev
  );
}

export interface CatchUpState {
  promise: Promise<void>;
  dirty: boolean;
  controller: AbortController;
  wakeRetry: (() => void) | null;
}

export function startCatchUpLoop(opts: {
  transport: Transport;
  meetingId: string;
  selfUserId: string;
  catchUpRetryDelaysMs?: readonly number[];
  isStale: () => boolean;
  getLog: () => MeetingMessageLog | undefined;
  updateLog: (updater: (prev: MeetingMessageLog) => MeetingMessageLog) => MeetingMessageLog;
  sleepMs: (ms: number) => { promise: Promise<'elapsed' | 'woken' | 'stopped'>; wake: () => void };
  onNotFound: () => void;
  onFinish: (state: CatchUpState) => void;
  track: <T>(p: Promise<T>) => Promise<T>;
}): CatchUpState {
  const {
    transport,
    meetingId,
    selfUserId,
    catchUpRetryDelaysMs = DEFAULT_CATCH_UP_RETRY_DELAYS_MS,
    isStale,
    getLog,
    updateLog,
    sleepMs,
    onNotFound,
    onFinish,
    track,
  } = opts;

  const controller = new AbortController();
  const state: CatchUpState = {
    dirty: false,
    controller,
    wakeRetry: null,
    promise: undefined as unknown as Promise<void>,
  };

  state.promise = track(
    (async () => {
      let retryAttempt = 0;
      try {
        do {
          state.dirty = false;
          try {
            await runMeetingChatCatchUpPass({
              transport,
              meetingId,
              selfUserId,
              signal: controller.signal,
              isStale,
              getLog,
              updateLog,
            });
            retryAttempt = 0;
          } catch (err) {
            if (isStale()) return;
            if (isApiError(err) && err.status === 404) {
              onNotFound();
              return;
            }
            if (!isRetryableSendError(err)) return;

            const delayIdx = Math.min(retryAttempt, catchUpRetryDelaysMs.length - 1);
            const delay = catchUpRetryDelaysMs[delayIdx] ?? 10_000;
            retryAttempt += 1;

            const sleep = sleepMs(delay);
            state.wakeRetry = sleep.wake;
            const reason = await sleep.promise;
            state.wakeRetry = null;
            if (reason === 'stopped' || isStale()) return;
            if (reason === 'woken') retryAttempt = 0;
            state.dirty = true;
          }
        } while (state.dirty && !isStale());
      } finally {
        onFinish(state);
      }
    })()
  );

  return state;
}

export interface MeetingChatLiveMessage {
  message: MeetingMessage;
  at: number;
}

export interface MeetingChatLiveCoordinatorDeps {
  transport: Transport;
  meetingId: string;
  selfUserId: string;
  catchUpRetryDelaysMs?: readonly number[];
  now: () => number;
  getGeneration: () => number;
  isStale: (gen: number) => boolean;
  isBlocked: () => boolean;
  getLoadStatus: () => 'loading' | 'error' | 'ready';
  getLog: () => MeetingMessageLog | undefined;
  updateLog: (updater: (prev: MeetingMessageLog) => MeetingMessageLog) => MeetingMessageLog;
  sleepMs: (ms: number, gen: number) => { promise: Promise<SleepReason>; wake: () => void };
  onNotFound: () => void;
  notify: () => void;
  track: <T>(p: Promise<T>) => Promise<T>;
  verifyBridge: {
    needsVerify(): boolean;
    markVerifyDirty(): void;
    getVerifyPromise(): Promise<void> | null;
    onVerifySyncTrigger(): void;
    isLoadingLatest(): boolean;
    markLatestDirty(): void;
    loadLatest(): Promise<void>;
  };
}

export interface MeetingChatLiveCoordinator {
  ensureCatchUp(): Promise<void>;
  handleFrame(frame: unknown): void;
  handleSyncTrigger(): void;
  settleRememberedGapFrame(): void;
  getLastLive(): MeetingChatLiveMessage | null;
  clearLastLive(): void;
  clearRememberedGapFrame(): void;
  pruneLastLive(log: MeetingMessageLog): void;
  abort(): void;
}

/** Coordinates WS live frames, remembered gap frames, and gap catch-up retries. */
export function createMeetingChatLiveCoordinator(
  deps: MeetingChatLiveCoordinatorDeps
): MeetingChatLiveCoordinator {
  const {
    transport,
    meetingId,
    selfUserId,
    catchUpRetryDelaysMs,
    now,
    getGeneration,
    isStale,
    isBlocked,
    getLoadStatus,
    getLog,
    updateLog,
    sleepMs,
    onNotFound,
    notify,
    track,
    verifyBridge,
  } = deps;

  let catchUpLock: CatchUpState | null = null;
  let lastLive: MeetingChatLiveMessage | null = null;
  let rememberedGapFrame: MeetingMessage | null = null;

  function abort(): void {
    if (catchUpLock) {
      catchUpLock.controller.abort();
      catchUpLock = null;
    }
  }

  function settleRememberedGapFrame(): void {
    const remembered = rememberedGapFrame;
    if (!remembered || isStale(getGeneration())) return;
    const current = getLog();
    if (!current || !current.messages.some((m) => m.id === remembered.id)) return;
    rememberedGapFrame = null;
    if (lastLive === null || remembered.seq > lastLive.message.seq) {
      lastLive = { message: remembered, at: now() };
      notify();
    }
  }

  function ensureCatchUp(): Promise<void> {
    const gen = getGeneration();
    if (isStale(gen) || isBlocked()) return Promise.resolve();
    if (verifyBridge.needsVerify()) {
      verifyBridge.markVerifyDirty();
      return verifyBridge.getVerifyPromise() ?? Promise.resolve();
    }
    const current = getLog();
    if (!current || !current.loaded) {
      if (verifyBridge.isLoadingLatest()) verifyBridge.markLatestDirty();
      return Promise.resolve();
    }
    if (catchUpLock) {
      catchUpLock.dirty = true;
      catchUpLock.wakeRetry?.();
      return catchUpLock.promise;
    }

    const state = startCatchUpLoop({
      transport,
      meetingId,
      selfUserId,
      catchUpRetryDelaysMs,
      isStale: () => isStale(gen),
      getLog,
      updateLog,
      sleepMs: (ms) => sleepMs(ms, gen),
      onNotFound,
      onFinish: (finished) => {
        if (catchUpLock === finished) catchUpLock = null;
        settleRememberedGapFrame();
      },
      track,
    });

    catchUpLock = state;
    return state.promise;
  }

  function rememberGapFrame(msg: MeetingMessage): void {
    if (msg.senderId !== selfUserId && (!rememberedGapFrame || msg.seq > rememberedGapFrame.seq)) {
      rememberedGapFrame = msg;
    }
  }

  function handleMessageCreated(msg: MeetingMessage): void {
    if (isStale(getGeneration()) || isBlocked() || msg.meetingId !== meetingId) return;
    if (verifyBridge.needsVerify()) {
      // A frame at or below loadedSeq was already covered by the log, so it must not be announced.
      if (msg.seq > (getLog()?.loadedSeq ?? 0)) rememberGapFrame(msg);
      verifyBridge.markVerifyDirty();
      return;
    }
    const current = getLog();
    if (!current || !current.loaded) {
      if (verifyBridge.isLoadingLatest()) verifyBridge.markLatestDirty();
      return;
    }

    if (msg.seq > current.loadedSeq + 1) {
      rememberGapFrame(msg);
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
      msg.senderId === selfUserId && msg.seq > current.loadedSeq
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
    notify();
  }

  function handleSyncTrigger(): void {
    if (isStale(getGeneration()) || isBlocked()) return;
    if (verifyBridge.needsVerify()) {
      verifyBridge.onVerifySyncTrigger();
      return;
    }
    if (getLog()?.loaded) {
      void ensureCatchUp();
      return;
    }
    if (verifyBridge.isLoadingLatest()) {
      verifyBridge.markLatestDirty();
      return;
    }
    if (getLoadStatus() === 'error') void verifyBridge.loadLatest();
  }

  function handleFrame(frame: unknown): void {
    if (isStale(getGeneration())) return;
    if (isReadyFrame(frame)) {
      handleSyncTrigger();
      return;
    }
    const created = parseMeetingMessageCreatedFrame(frame);
    if (created) {
      handleMessageCreated(created.message);
    }
  }

  return {
    ensureCatchUp,
    handleFrame,
    handleSyncTrigger,
    settleRememberedGapFrame,
    getLastLive: () => lastLive,
    clearLastLive: () => {
      lastLive = null;
    },
    clearRememberedGapFrame: () => {
      rememberedGapFrame = null;
    },
    pruneLastLive: (log: MeetingMessageLog) => {
      if (!log.loaded) rememberedGapFrame = null;
      if (lastLive !== null && !log.messages.some((m) => m.id === lastLive!.message.id)) {
        lastLive = null;
      }
    },
    abort,
  };
}
