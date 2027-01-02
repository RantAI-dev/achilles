import type { MediaSessionSnapshot } from '../../../api/media/mediaSession';
import type { WithActiveRecording } from '../../../api/clients/meetingRecordings';
import { detailPollConfig } from './detailPoll';
import {
  getEffectiveActiveRecording,
  getTerminalRecordingSeq,
  hasRecordingConsent,
  isHostRecordingStartPending,
  isStampAfterRose,
  markRecordingConsented,
  nextRecordingClockSeq,
  type EffectiveActiveRecording,
} from './recordingState';

export interface LivekitConsentToken {
  meetingId: string;
  epoch: number;
  livekitRunId: number;
  bound: boolean;
  createdAtTerminalSeq: number;
  /** When the person pressed Stay, by this computer's clock. */
  pressedAtMs: number;
}

export interface LivekitRunTracker {
  runId: number;
  prevRecording: boolean;
  prevReconnectEpoch: number;
  prevReconnecting: boolean;
  boundByRun: Map<number, string>;
  // Stamp of the LiveKit rise (isRecording false to true), of the last cut in the connection or of the reconnect
  // after it, whichever is latest.
  // Only a server answer newer than it can say that nothing is being recorded.
  roseSeq: number | null;
  roseAtMs: number | null;
  /** Stamp of the last time the room stopped recording. */
  fellSeq: number | null;
  /** The last stop that a new rise followed: only then can an older word be about another recording. */
  outdatedSeq: number | null;
}

export function createLivekitRunTracker(): LivekitRunTracker {
  return { runId: 0, prevRecording: false, prevReconnectEpoch: 0, prevReconnecting: false, boundByRun: new Map(), roseSeq: null, roseAtMs: null, fellSeq: null, outdatedSeq: null };
}

export function advanceLivekitRun(
  tracker: LivekitRunTracker,
  snapshot: Pick<MediaSessionSnapshot, 'isRecording' | 'reconnectEpoch'> & Partial<Pick<MediaSessionSnapshot, 'connection'>>
): number {
  const isRec = Boolean(snapshot.isRecording);
  const recEpoch = snapshot.reconnectEpoch ?? 0;
  const reconnectBumped = recEpoch > tracker.prevReconnectEpoch;
  // What the server said before a cut proves nothing about a recording that started during it, and an
  // agreement without a recording id ends with the run it was given for.
  const reconnecting = snapshot.connection === 'reconnecting';
  const cut = reconnecting && !tracker.prevReconnecting;
  if (isRec && (!tracker.prevRecording || cut || reconnectBumped)) tracker.runId += 1;
  tracker.prevReconnecting = reconnecting;
  // The rise is stamped on the shared clock, so a server terminal state received after it can end the run.
  // A fall clears the stamp: with LiveKit not recording there is no current rise to compare against.
  if (!isRec) {
    if (tracker.prevRecording) tracker.fellSeq = nextRecordingClockSeq();
    tracker.roseAtMs = null;
    tracker.roseSeq = null;
  } else if (!tracker.prevRecording || cut || reconnectBumped) {
    if (!tracker.prevRecording) tracker.outdatedSeq = tracker.fellSeq;
    tracker.roseAtMs = Date.now();
    tracker.roseSeq = nextRecordingClockSeq();
  }
  tracker.prevRecording = isRec;
  tracker.prevReconnectEpoch = recEpoch;
  return tracker.runId;
}

/** What is being recorded, asked the same way by the page's notice and by the check before a track is published. */
export function getRoomRecording(
  meeting: WithActiveRecording<{ id: string; kind?: string; updatedAt?: string }> | null | undefined,
  epoch: number,
  roomIsRecording: boolean,
  detailFetched: { atMs?: number | null; seq?: number | null } | null | undefined,
  tracker: LivekitRunTracker | undefined
): EffectiveActiveRecording {
  const rose = tracker ? { atMs: tracker.roseAtMs, seq: tracker.roseSeq } : null;
  return getEffectiveActiveRecording(meeting, epoch, roomIsRecording, null, detailFetched, rose);
}

/** When the page's meeting was fetched, and whether that fetch named an active recording. */
export interface ServerAnswer {
  atMs?: number | null;
  seq?: number | null;
  fromFetchStart?: boolean | null;
  namesActive?: boolean;
}

/** Two polls: a visible page has asked again by then, so an older answer means the page has stopped hearing. */
const RECENT_ANSWER_MS = 2 * detailPollConfig.slowMs;

/** The room says it is recording and the server's word that nothing runs is too old to publish on. */
export function isServerNoneTooOld(
  effective: EffectiveActiveRecording,
  detailFetched: ServerAnswer | null | undefined,
  tracker: LivekitRunTracker | undefined
): boolean {
  if (!effective.finishing) return false;
  // Only a fetched meeting that names no recording says "nothing runs", as of when it was asked for. An event says
  // that one recording ended, can come long after that, and tells nothing about the next one.
  if (!detailFetched?.fromFetchStart || detailFetched.namesActive) return true;
  if (!isStampAfterRose(detailFetched.seq, detailFetched.atMs, tracker?.roseSeq, tracker?.roseAtMs)) return true;
  // An answer from after now means that the computer's clock has gone back, so its age is not known.
  const age = Date.now() - (detailFetched.atMs ?? 0);
  return age < 0 || age > RECENT_ANSWER_MS;
}

export function bindConsentedRecordingToRun(
  tracker: LivekitRunTracker,
  runId: number,
  recordingId: string | null | undefined
): void {
  if (runId > 0 && recordingId && hasRecordingConsent(recordingId)) {
    tracker.boundByRun.set(runId, recordingId);
  }
}

export function isLivekitTokenActive(
  token: LivekitConsentToken | null,
  meetingId: string,
  epoch: number,
  livekitRunId: number
): boolean {
  return Boolean(
    token &&
      !token.bound &&
      token.meetingId === meetingId &&
      token.epoch === epoch &&
      token.livekitRunId === livekitRunId &&
      livekitRunId > 0
  );
}

export function isUnconsentedRecording(
  effective: EffectiveActiveRecording,
  livekitToken: LivekitConsentToken | null,
  meetingId: string,
  epoch: number,
  livekitRunId = 0,
  boundByRun?: ReadonlyMap<number, string>
): boolean {
  if (!effective.isActive) return false;
  if (effective.recordingId) return !hasRecordingConsent(effective.recordingId);
  if (livekitRunId > 0 && boundByRun?.has(livekitRunId)) return false;
  return !isLivekitTokenActive(livekitToken, meetingId, epoch, livekitRunId);
}

/**
 * A Stay on a notice without a name is for the recording that ran then. The first name that comes may be that of a later
 * one: it counts only when it comes soon after the press and its recording had begun before it. Otherwise the page asks again.
 */
function isForRecording(token: LivekitConsentToken, effective: EffectiveActiveRecording): boolean {
  const age = Date.now() - token.pressedAtMs;
  return age >= 0 && age <= RECENT_ANSWER_MS && Date.parse(effective.startedAt ?? '') <= token.pressedAtMs;
}

export function bindLivekitConsentIfReady(params: {
  effective: EffectiveActiveRecording;
  livekitToken: LivekitConsentToken | null;
  meetingId: string;
  epoch: number;
  livekitRecording: boolean;
  tracker: LivekitRunTracker;
}): LivekitConsentToken | null {
  const { effective, livekitToken, meetingId, epoch, livekitRecording, tracker } = params;
  const runId = tracker.runId;
  if (livekitRecording && runId > 0 && effective.isActive && effective.recordingId) {
    bindConsentedRecordingToRun(tracker, runId, effective.recordingId);
  }
  if (!isLivekitTokenActive(livekitToken, meetingId, epoch, runId) || !livekitRecording) {
    return null;
  }
  if (getTerminalRecordingSeq(epoch, meetingId) > livekitToken!.createdAtTerminalSeq) {
    if (runId > 0 && !tracker.boundByRun.has(runId)) tracker.boundByRun.set(runId, '__terminal__');
    return null;
  }
  if (effective.isActive && effective.recordingId) {
    if (!isForRecording(livekitToken!, effective)) return null;
    markRecordingConsented(effective.recordingId, meetingId);
    if (runId > 0) tracker.boundByRun.set(runId, effective.recordingId);
    return null;
  }
  return effective.isActive ? livekitToken : null;
}

export function isRoomRecordingConsented(params: {
  meeting: WithActiveRecording<{ id: string; kind?: string; updatedAt?: string }> | null | undefined;
  meetingId: string;
  epoch: number;
  roomIsRecording?: boolean;
  detailFetched?: ServerAnswer | null;
  livekitToken?: LivekitConsentToken | null;
  tracker?: LivekitRunTracker;
}): boolean {
  const { meeting, meetingId, epoch, roomIsRecording, detailFetched, livekitToken, tracker } = params;
  if (meeting?.kind === 'call') return true;
  if (isHostRecordingStartPending(meetingId)) return true;
  const effective = getRoomRecording(meeting, epoch, Boolean(roomIsRecording), detailFetched, tracker);
  if (!effective.isActive) return !isServerNoneTooOld(effective, detailFetched, tracker);
  if (effective.recordingId) return hasRecordingConsent(effective.recordingId);
  // The room records again and the page has not counted that run yet: the last run's agreement ended with it.
  if (roomIsRecording && tracker && !tracker.prevRecording) return false;
  const runId = tracker?.runId ?? 0;
  if (runId > 0 && tracker?.boundByRun.has(runId)) return true;
  return Boolean(
    isLivekitTokenActive(livekitToken ?? null, meetingId, epoch, runId) &&
      livekitToken &&
      getTerminalRecordingSeq(epoch, meetingId) <= livekitToken.createdAtTerminalSeq
  );
}
