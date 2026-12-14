import { listMeetingMessages, type MeetingMessage } from '../../../api/clients/meetings';
import { isApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import { asRecord } from '../../../lib/frameRecord';
import { mergeDedupeAndSort } from '../../chat/state/messageLog';
import { isRetryableSendError } from '../../chat/state/messagePatches';
import { markOwnPendingAddedByCatchUp, type MeetingMessageLog } from './meetingChatSendQueue';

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
