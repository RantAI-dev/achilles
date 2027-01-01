import {
  getActiveRecording,
  type ActiveRecordingResponse,
  type RecordingEndReason,
  type RecordingStatus,
  type WithActiveRecording,
} from '../../../api/clients/meetingRecordings';
import { registerStoreReset } from '../../../store/resetRegistry';
import type { MeetingRecordingChangedFrame } from './recordingFrame';
import { clearNaming, isOverSinceJoin, noteNamed } from './recordingNaming';

export interface MonotonicRecordingEntry {
  id: string;
  sessionNumber: number;
  status: RecordingStatus;
  startedBy: string | null;
  startedAt: string;
  endedAt: string | null;
  endReason: RecordingEndReason | null;
  updatedAt: string;
  isConsentEnforced?: boolean;
  receivedAtMs?: number;
  receivedSeq?: number;
}

export interface RecordingOrderingCandidate {
  id: string;
  status: RecordingStatus;
  updatedAt: string;
  startedAt?: string;
}

export interface DetailFetchStamp {
  atMs: number;
  seq: number;
  fromFetchStart?: boolean;
  /** The fetched meeting named an active recording, so the fetch never said that nothing runs. */
  namesActive?: boolean;
}

export interface ReconcileActiveRecordingInput {
  detailActive: ActiveRecordingResponse | null | undefined;
  detailUpdatedAt?: string | null;
  detailFetchedAtMs?: number | null;
  detailFetchedSeq?: number | null;
  detailFetchedFromFetchStart?: boolean | null;
  wsEntry: MonotonicRecordingEntry | null | undefined;
  livekitRecording?: boolean;
  livekitStartedAt?: string | null;
  livekitRoseAtMs?: number | null;
  livekitRoseSeq?: number | null;
}

export interface EffectiveActiveRecording {
  isActive: boolean;
  recordingId: string | null;
  status: 'starting' | 'recording' | 'stopping' | null;
  startedAt: string | null;
  activeRecording: ActiveRecordingResponse | null;
  finishing: boolean;
}

const STATUS_RANK: Record<RecordingStatus, number> = {
  starting: 1,
  recording: 2,
  stopping: 3,
  processing: 4,
  ready: 5,
  failed: 5,
};

export function isActiveRecordingStatus(
  status: RecordingStatus
): status is 'starting' | 'recording' | 'stopping' {
  return status === 'starting' || status === 'recording' || status === 'stopping';
}

function compareIsoTimes(a: string, b: string): number {
  const msA = Date.parse(a);
  const msB = Date.parse(b);
  if (!Number.isNaN(msA) && !Number.isNaN(msB)) {
    if (msA !== msB) return msA > msB ? 1 : -1;
    return 0;
  }
  if (a === b) return 0;
  return a > b ? 1 : -1;
}

// Each consent with the meeting whose visit it was given in.
const consentedRecordingIds = new Map<string, string>();
const pendingHostStarts = new Map<string, number>();
const monotonicRecordings = new Map<string, MonotonicRecordingEntry>();
const latestUnexpectedEnds = new Map<string, MonotonicRecordingEntry>();
const terminalEventSeqs = new Map<string, number>();
// When an event last said that a recording is over, on the shared clock. A fetched meeting or a join answer brings
// that recording back only if it was asked for after that event.
const endedSeqs = new Map<string, number>();
// `${meetingId}:${recordingId}` the server confirmed deleted over the live socket. A confirmed
// delete outranks a list refetch: the refetch can fail (503) while the deletion is already fact.
const remotelyDeletedRecordingKeys = new Set<string>();
const inFlightDetailFetches = new Map<string, DetailFetchStamp>();
const lastDetailFetches = new Map<string, DetailFetchStamp>();
const listeners = new Set<() => void>();
let stateVersion = 0;
// A start under way belongs to the visit it was made in. The counter never goes back, so an old one never matches.
let lastHostStartGeneration = 0;
let hostStartGenerationOfAll = 0;
const hostStartGenerations = new Map<string, number>();
let clockSeq = 0;

export function nextRecordingClockSeq(): number {
  clockSeq += 1;
  return clockSeq;
}

function notify(): void {
  stateVersion += 1;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function subscribeRecordingState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getRecordingStateVersion(): number {
  return stateVersion;
}

export function hasRecordingConsent(recordingId: string): boolean {
  return consentedRecordingIds.has(recordingId);
}

export function forgetRecordingConsent(recordingId: string): void {
  if (consentedRecordingIds.delete(recordingId)) notify();
}

const hostStartGeneration = (meetingId: string): number => hostStartGenerations.get(meetingId) ?? hostStartGenerationOfAll;

/** A Stay holds for one visit to its meeting, and a start that is still under way belongs to the visit before. */
export function forgetRecordingConsents(meetingId: string): void {
  hostStartGenerations.set(meetingId, (lastHostStartGeneration += 1));
  pendingHostStarts.delete(meetingId);
  for (const [recordingId, givenIn] of [...consentedRecordingIds]) {
    if (givenIn === meetingId) consentedRecordingIds.delete(recordingId);
  }
  notify();
}

export function markRecordingConsented(recordingId: string, meetingId: string): void {
  if (!recordingId || consentedRecordingIds.has(recordingId)) return;
  consentedRecordingIds.set(recordingId, meetingId);
  notify();
}

const MAX_REMOTELY_DELETED_KEYS = 256;

export function recordRemoteRecordingDeleted(meetingId: string, recordingId: string): void {
  if (!meetingId || !recordingId) return;
  const key = `${meetingId}:${recordingId}`;
  if (remotelyDeletedRecordingKeys.has(key)) return;
  if (remotelyDeletedRecordingKeys.size >= MAX_REMOTELY_DELETED_KEYS) {
    const oldest = remotelyDeletedRecordingKeys.values().next().value;
    if (oldest !== undefined) remotelyDeletedRecordingKeys.delete(oldest);
  }
  remotelyDeletedRecordingKeys.add(key);
  notify();
}

export function isRecordingRemotelyDeleted(meetingId: string, recordingId: string): boolean {
  return remotelyDeletedRecordingKeys.has(`${meetingId}:${recordingId}`);
}

export function resetRecordingConsent(): void {
  hostStartGenerationOfAll = lastHostStartGeneration += 1;
  hostStartGenerations.clear();
  consentedRecordingIds.clear();
  pendingHostStarts.clear();
  monotonicRecordings.clear();
  latestUnexpectedEnds.clear();
  terminalEventSeqs.clear();
  endedSeqs.clear();
  remotelyDeletedRecordingKeys.clear();
  inFlightDetailFetches.clear();
  lastDetailFetches.clear();
  clearNaming();
  notify();
}

registerStoreReset(resetRecordingConsent);

export function beginHostRecordingStart(meetingId: string): number {
  pendingHostStarts.set(meetingId, (pendingHostStarts.get(meetingId) ?? 0) + 1);
  notify();
  return hostStartGeneration(meetingId);
}

function releaseHostRecordingStart(meetingId: string): void {
  const next = (pendingHostStarts.get(meetingId) ?? 0) - 1;
  if (next > 0) {
    pendingHostStarts.set(meetingId, next);
  } else {
    pendingHostStarts.delete(meetingId);
  }
}

export function completeHostRecordingStart(
  meetingId: string,
  recordingId: string,
  generation?: number
): void {
  if (generation !== undefined && generation !== hostStartGeneration(meetingId)) return;
  releaseHostRecordingStart(meetingId);
  if (recordingId) {
    consentedRecordingIds.set(recordingId, meetingId);
  }
  notify();
}

export function cancelHostRecordingStart(meetingId: string, generation?: number): void {
  if (generation !== undefined && generation !== hostStartGeneration(meetingId)) return;
  releaseHostRecordingStart(meetingId);
  notify();
}

export function isHostRecordingStartPending(meetingId: string): boolean {
  return (pendingHostStarts.get(meetingId) ?? 0) > 0;
}

export function isRecordingUpdateAtLeastAsNew(
  candidate: RecordingOrderingCandidate,
  current: RecordingOrderingCandidate
): boolean {
  const cmpUpdated = compareIsoTimes(candidate.updatedAt, current.updatedAt);
  if (candidate.id !== current.id) {
    const candidateActive = isActiveRecordingStatus(candidate.status);
    const currentActive = isActiveRecordingStatus(current.status);
    // A terminal update for an older recording must never overwrite or hide an active recording.
    if (currentActive && !candidateActive) return false;
    if (!currentActive && candidateActive) return true;
    if (currentActive && candidateActive) {
      const cmpStarted = compareIsoTimes(
        candidate.startedAt ?? candidate.updatedAt,
        current.startedAt ?? current.updatedAt
      );
      if (cmpStarted !== 0) return cmpStarted > 0;
      return cmpUpdated >= 0;
    }
    return cmpUpdated >= 0;
  }
  if (cmpUpdated !== 0) return cmpUpdated > 0;
  return STATUS_RANK[candidate.status] >= STATUS_RANK[current.status];
}

function trackerKey(epoch: number, meetingId: string): string {
  return `${epoch}:${meetingId}`;
}

export function frameToMonotonicEntry(
  frame: MeetingRecordingChangedFrame
): MonotonicRecordingEntry {
  return {
    id: frame.recordingId,
    sessionNumber: frame.sessionNumber,
    status: frame.status,
    startedBy: frame.startedBy,
    startedAt: frame.startedAt,
    endedAt: frame.endedAt,
    endReason: frame.endReason,
    updatedAt: frame.updatedAt,
    ...(frame.isConsentEnforced === undefined ? {} : { isConsentEnforced: frame.isConsentEnforced }),
  };
}

export function toActiveRecordingResponse(
  entry: Pick<
    MonotonicRecordingEntry,
    'id' | 'sessionNumber' | 'status' | 'startedBy' | 'startedAt' | 'updatedAt' | 'isConsentEnforced'
  >
): ActiveRecordingResponse | null {
  if (!isActiveRecordingStatus(entry.status)) return null;
  return {
    id: entry.id,
    sessionNumber: entry.sessionNumber,
    status: entry.status,
    startedBy: entry.startedBy,
    startedAt: entry.startedAt,
    updatedAt: entry.updatedAt,
    isConsentEnforced: entry.isConsentEnforced ?? false,
  };
}

/**
 * What holds of two words about `isConsentEnforced` of one recording. `false` does for the rest of it: a word after it can
 * be an older one, or that of an older program. A word can also leave the value out.
 */
const keptValue = (newer: boolean | undefined, older: boolean | undefined): boolean | undefined =>
  newer === false || older === false ? false : (newer ?? older);

/** `asked`: the word is a fetched meeting's, which counts from when the question left. */
export function recordRecordingChange(
  epoch: number,
  frame: MeetingRecordingChangedFrame,
  asked?: DetailFetchStamp
): boolean {
  const key = trackerKey(epoch, frame.meetingId);
  const candidate: MonotonicRecordingEntry = {
    ...frameToMonotonicEntry(frame),
    receivedAtMs: asked?.atMs ?? Date.now(),
    receivedSeq: asked?.seq ?? nextRecordingClockSeq(),
  };
  const existing = monotonicRecordings.get(key);
  // What an event said after that question about a recording that runs stays, whichever recording it is. One that has
  // ended says something of itself only, which `isEndedSince` answers.
  const isToldSince =
    asked && existing && isActiveRecordingStatus(existing.status) && (existing.receivedSeq ?? 0) >= asked.seq;
  if (asked && (isToldSince || isEndedSince(epoch, frame.meetingId, candidate.id, asked.seq))) return false;
  if (existing?.id === candidate.id) candidate.isConsentEnforced = keptValue(candidate.isConsentEnforced, existing.isConsentEnforced);
  let unexpectedRecorded = false;
  let endedRecorded = false;

  if (!isActiveRecordingStatus(candidate.status)) {
    const endedKey = endedRecordingKey(epoch, frame.meetingId, candidate.id);
    endedRecorded = !endedSeqs.has(endedKey);
    endedSeqs.set(endedKey, candidate.receivedSeq!);
    if (!existing || !isActiveRecordingStatus(existing.status) || existing.id === candidate.id) {
      terminalEventSeqs.set(key, (terminalEventSeqs.get(key) ?? 0) + 1);
    }
    if (formatUnexpectedRecordingEnd(candidate.status, candidate.endReason) !== null) {
      const prevUnexpected = latestUnexpectedEnds.get(key);
      if (!prevUnexpected || isRecordingUpdateAtLeastAsNew(candidate, prevUnexpected)) {
        latestUnexpectedEnds.set(key, candidate);
        unexpectedRecorded = true;
      }
    }
  }

  if (existing && !isRecordingUpdateAtLeastAsNew(candidate, existing)) {
    if (unexpectedRecorded || endedRecorded) notify();
    return false;
  }
  monotonicRecordings.set(key, candidate);
  noteNamed(epoch, frame.meetingId, { id: candidate.id, isConsentEnforced: frame.isConsentEnforced && candidate.isConsentEnforced }, candidate.receivedSeq!);
  notify();
  return true;
}

export function getMonotonicRecording(
  epoch: number,
  meetingId: string
): MonotonicRecordingEntry | null {
  return monotonicRecordings.get(trackerKey(epoch, meetingId)) ?? null;
}

export function getLatestUnexpectedRecordingEnd(
  epoch: number,
  meetingId: string
): MonotonicRecordingEntry | null {
  return latestUnexpectedEnds.get(trackerKey(epoch, meetingId)) ?? null;
}

export function getTerminalRecordingSeq(epoch: number, meetingId: string): number {
  return terminalEventSeqs.get(trackerKey(epoch, meetingId)) ?? 0;
}

function endedRecordingKey(epoch: number, meetingId: string, recordingId: string): string {
  return `${trackerKey(epoch, meetingId)}|${recordingId}`;
}

// True once the server has reported this recording in a non-active state, even if LiveKit still reports isRecording.
export function hasRecordingEnded(epoch: number, meetingId: string, recordingId: string): boolean {
  return endedSeqs.has(endedRecordingKey(epoch, meetingId, recordingId));
}

/** An event said that this recording is over, at `seq` or later. */
export function isEndedSince(epoch: number, meetingId: string, recordingId: string | undefined, seq: number): boolean {
  return (endedSeqs.get(endedRecordingKey(epoch, meetingId, recordingId ?? '')) ?? -1) >= seq;
}

export function markDetailFetchStarted(epoch: number, meetingId: string): void {
  inFlightDetailFetches.set(trackerKey(epoch, meetingId), {
    atMs: Date.now(),
    seq: nextRecordingClockSeq(),
  });
}

/** `asked`: when a fetch outside the query cache left; without it the query's own fetch counts. */
export function markDetailFetchSucceeded(
  epoch: number,
  meetingId: string,
  asked?: DetailFetchStamp,
  active: ActiveRecordingResponse | null = null
): void {
  const key = trackerKey(epoch, meetingId);
  const started = asked ?? inFlightDetailFetches.get(key);
  if (!asked) inFlightDetailFetches.delete(key);
  const namesActive = active !== null;
  lastDetailFetches.set(key, started ? { ...started, fromFetchStart: true, namesActive } : { atMs: Date.now(), seq: nextRecordingClockSeq() });
  if (started && active) {
    const existing = monotonicRecordings.get(key);
    const isFalse = existing?.id === active.id && existing.isConsentEnforced === false;
    noteNamed(epoch, meetingId, isFalse ? { id: active.id } : active, started.seq);
    // Kept as an event about the recording is, so that a later write into the page's copy of the meeting cannot drop it.
    recordRecordingChange(epoch, { ...active, meetingId, recordingId: active.id, endedAt: null, endReason: null }, started);
  }
  // A poll that returns the same detail re-renders nothing, yet its stamp can end a lingering REC.
  notify();
}

export function markDetailSetData(epoch: number, meetingId: string): void {
  lastDetailFetches.set(trackerKey(epoch, meetingId), {
    atMs: Date.now(),
    seq: nextRecordingClockSeq(),
  });
}

export function getDetailFetchedStamp(epoch: number, meetingId: string): DetailFetchStamp | null {
  return lastDetailFetches.get(trackerKey(epoch, meetingId)) ?? null;
}

// Seq is the shared clock (receivedSeq, detail-fetch stamps, the LiveKit rise);
// ms decides only when a seq is missing, mirroring fetchedAfterWs above.
export function isStampAfterRose(
  stampSeq: number | null | undefined,
  stampAtMs: number | null | undefined,
  roseSeq: number | null | undefined,
  roseAtMs: number | null | undefined
): boolean {
  if (stampSeq != null && roseSeq != null) return stampSeq > roseSeq;
  if (stampAtMs != null && roseAtMs != null) return stampAtMs > roseAtMs;
  return false;
}

export function reconcileActiveRecording({
  detailActive,
  detailUpdatedAt,
  detailFetchedAtMs,
  detailFetchedSeq,
  detailFetchedFromFetchStart,
  wsEntry,
  livekitRecording = false,
  livekitStartedAt = null,
  livekitRoseAtMs,
  livekitRoseSeq,
}: ReconcileActiveRecordingInput): EffectiveActiveRecording {
  let mergedActive: ActiveRecordingResponse | null = null;

  if (detailActive && wsEntry) {
    const isNewer = isRecordingUpdateAtLeastAsNew(wsEntry, detailActive);
    mergedActive = isNewer ? toActiveRecordingResponse(wsEntry) : detailActive;
    if (mergedActive && wsEntry.id === detailActive.id) {
      const [newer, older] = isNewer ? [wsEntry, detailActive] : [detailActive, wsEntry];
      mergedActive = { ...mergedActive, isConsentEnforced: keptValue(newer.isConsentEnforced, older.isConsentEnforced) ?? false };
    }
  } else if (detailActive) {
    mergedActive = detailActive;
  } else if (wsEntry && isActiveRecordingStatus(wsEntry.status)) {
    const updatedNewer =
      typeof detailUpdatedAt === 'string' &&
      detailUpdatedAt.length > 0 &&
      compareIsoTimes(detailUpdatedAt, wsEntry.updatedAt) > 0;
    const fetchedAfterWs =
      detailFetchedSeq != null && wsEntry.receivedSeq != null
        ? detailFetchedSeq > wsEntry.receivedSeq
        : detailFetchedAtMs != null && wsEntry.receivedAtMs != null
          ? detailFetchedAtMs > wsEntry.receivedAtMs
          : false;
    mergedActive = updatedNewer || fetchedAfterWs ? null : toActiveRecordingResponse(wsEntry);
  }

  if (mergedActive) {
    return {
      isActive: true,
      recordingId: mergedActive.id,
      status: mergedActive.status,
      startedAt: mergedActive.startedAt,
      activeRecording: mergedActive,
      finishing: false,
    };
  }

  if (livekitRecording) {
    // LiveKit keeps isRecording true until the egress file is written, long after the
    // server reports the recording stopped. The server creates the row before LiveKit
    // can report recording, so a server answer newer than the rise with no active
    // recording is conclusive: suppress the fallback. No rose stamp (the consent
    // callers) keeps today's behaviour.
    // Accepted: a terminal entry before the rise leaves REC on until the next poll (about 5 s); a lost second starting frame in one flag period can hide REC until the next poll.
    const serverSpokeAfterRose =
      (wsEntry != null &&
        !isActiveRecordingStatus(wsEntry.status) &&
        isStampAfterRose(wsEntry.receivedSeq, wsEntry.receivedAtMs, livekitRoseSeq, livekitRoseAtMs)) ||
      (detailActive == null &&
        detailFetchedFromFetchStart === true &&
        isStampAfterRose(detailFetchedSeq, detailFetchedAtMs, livekitRoseSeq, livekitRoseAtMs));
    if (!serverSpokeAfterRose) {
      return {
        isActive: true,
        recordingId: null,
        status: 'recording',
        startedAt: livekitStartedAt ?? null,
        activeRecording: null,
        finishing: false,
      };
    }
    return {
      isActive: false,
      recordingId: null,
      status: null,
      startedAt: null,
      activeRecording: null,
      finishing: true,
    };
  }

  return {
    isActive: false,
    recordingId: null,
    status: null,
    startedAt: null,
    activeRecording: null,
    finishing: false,
  };
}

export function getEffectiveActiveRecording(
  meeting: WithActiveRecording<{ id: string; kind?: string; updatedAt?: string }> | null | undefined,
  epoch: number,
  livekitRecording = false,
  livekitStartedAt: string | null = null,
  detailFetched?: { atMs?: number | null; seq?: number | null; fromFetchStart?: boolean | null } | null,
  livekitRose?: { atMs?: number | null; seq?: number | null } | null
): EffectiveActiveRecording {
  if (!meeting || meeting.kind === 'call') {
    return {
      isActive: false,
      recordingId: null,
      status: null,
      startedAt: null,
      activeRecording: null,
      finishing: false,
    };
  }
  const detailActive = getActiveRecording(meeting);
  const wsEntry = getMonotonicRecording(epoch, meeting.id);
  // The page writes into its copy of the meeting too. Only a fetch says when the server was asked, and so whether a
  // meeting that names no recording is newer than what an event or the join answer named.
  const answered = detailFetched?.fromFetchStart === true ? detailFetched : null;
  // A copy that was not fetched has no such time, and then names no recording that an event has ended.
  const isOver = isOverSinceJoin(epoch, meeting.id, detailActive?.id) || isEndedSince(epoch, meeting.id, detailActive?.id, answered?.seq ?? 0);
  return reconcileActiveRecording({
    detailActive: isOver ? null : detailActive,
    // An event about the meeting's status raises `updatedAt` in the copy, so it is no time of an answer.
    detailUpdatedAt: null,
    detailFetchedAtMs: answered?.atMs ?? null,
    detailFetchedSeq: answered?.seq ?? null,
    detailFetchedFromFetchStart: answered ? true : null,
    wsEntry: isOverSinceJoin(epoch, meeting.id, wsEntry?.id) ? null : wsEntry,
    livekitRecording,
    livekitStartedAt,
    livekitRoseAtMs: livekitRose?.atMs ?? null,
    livekitRoseSeq: livekitRose?.seq ?? null,
  });
}

export function formatUnexpectedRecordingEnd(
  status: RecordingStatus,
  endReason: RecordingEndReason | null
): string | null {
  if (isActiveRecordingStatus(status) || endReason === null) return null;
  switch (endReason) {
    case 'max_duration':
      return 'Recording stopped after reaching the maximum recording duration.';
    case 'max_size':
      return 'Recording stopped after reaching the maximum file size limit.';
    case 'egress_interrupted':
      return 'Recording stopped because the recording service was interrupted.';
    case 'egress_lost':
      return 'Recording stopped unexpectedly because the recorder left the meeting.';
    case 'start_timeout':
      return 'Recording could not start in time and was cancelled.';
    case 'start_failed':
      return 'The recorder could not start, so no recording was saved. Start a new recording to try again.';
    case 'processing_failed':
      return 'Recording stopped, and processing the video file failed.';
    case 'host_stopped':
    case 'meeting_ended':
      return null;
  }
}

export { formatRecordingStartError } from './recordingStartError';
