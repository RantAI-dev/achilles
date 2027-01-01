import type {
  MeetingRecordingResponse,
  RecordingEndReason,
  RecordingStatus,
} from '../../../api/clients/meetingRecordings';
import { asRecord } from '../../../lib/frameRecord';

export interface MeetingRecordingChangedFrame {
  meetingId: string;
  recordingId: string;
  sessionNumber: number;
  status: RecordingStatus;
  /** Absent when the frame does not say, so the listed row keeps what it has. */
  isDeletable?: boolean;
  /** Absent when the source does not say, so the tracked recording keeps what it has. */
  isConsentEnforced?: boolean;
  isOptIn?: boolean;
  startedBy: string | null;
  startedAt: string;
  endedAt: string | null;
  endReason: RecordingEndReason | null;
  updatedAt: string;
}

export interface MeetingRecordingReadyFrame {
  meetingId: string;
  recording: MeetingRecordingResponse;
}

const RECORDING_STATUSES = new Set<string>([
  'starting',
  'recording',
  'stopping',
  'processing',
  'ready',
  'failed',
]);

const RECORDING_END_REASONS = new Set<string>([
  'host_stopped',
  'meeting_ended',
  'max_duration',
  'max_size',
  'egress_interrupted',
  'egress_lost',
  'start_timeout',
  'start_failed',
  'processing_failed',
]);

function stringOrNull(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' ? value : undefined;
}

function numberOrNull(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function parseMeetingRecordingChangedFrame(
  frame: unknown
): MeetingRecordingChangedFrame | null {
  const obj = asRecord(frame);
  if (!obj || obj.type !== 'event') return null;
  const event = asRecord(obj.event);
  if (!event || event.type !== 'meeting.recording_changed') return null;
  const data = asRecord(event.data);
  if (!data) return null;

  const meetingId = nonEmptyString(data.meetingId);
  const recordingId = nonEmptyString(data.recordingId);
  const startedAt = nonEmptyString(data.startedAt);
  const updatedAt = nonEmptyString(data.updatedAt);
  if (!meetingId || !recordingId || !startedAt || !updatedAt) return null;

  if (typeof data.sessionNumber !== 'number' || !Number.isInteger(data.sessionNumber)) return null;
  if (typeof data.status !== 'string' || !RECORDING_STATUSES.has(data.status)) return null;

  const startedBy = stringOrNull(data.startedBy);
  const endedAt = stringOrNull(data.endedAt);
  const endReason = stringOrNull(data.endReason);
  if (startedBy === undefined || endedAt === undefined || endReason === undefined) return null;
  if (endReason !== null && !RECORDING_END_REASONS.has(endReason)) return null;

  return {
    meetingId,
    recordingId,
    sessionNumber: data.sessionNumber,
    status: data.status as RecordingStatus,
    ...(typeof data.isDeletable === 'boolean' ? { isDeletable: data.isDeletable } : {}),
    ...(typeof data.isConsentEnforced === 'boolean' ? { isConsentEnforced: data.isConsentEnforced } : {}),
    ...(typeof data.isOptIn === 'boolean' ? { isOptIn: data.isOptIn } : {}),
    startedBy,
    startedAt,
    endedAt,
    endReason: endReason as RecordingEndReason | null,
    updatedAt,
  };
}

export interface MeetingRecordingDeletedFrame {
  meetingId: string;
  recordingId: string;
}

export function parseMeetingRecordingDeletedFrame(
  frame: unknown
): MeetingRecordingDeletedFrame | null {
  const obj = asRecord(frame);
  if (!obj || obj.type !== 'event') return null;
  const event = asRecord(obj.event);
  if (!event || event.type !== 'meeting.recording_deleted') return null;
  const data = asRecord(event.data);
  if (!data) return null;

  const meetingId = nonEmptyString(data.meetingId);
  const recordingId = nonEmptyString(data.recordingId);
  if (!meetingId || !recordingId) return null;
  return { meetingId, recordingId };
}

type NewerRecordingFields = Pick<
  MeetingRecordingResponse,
  'isDeletable' | 'isDelayed' | 'expectedReadyAt' | 'hasMissingPeople' | 'hasMissingPictures'
>;

/** A `meeting.recording_ready` frame with every field it carries checked. The newer ones may be absent. */
function readRecordingReadyFrame(frame: unknown): {
  meetingId: string;
  recording: Omit<MeetingRecordingResponse, keyof NewerRecordingFields>;
  newer: Partial<NewerRecordingFields>;
} | null {
  const obj = asRecord(frame);
  if (!obj || obj.type !== 'event') return null;
  const event = asRecord(obj.event);
  if (!event || event.type !== 'meeting.recording_ready') return null;
  const data = asRecord(event.data);
  if (!data) return null;

  const meetingId = nonEmptyString(data.meetingId);
  const rec = asRecord(data.recording);
  if (!meetingId || !rec) return null;

  const id = nonEmptyString(rec.id);
  const recMeetingId = nonEmptyString(rec.meetingId);
  const startedAt = nonEmptyString(rec.startedAt);
  const createdAt = nonEmptyString(rec.createdAt);
  const updatedAt = nonEmptyString(rec.updatedAt);
  const contentType = nonEmptyString(rec.contentType);
  if (!id || !recMeetingId || !startedAt || !createdAt || !updatedAt || !contentType) return null;

  if (typeof rec.sessionNumber !== 'number' || !Number.isInteger(rec.sessionNumber)) return null;
  if (typeof rec.status !== 'string' || !RECORDING_STATUSES.has(rec.status)) return null;

  const startedBy = stringOrNull(rec.startedBy);
  const endedAt = stringOrNull(rec.endedAt);
  const endReason = stringOrNull(rec.endReason);
  const durationSeconds = numberOrNull(rec.durationSeconds);
  const sizeBytes = numberOrNull(rec.sizeBytes);
  if (
    startedBy === undefined ||
    endedAt === undefined ||
    endReason === undefined ||
    durationSeconds === undefined ||
    sizeBytes === undefined
  ) {
    return null;
  }
  if (endReason !== null && !RECORDING_END_REASONS.has(endReason)) return null;

  const newer: Partial<NewerRecordingFields> = {};
  for (const field of ['isDeletable', 'isDelayed', 'hasMissingPeople', 'hasMissingPictures'] as const) {
    const value = rec[field];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') return null;
    newer[field] = value;
  }
  if (rec.expectedReadyAt !== undefined) {
    const expectedReadyAt = stringOrNull(rec.expectedReadyAt);
    if (expectedReadyAt === undefined) return null;
    newer.expectedReadyAt = expectedReadyAt;
  }

  return {
    meetingId,
    recording: {
      id,
      meetingId: recMeetingId,
      sessionNumber: rec.sessionNumber,
      status: rec.status as RecordingStatus,
      startedBy,
      startedAt,
      endedAt,
      endReason: endReason as RecordingEndReason | null,
      durationSeconds,
      sizeBytes,
      contentType,
      createdAt,
      updatedAt,
    },
    newer,
  };
}

export function parseMeetingRecordingReadyFrame(
  frame: unknown
): MeetingRecordingReadyFrame | null {
  const read = readRecordingReadyFrame(frame);
  if (!read) return null;
  const { isDeletable, isDelayed, expectedReadyAt, hasMissingPeople, hasMissingPictures } = read.newer;
  if (
    isDeletable === undefined ||
    isDelayed === undefined ||
    expectedReadyAt === undefined ||
    hasMissingPeople === undefined ||
    hasMissingPictures === undefined
  ) {
    return null;
  }
  return {
    meetingId: read.meetingId,
    recording: {
      ...read.recording,
      isDeletable,
      isDelayed,
      expectedReadyAt,
      hasMissingPeople,
      hasMissingPictures,
    },
  };
}

/**
 * A `meeting.recording_ready` frame from a server older than this build: valid, but without some of
 * the newer fields. It names the meeting only, so the list is asked again and nothing is made up.
 */
export function parseOlderRecordingReadyFrame(frame: unknown): { meetingId: string } | null {
  const read = readRecordingReadyFrame(frame);
  if (!read || Object.keys(read.newer).length === 5) return null;
  return { meetingId: read.meetingId };
}
