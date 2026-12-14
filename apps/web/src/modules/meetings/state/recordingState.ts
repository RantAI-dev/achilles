import {
  getActiveRecording,
  type ActiveRecordingResponse,
  type RecordingEndReason,
  type RecordingStatus,
  type WithActiveRecording,
} from '../../../api/recordingContractStandIn';
import { registerStoreReset } from '../../../store/resetRegistry';
import type { MeetingRecordingChangedFrame } from './recordingFrame';

export interface MonotonicRecordingEntry {
  id: string;
  sessionNumber: number;
  status: RecordingStatus;
  startedBy: string | null;
  startedAt: string;
  endedAt: string | null;
  endReason: RecordingEndReason | null;
  updatedAt: string;
}

export interface RecordingOrderingCandidate {
  id: string;
  status: RecordingStatus;
  updatedAt: string;
}

export interface ReconcileActiveRecordingInput {
  detailActive: ActiveRecordingResponse | null | undefined;
  detailUpdatedAt?: string | null;
  wsEntry: MonotonicRecordingEntry | null | undefined;
  livekitRecording?: boolean;
  livekitStartedAt?: string | null;
}

export interface EffectiveActiveRecording {
  isActive: boolean;
  recordingId: string | null;
  status: 'starting' | 'recording' | 'stopping' | null;
  startedAt: string | null;
  activeRecording: ActiveRecordingResponse | null;
}

const STATUS_RANK: Record<RecordingStatus, number> = {
  starting: 1,
  recording: 2,
  stopping: 3,
  processing: 4,
  ready: 5,
  failed: 5,
};

function isActiveStatus(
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

const consentedRecordingIds = new Set<string>();
const pendingHostStarts = new Map<string, number>();
const monotonicRecordings = new Map<string, MonotonicRecordingEntry>();
const listeners = new Set<() => void>();
let stateVersion = 0;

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

export function markRecordingConsented(recordingId: string): void {
  if (!recordingId || consentedRecordingIds.has(recordingId)) return;
  consentedRecordingIds.add(recordingId);
  notify();
}

export function resetRecordingConsent(): void {
  consentedRecordingIds.clear();
  pendingHostStarts.clear();
  monotonicRecordings.clear();
  notify();
}

registerStoreReset(resetRecordingConsent);

export function beginHostRecordingStart(meetingId: string): void {
  pendingHostStarts.set(meetingId, (pendingHostStarts.get(meetingId) ?? 0) + 1);
  notify();
}

function releaseHostRecordingStart(meetingId: string): void {
  const next = (pendingHostStarts.get(meetingId) ?? 0) - 1;
  if (next > 0) {
    pendingHostStarts.set(meetingId, next);
  } else {
    pendingHostStarts.delete(meetingId);
  }
}

export function completeHostRecordingStart(meetingId: string, recordingId: string): void {
  releaseHostRecordingStart(meetingId);
  if (recordingId) {
    consentedRecordingIds.add(recordingId);
  }
  notify();
}

export function cancelHostRecordingStart(meetingId: string): void {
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
  const cmp = compareIsoTimes(candidate.updatedAt, current.updatedAt);
  if (candidate.id !== current.id) {
    // Never let a terminal event for an older recording hide a newer active recording.
    if (isActiveStatus(current.status) && !isActiveStatus(candidate.status)) {
      return cmp > 0;
    }
    if (!isActiveStatus(current.status) && isActiveStatus(candidate.status) && cmp === 0) {
      return true;
    }
    return cmp >= 0;
  }
  if (cmp !== 0) return cmp > 0;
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
  };
}

export function toActiveRecordingResponse(
  entry: Pick<
    MonotonicRecordingEntry,
    'id' | 'sessionNumber' | 'status' | 'startedBy' | 'startedAt' | 'updatedAt'
  >
): ActiveRecordingResponse | null {
  if (!isActiveStatus(entry.status)) return null;
  return {
    id: entry.id,
    sessionNumber: entry.sessionNumber,
    status: entry.status,
    startedBy: entry.startedBy,
    startedAt: entry.startedAt,
    updatedAt: entry.updatedAt,
  };
}

export function recordRecordingChange(
  epoch: number,
  frame: MeetingRecordingChangedFrame
): boolean {
  const key = trackerKey(epoch, frame.meetingId);
  const candidate = frameToMonotonicEntry(frame);
  const existing = monotonicRecordings.get(key);
  if (existing && !isRecordingUpdateAtLeastAsNew(candidate, existing)) {
    return false;
  }
  monotonicRecordings.set(key, candidate);
  notify();
  return true;
}

export function getMonotonicRecording(
  epoch: number,
  meetingId: string
): MonotonicRecordingEntry | null {
  return monotonicRecordings.get(trackerKey(epoch, meetingId)) ?? null;
}

export function reconcileActiveRecording({
  detailActive,
  detailUpdatedAt,
  wsEntry,
  livekitRecording = false,
  livekitStartedAt = null,
}: ReconcileActiveRecordingInput): EffectiveActiveRecording {
  let mergedActive: ActiveRecordingResponse | null = null;

  if (detailActive && wsEntry) {
    if (isRecordingUpdateAtLeastAsNew(wsEntry, detailActive)) {
      mergedActive = toActiveRecordingResponse(wsEntry);
    } else {
      mergedActive = detailActive;
    }
  } else if (detailActive) {
    mergedActive = detailActive;
  } else if (wsEntry && isActiveStatus(wsEntry.status)) {
    const detailNewerThanWs =
      typeof detailUpdatedAt === 'string' &&
      detailUpdatedAt.length > 0 &&
      compareIsoTimes(detailUpdatedAt, wsEntry.updatedAt) > 0;
    mergedActive = detailNewerThanWs ? null : toActiveRecordingResponse(wsEntry);
  }

  if (mergedActive) {
    return {
      isActive: true,
      recordingId: mergedActive.id,
      status: mergedActive.status,
      startedAt: mergedActive.startedAt,
      activeRecording: mergedActive,
    };
  }

  if (livekitRecording) {
    return {
      isActive: true,
      recordingId: null,
      status: 'recording',
      startedAt: livekitStartedAt ?? null,
      activeRecording: null,
    };
  }

  return {
    isActive: false,
    recordingId: null,
    status: null,
    startedAt: null,
    activeRecording: null,
  };
}

export function getEffectiveActiveRecording(
  meeting: WithActiveRecording<{ id: string; kind?: string; updatedAt?: string }> | null | undefined,
  epoch: number,
  livekitRecording = false,
  livekitStartedAt: string | null = null
): EffectiveActiveRecording {
  if (!meeting || meeting.kind === 'call') {
    return {
      isActive: false,
      recordingId: null,
      status: null,
      startedAt: null,
      activeRecording: null,
    };
  }
  return reconcileActiveRecording({
    detailActive: getActiveRecording(meeting),
    detailUpdatedAt: meeting.updatedAt ?? null,
    wsEntry: getMonotonicRecording(epoch, meeting.id),
    livekitRecording,
    livekitStartedAt,
  });
}

export function formatUnexpectedRecordingEnd(
  status: RecordingStatus,
  endReason: RecordingEndReason | null
): string | null {
  if (isActiveStatus(status) || endReason === null) return null;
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
    case 'processing_failed':
      return 'Recording stopped, and processing the video file failed.';
    case 'host_stopped':
    case 'meeting_ended':
      return null;
  }
}
