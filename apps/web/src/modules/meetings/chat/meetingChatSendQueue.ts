import { sendMeetingMessage, type MeetingMessage } from '../../../api/clients/meetings';
import { isApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import { registerStoreReset } from '../../../store/resetRegistry';
import { addPending, resolvePending, type LogPending, type MessageLog } from '../../chat/state/messageLog';
import { defaultIdempotencyKey, isRetryableSendError } from '../../chat/state/messagePatches';
import { mapMeetingChatSendError } from './meetingChatErrors';
import { MEETING_CHAT_MAX_CHARS, countCodePoints, sanitizeMeetingMessageBody } from './meetingChatRows';

export interface MeetingChatUnsent {
  key: string;
  body: string;
  status: 'sending' | 'failed';
  reason: string | null;
  canRetry: boolean;
  hasStarted: boolean;
}

export interface MeetingPendingMessage extends LogPending {
  body: string;
  reason: string | null;
  hasStarted: boolean;
  confirmedByFrame?: boolean;
}

export type MeetingMessageLog = MessageLog<MeetingMessage, MeetingPendingMessage>;

export interface MeetingChatSendQueueDeps {
  transport: Transport;
  epoch: number;
  meetingId: string;
  newKey?: () => string;
  sendRetryDelaysMs?: readonly number[];
  isStopped: () => boolean;
  getLog: () => MeetingMessageLog | undefined;
  updateLog: (updater: (prev: MeetingMessageLog) => MeetingMessageLog) => MeetingMessageLog;
  getAccessGen: () => number;
  sleepMs: (ms: number) => { promise: Promise<'elapsed' | 'woken' | 'stopped'>; wake: () => void };
  track: <T>(p: Promise<T>) => Promise<T>;
  notify: () => void;
  ensureCatchUp: () => Promise<void>;
  requestCatchUp: () => Promise<void>;
  onNotFound: () => void;
  onRefreshDetail?: () => void;
}

export interface MeetingChatSendQueue {
  send(rawBody: string): void;
  retry(): void;
  remove(key: string): void;
  failWaitingOnStop(): void;
}

const DEFAULT_SEND_RETRY_DELAYS_MS: readonly number[] = [500, 2000];

// Tracks an active HTTP POST across engine restarts for the same (epoch, meetingId), so coming back
// to the page waits for that request before sending the next queued message.
const inFlightSendsByMeeting = new Map<string, Promise<void>>();

registerStoreReset(() => {
  inFlightSendsByMeeting.clear();
});

export function toUnsentList(pending: readonly MeetingPendingMessage[]): MeetingChatUnsent[] {
  const out: MeetingChatUnsent[] = [];
  for (const p of pending) {
    if (p.confirmedByFrame) continue;
    out.push({
      key: p.key,
      body: p.body,
      status: p.status,
      reason: p.reason,
      canRetry: p.retryable,
      hasStarted: p.hasStarted,
    });
  }
  return out;
}

export function markMatchingOwnPending(
  pending: readonly MeetingPendingMessage[],
  body: string
): MeetingPendingMessage[] {
  const matchIdx = pending.findIndex(
    (p) =>
      p.status === 'sending' &&
      p.hasStarted &&
      !p.confirmedByFrame &&
      p.body === body
  );
  if (matchIdx === -1) {
    // Every answer of a failed send can be lost although the server stored it: its row is done.
    // A row that offers only Remove was refused and never stored, so the message is another one.
    const lostIdx = pending.findIndex(
      (p) => p.status === 'failed' && p.retryable && p.hasStarted && p.body === body
    );
    return lostIdx === -1
      ? (pending as MeetingPendingMessage[])
      : pending.filter((_, idx) => idx !== lostIdx);
  }
  return pending.map((p, idx) => (idx === matchIdx ? { ...p, confirmedByFrame: true } : p));
}

/**
 * Marks the pending row of an own message that a catch-up just added, so the row is not shown
 * twice while its POST is still unanswered. Only messages that were not in the log before are
 * matched, so overlapping cursor pages and reloads never mark a second time.
 */
export function markOwnPendingAddedByCatchUp(
  log: MeetingMessageLog,
  page: readonly MeetingMessage[],
  selfUserId: string
): MeetingMessageLog {
  const knownIds = new Set(log.messages.map((m) => m.id));
  let pending = log.pending;
  for (const m of page) {
    if (knownIds.has(m.id) || m.senderId !== selfUserId) continue;
    pending = markMatchingOwnPending(pending, m.body);
  }
  return pending === log.pending ? log : { ...log, pending };
}

export function createMeetingChatSendQueue(deps: MeetingChatSendQueueDeps): MeetingChatSendQueue {
  const {
    transport,
    epoch,
    meetingId,
    newKey = defaultIdempotencyKey,
    sendRetryDelaysMs = DEFAULT_SEND_RETRY_DELAYS_MS,
    isStopped,
    getLog,
    updateLog,
    getAccessGen,
    sleepMs,
    track,
    notify,
    ensureCatchUp,
    requestCatchUp,
    onNotFound,
    onRefreshDetail,
  } = deps;

  const inFlightKey = `${epoch}:${meetingId}`;
  let sendLoopRunning = false;
  let activePostKey: string | null = null;
  let activeBackoff: { key: string; wake: () => void } | null = null;

  function markPendingStarted(key: string): void {
    updateLog((prev) => ({
      ...prev,
      pending: prev.pending.map((p) => (p.key === key ? { ...p, hasStarted: true } : p)),
    }));
    notify();
  }

  function failSendingItemAndFollowers(key: string, canRetry: boolean, reason: string): void {
    updateLog((prev) => {
      const idx = prev.pending.findIndex((p) => p.key === key);
      if (idx === -1) return prev;
      const target = prev.pending[idx];
      return {
        ...prev,
        pending: prev.pending.flatMap((p, i) => {
          if (i === idx) {
            // Its message is already in the log: a hidden failed row would be resent first on retry.
            return target.confirmedByFrame
              ? []
              : [{ ...p, status: 'failed' as const, retryable: canRetry, reason }];
          }
          if (i > idx && p.status === 'sending') {
            return [
              {
                ...p,
                status: 'failed' as const,
                retryable: true,
                reason: canRetry ? reason : 'Not sent.',
              },
            ];
          }
          return [p];
        }),
      };
    });
    notify();
  }

  async function sendOneWithRetries(item: MeetingPendingMessage): Promise<boolean> {
    const totalAttempts = 1 + sendRetryDelaysMs.length;
    for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
      const currentRow = getLog()?.pending.find((p) => p.key === item.key);
      if (!currentRow || currentRow.status !== 'sending') {
        return true;
      }
      if (isStopped()) {
        failSendingItemAndFollowers(item.key, true, 'Not sent.');
        return false;
      }

      markPendingStarted(item.key);
      activePostKey = item.key;
      const accessGenAtStart = getAccessGen();

      let settledPromise!: Promise<void>;
      const postPromise = sendMeetingMessage(transport, meetingId, item.key, item.body);
      let succeeded = false;
      let shouldContinueQueue = false;
      let shouldStopAfterAttempt = false;

      settledPromise = (async () => {
        try {
          const msg = await postPromise;
          if (getAccessGen() !== accessGenAtStart) {
            updateLog((prev) => {
              const nextPending = prev.pending.filter((p) => p.key !== item.key);
              return nextPending.length === prev.pending.length
                ? prev
                : { ...prev, pending: nextPending };
            });
            notify();
            void requestCatchUp();
            succeeded = true;
            return;
          }
          // Even after stop(), a running request updates the same log when it answers.
          const before = getLog();
          const hadLoadedLog = before?.loaded === true;
          const prevLoadedSeq = before?.loadedSeq ?? 0;

          updateLog((prev) => resolvePending(prev, item.key, msg));
          notify();

          if (!isStopped() && hadLoadedLog && msg.seq > prevLoadedSeq + 1) {
            void ensureCatchUp();
          }
          succeeded = true;
        } catch (err) {
          // A 404 from before a change of access says nothing about now.
          if (isApiError(err) && err.status === 404 && getAccessGen() === accessGenAtStart) {
            onNotFound();
            shouldStopAfterAttempt = true;
            return;
          }
          const mapped = mapMeetingChatSendError(err);
          if (mapped.shouldRefreshDetail) {
            onRefreshDetail?.();
          }
          const stillThere = getLog()?.pending.some((p) => p.key === item.key) ?? false;
          if (!stillThere) {
            shouldContinueQueue = true;
            return;
          }
          if (getAccessGen() !== accessGenAtStart || isStopped()) {
            failSendingItemAndFollowers(item.key, mapped.canRetry, mapped.reason);
            shouldStopAfterAttempt = true;
            return;
          }
          const retryable = isRetryableSendError(err);
          if (!retryable || attempt >= sendRetryDelaysMs.length) {
            failSendingItemAndFollowers(item.key, mapped.canRetry, mapped.reason);
            shouldStopAfterAttempt = true;
          }
        } finally {
          if (activePostKey === item.key) activePostKey = null;
          if (inFlightSendsByMeeting.get(inFlightKey) === settledPromise) {
            inFlightSendsByMeeting.delete(inFlightKey);
          }
        }
      })();

      inFlightSendsByMeeting.set(inFlightKey, settledPromise);
      await settledPromise;

      if (succeeded || shouldContinueQueue) return true;
      if (shouldStopAfterAttempt || isStopped()) return false;

      const sleep = sleepMs(sendRetryDelaysMs[attempt]);
      activeBackoff = { key: item.key, wake: sleep.wake };
      const reason = await sleep.promise;
      if (activeBackoff?.key === item.key) activeBackoff = null;
      if (reason === 'stopped' || isStopped()) {
        const stillThere = getLog()?.pending.some((p) => p.key === item.key) ?? false;
        if (stillThere) {
          failSendingItemAndFollowers(item.key, true, 'Not sent.');
          return false;
        }
        // The row was removed under the cancelled backoff: later rows must still drain.
        return true;
      }
      if (!getLog()?.pending.some((p) => p.key === item.key)) return true;
    }
    return false;
  }

  function drainSendQueue(): void {
    if (isStopped() || sendLoopRunning) return;
    sendLoopRunning = true;

    void track(
      (async () => {
        try {
          const prior = inFlightSendsByMeeting.get(inFlightKey);
          if (prior) {
            await prior;
          }

          while (!isStopped()) {
            const nextItem = getLog()?.pending.find((p) => p.status === 'sending');
            if (!nextItem) break;
            const ok = await sendOneWithRetries(nextItem);
            if (!ok) break;
          }
        } finally {
          sendLoopRunning = false;
        }
      })()
    );
  }

  function send(rawBody: string): void {
    if (isStopped()) return;
    const body = sanitizeMeetingMessageBody(rawBody);
    if (body.length === 0 || countCodePoints(body) > MEETING_CHAT_MAX_CHARS) return;

    const key = newKey();
    updateLog((prev) =>
      addPending(prev, {
        key,
        body,
        status: 'sending',
        retryable: true,
        reason: null,
        hasStarted: false,
      })
    );
    notify();
    drainSendQueue();
  }

  function retry(): void {
    if (isStopped()) return;
    let changed = false;
    updateLog((prev) => {
      if (!prev.pending.some((p) => p.status === 'failed' && p.retryable)) {
        return prev;
      }
      changed = true;
      return {
        ...prev,
        pending: prev.pending.map((p) =>
          p.status === 'failed' && p.retryable
            ? { ...p, status: 'sending' as const, reason: null }
            : p
        ),
      };
    });
    if (!changed) return;
    notify();
    drainSendQueue();
  }

  function remove(key: string): void {
    updateLog((prev) => {
      const nextPending = prev.pending.filter((p) => p.key !== key);
      return nextPending.length === prev.pending.length ? prev : { ...prev, pending: nextPending };
    });
    if (activeBackoff?.key === key) {
      activeBackoff.wake();
    }
    notify();
  }

  function failWaitingOnStop(): void {
    updateLog((prev) => {
      let changed = false;
      const nextPending = prev.pending.map((p) => {
        if (p.status === 'sending' && p.key !== activePostKey) {
          changed = true;
          return {
            ...p,
            status: 'failed' as const,
            retryable: true,
            reason: 'Not sent.',
          };
        }
        return p;
      });
      return changed ? { ...prev, pending: nextPending } : prev;
    });
  }

  return {
    send,
    retry,
    remove,
    failWaitingOnStop,
  };
}
