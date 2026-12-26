// Sends the page's answer to the recording notice, one row per connection of this page. A connection
// is (person, connectionId): the media server keeps the id on a resume and gives a new one otherwise.
// Nothing here is written to the console.
import {
  putRecordingConsent,
  type RecordingConsentDecision,
} from '../../../api/clients/meetingRecordings';
import { isApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import { registerStoreReset } from '../../../store/resetRegistry';
import { withAnswerTimeout } from './answerTimeout';
import { forgetRecordingConsent, hasRecordingConsent } from './recordingState';

export interface ConsentTarget {
  transport: Transport;
  meetingId: string;
  recordingId: string;
  connectionId: string;
}

export type WithdrawFailure = 'unsupported' | 'failed';

export interface ConnectionConsent {
  /** The last Stay ended without a stored row, and none has been stored since. */
  notStored: boolean;
  /** A Stay went out and no answer came back, so the server can have stored it all the same. */
  mayBeStored: boolean;
  isStoring: boolean;
  isWithdrawing: boolean;
  withdrawFailure: WithdrawFailure | null;
  /** A withdrawal was not stored, so the devices are off until one is, or until a Stay is. */
  isStopped: boolean;
}

type Status = 'idle' | 'sending' | 'stored' | 'refused' | 'failed';

interface Entry extends ConnectionConsent {
  /** The highest revision sent or answered for this connection. */
  revision: number;
  status: Status;
  failedEpoch: number;
  /** Raised to drop the delivery under way. */
  job: number;
  /** Set while the delivery waits for its next try: ends that wait. */
  endWait: (() => void) | null;
}

interface OpenWithdrawal {
  meetingId: string;
  recordingId: string;
  connectionId: string;
  failed: boolean;
  /** The meeting has had another connection, or none, since: how it ends says nothing about the connection of now. */
  isLeft: boolean;
  /** The person has left the meeting since. */
  isOut: boolean;
  /** Its last try had no answer, or one that says nothing about the next try. */
  isUnanswered: boolean;
  /** The page is on a later connection, where the notice asks again. */
  isElsewhere: boolean;
  /** Whether the page takes the recording to be over. */
  isOver(): boolean;
  /** Starts the tries again after they have ended without an answer. */
  goOn(): void;
}

const MAX_STAY_REVISION = 1_000_000;
const RETRY_WAITS_MS = [1000, 4000];
const LONGEST_WAIT_MS = 30_000;
const MAX_RESENDS = 3;

const entries = new Map<string, Entry>();
// By `keyOf`: withdrawals under way or not stored. No Stay goes out for that connection.
const blocked = new Map<string, OpenWithdrawal>();
const withdrawn = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;
// What each meeting is connected to now, because the page can hold a second session.
const current = new Map<string, { key: string | null; epoch: number }>();

function notify(): void {
  version += 1;
  for (const listener of [...listeners]) listener();
}

export function subscribeConsentSend(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const getConsentSendVersion = (): number => version;

const keyOf = (recordingId: string, connectionId: string): string => `${recordingId}|${connectionId}`;

function entryOf(recordingId: string, connectionId: string): Entry {
  const key = keyOf(recordingId, connectionId);
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      revision: 0, status: 'idle', failedEpoch: 0, job: 0, endWait: null,
      notStored: false, mayBeStored: false, isStoring: false, isWithdrawing: false, withdrawFailure: null, isStopped: false,
    };
    entries.set(key, entry);
  }
  return entry;
}

export function getConnectionConsent(recordingId: string, connectionId: string): ConnectionConsent {
  const entry = entries.get(keyOf(recordingId, connectionId));
  return {
    notStored: entry?.notStored ?? false,
    mayBeStored: entry?.mayBeStored ?? false,
    isStoring: entry?.isStoring ?? false,
    isWithdrawing: entry?.isWithdrawing ?? false,
    withdrawFailure: entry?.withdrawFailure ?? null,
    isStopped: entry?.isStopped ?? false,
  };
}

/** True once this page has withdrawn from the recording, for the text of the next notice. */
export const hasWithdrawn = (recordingId: string): boolean => withdrawn.has(recordingId);

/** The person withdrew on the connection of now, and the server has stored neither that nor a Stay since. */
export const hasOpenWithdrawal = (recordingId: string): boolean =>
  [...blocked.values()].some((block) => block.recordingId === recordingId && !block.isLeft);

/** Every recording of the meeting with such a withdrawal: one that ended can have left its own behind. */
export const openWithdrawals = (meetingId: string): string[] =>
  [...blocked.values()].filter((block) => block.meetingId === meetingId && !block.isLeft).map((block) => block.recordingId);

function cancel(entry: Entry): void {
  entry.job += 1;
  entry.endWait?.();
  entry.isStoring = false;
}

function settle(target: ConsentTarget, entry: Entry, status: 'stored' | 'refused' | 'failed'): void {
  entry.status = status;
  entry.isStoring = false;
  entry.notStored = status !== 'stored';
  entry.failedEpoch = current.get(target.meetingId)?.epoch ?? 0;
  notify();
}

/** The server has read the request and turned it down. Any other error leaves open what became of it. */
const isTurnedDown = (err: unknown): boolean => isApiError(err) && err.status >= 400 && err.status < 500;

const isRefusal = (err: unknown): boolean => isApiError(err) && (err.status === 404 || err.status === 409);

/** Turned down for now only: a session that has run out, a request that was too slow, too many requests. */
const mayPassLater = (err: unknown): boolean => !isTurnedDown(err) || (isApiError(err) && [401, 408, 429].includes(err.status));

/** Also ends when the delivery is dropped, so the caller has to look at the job after it. */
const wait = (entry: Entry, ms: number): Promise<void> =>
  new Promise((resolve) => {
    const end = () => {
      clearTimeout(timer);
      entry.endWait = null;
      resolve();
    };
    const timer = setTimeout(end, ms);
    entry.endWait = end;
  });

async function put(target: ConsentTarget, entry: Entry, decision: RecordingConsentDecision, revision: number) {
  const { job } = entry;
  entry.revision = Math.max(entry.revision, revision);
  const row = { connectionId: target.connectionId, decision, revision };
  const answer = await withAnswerTimeout((signal) =>
    putRecordingConsent(target.transport, target.meetingId, target.recordingId, row, signal)
  );
  // A delivery that was dropped says nothing about the row of now, whatever its answer is.
  if (entry.job !== job) return answer;
  entry.revision = Math.max(entry.revision, answer.revision);
  // The answer is the row as it is stored now.
  entry.mayBeStored = false;
  return answer;
}

async function deliverStay(target: ConsentTarget, entry: Entry): Promise<void> {
  const job = entry.job;
  let revision = entry.revision + 1;
  let failures = 0;
  let resends = 0;
  for (;;) {
    if (revision > MAX_STAY_REVISION) return settle(target, entry, 'refused');
    try {
      const answer = await put(target, entry, 'stay', revision);
      if (entry.job !== job) return;
      if (answer.decision === 'stay') return settle(target, entry, 'stored');
      // A newer row on the server says otherwise; this page's newest decision is Stay.
      if (left(target)) return release(entry);
      if (resends === MAX_RESENDS) return settle(target, entry, 'refused');
      resends += 1;
      failures = 0;
      revision = entry.revision + 1;
    } catch (err) {
      // A delivery that was dropped says nothing about the row of now.
      if (entry.job !== job) return;
      if (!isTurnedDown(err)) entry.mayBeStored = true;
      if (isRefusal(err)) return settle(target, entry, 'refused');
      if (left(target)) return release(entry);
      failures += 1;
      if (failures > RETRY_WAITS_MS.length) return settle(target, entry, 'failed');
      await wait(entry, RETRY_WAITS_MS[failures - 1]!);
      if (entry.job !== job) return;
    }
  }
}

const left = (target: ConsentTarget): boolean => current.get(target.meetingId)?.key !== keyOf(target.recordingId, target.connectionId);

/** Drops a delivery without an outcome: the next time the page is on that connection it starts again. */
function release(entry: Entry): void {
  cancel(entry);
  entry.status = 'idle';
  notify();
}

function startStay(target: ConsentTarget, entry: Entry): Promise<void> {
  cancel(entry);
  entry.status = 'sending';
  entry.isStoring = true;
  notify();
  return deliverStay(target, entry);
}

function mayStay({ recordingId, connectionId }: ConsentTarget): boolean {
  return hasRecordingConsent(recordingId) && !blocked.has(keyOf(recordingId, connectionId));
}

/**
 * Called with what the meeting is connected to now, or null. Sends the Stay once per connection and
 * again after a later reconnect if it failed. A retry for a connection the page left is dropped.
 */
export function syncConsent(meetingId: string, target: ConsentTarget | null, reconnectEpoch: number): void {
  const key = target ? keyOf(target.recordingId, target.connectionId) : null;
  const before = current.get(meetingId)?.key ?? null;
  current.set(meetingId, { key, epoch: reconnectEpoch });
  if (before !== null && before !== key) {
    const previous = entries.get(before);
    if (previous?.status === 'sending' && previous.endWait !== null) release(previous);
  }
  if (!target || !mayStay(target)) return;
  const entry = entryOf(target.recordingId, target.connectionId);
  if (entry.status === 'idle' || (entry.status === 'failed' && reconnectEpoch > entry.failedEpoch)) {
    void startStay(target, entry);
  }
}

/** The person asks to store a refused or failed Stay once more. */
export function retryStay(target: ConsentTarget): void {
  const entry = entryOf(target.recordingId, target.connectionId);
  if (!mayStay(target) || entry.status === 'sending') return;
  if (entry.revision >= MAX_STAY_REVISION) return;
  current.set(target.meetingId, {
    key: keyOf(target.recordingId, target.connectionId), epoch: current.get(target.meetingId)?.epoch ?? 0,
  });
  void startStay(target, entry);
}

/** The person stays after a withdrawal that was not stored. True when the server has stored that Stay. */
export async function stayAfterWithdrawal(target: ConsentTarget): Promise<boolean> {
  const { recordingId, connectionId } = target;
  const key = keyOf(recordingId, connectionId);
  const entry = entryOf(recordingId, connectionId);
  const block = blocked.get(key);
  if (!entry.isStopped || !block?.failed || entry.status === 'sending') return false;
  await startStay(target, entry);
  // A new connection asks in the notice, and a withdrawal pressed since goes first.
  if (entry.status !== 'stored' || blocked.get(key) !== block) return false;
  blocked.delete(key);
  entry.isStopped = false;
  entry.withdrawFailure = null;
  notify();
  return true;
}

/** The server stored the host's own Stay with the start call. */
export function noteHostStart(recordingId: string, connectionId: string): void {
  const entry = entryOf(recordingId, connectionId);
  entry.revision = Math.max(entry.revision, 1);
  entry.status = 'stored';
  notify();
}

/** Whether it goes on after the usual tries: on a connection that the page has left nobody can press again. */
const goesOn = (block: OpenWithdrawal): boolean => block.isLeft && !block.isOut && block.isUnanswered;

async function deliverWithdraw(
  target: ConsentTarget,
  entry: Entry,
  block: OpenWithdrawal,
  turnOffTracks: () => Promise<void>
): Promise<'done' | WithdrawFailure | null> {
  const job = entry.job;
  let revision = entry.revision + 1;
  let failures = 0;
  let resends = 0;
  for (;;) {
    try {
      const answer = await put(target, entry, 'withdraw', revision);
      if (answer.decision === 'withdraw') return 'done';
      block.isUnanswered = false;
      if (resends === MAX_RESENDS) return 'failed';
      resends += 1;
      failures = 0;
      revision = entry.revision + 1;
    } catch (err) {
      block.isUnanswered = mayPassLater(err);
      if (isApiError(err, 'recording_withdrawal_not_supported')) return 'unsupported';
      if (isRefusal(err)) return 'failed';
      // The person asked to stop, so their devices do not wait for the retries.
      await turnOffTracks();
      failures += 1;
      const isLast = failures > RETRY_WAITS_MS.length;
      if (isLast && !goesOn(block)) return 'failed';
      do {
        await wait(entry, RETRY_WAITS_MS[failures - 1] ?? Math.min(1000 * 2 ** failures, LONGEST_WAIT_MS));
        if (entry.job !== job) return null;
        if (isLast && !goesOn(block)) return 'failed';
        // The server can name the same recording again.
      } while (isLast && block.isOver());
    }
  }
}

/** Sends the withdrawal of a connection until it has an outcome. Null when that says nothing about the connection of now. */
async function carryOut(
  target: ConsentTarget, entry: Entry, block: OpenWithdrawal, turnOffTracks: () => Promise<void>
): Promise<'done' | WithdrawFailure | null> {
  const key = keyOf(target.recordingId, target.connectionId);
  const outcome = await deliverWithdraw(target, entry, block, turnOffTracks);
  // A reset drops the entry: the answer then belongs to nobody.
  if (outcome === null || entries.get(key) !== entry) return null;
  entry.isWithdrawing = false;
  // The text of a notice that is open by then stays as it is.
  const isAsked = block.isElsewhere && !hasRecordingConsent(target.recordingId);
  if (outcome === 'done' && !isAsked) withdrawn.add(target.recordingId);
  if (!block.isLeft) return outcome;
  // The person has been asked again since, and that answer stands.
  blocked.delete(key);
  notify();
  return null;
}

/**
 * Done only when the server answers `withdraw`: the recorder leaves the person out and the notice asks
 * again. Any refusal and any failure turns the devices off, until a withdrawal or a new Stay is stored. `onRefused` runs
 * in the step in which the page offers to try again.
 */
export async function withdrawConsent(
  target: ConsentTarget, turnOffTracks: () => Promise<void>, { onRefused, isOver }: { onRefused?: () => void; isOver?: () => boolean } = {}
): Promise<'done' | WithdrawFailure | null> {
  const { meetingId, recordingId, connectionId } = target;
  const key = keyOf(recordingId, connectionId);
  const entry = entryOf(recordingId, connectionId);
  if (entry.isWithdrawing) return null;
  cancel(entry);
  entry.status = 'idle';
  entry.isWithdrawing = true;
  entry.withdrawFailure = null;
  // What became of a Stay before it no longer matters.
  if (entry.isStopped) entry.notStored = false;
  const block: OpenWithdrawal = {
    meetingId, recordingId, connectionId, failed: false, isLeft: false, isOut: false, isUnanswered: false, isElsewhere: false,
    isOver: isOver ?? (() => false),
    goOn: () => {
      cancel(entry);
      block.failed = false;
      entry.isWithdrawing = true;
      void carryOut(target, entry, block, async () => {});
    },
  };
  blocked.set(key, block);
  notify();

  const turnOffOwnTracks = async () => { if (!block.isLeft) await turnOffTracks(); };
  const outcome = await carryOut(target, entry, block, turnOffOwnTracks);
  if (outcome === null) return null;
  if (outcome === 'done') {
    entry.notStored = false;
    entry.isStopped = false;
    blocked.delete(key);
    forgetRecordingConsent(recordingId);
    notify();
    return outcome;
  }
  // Before the devices go off, so that the page gives the right reason from the start.
  entry.withdrawFailure = outcome;
  entry.isStopped = true;
  block.failed = true;
  const goingOff = turnOffOwnTracks();
  onRefused?.();
  notify();
  await goingOff;
  return block.isLeft ? null : outcome;
}

/**
 * A new or lost connection makes the notice ask again after a withdrawal that was not stored or has no answer yet, so
 * the next connection sends no Stay by itself. The withdrawal goes on until it is stored, the server has turned it down,
 * the recording is over or the person leaves the meeting.
 */
export function observeConnection(meetingId: string, connectionId: string | null): void {
  for (const [key, block] of [...blocked]) {
    if (block.meetingId !== meetingId) continue;
    block.isOut ||= connectionId === null;
    block.isElsewhere = connectionId !== null && connectionId !== block.connectionId;
    if (block.isLeft || block.connectionId === connectionId) continue;
    block.isLeft = true;
    // A Stay that is under way was pressed later.
    if (block.failed && goesOn(block) && entries.get(key)?.status !== 'sending') block.goOn();
    else if (block.failed) blocked.delete(key);
    forgetRecordingConsent(block.recordingId);
    notify();
  }
}

export function resetRecordingConsentSend(): void {
  for (const entry of entries.values()) cancel(entry);
  entries.clear();
  blocked.clear();
  withdrawn.clear();
  current.clear();
  notify();
}

registerStoreReset(resetRecordingConsentSend);
