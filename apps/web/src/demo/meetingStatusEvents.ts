// `meeting.status_changed`, `meeting.roster_changed`, `meeting.settings_changed`, and
// `meeting.message_created` frames of the demo door, with the same frame shape and audience rules
// as the server.
import type { components } from '../api/schema.gen';

type MeetingRecordingResponse = components['schemas']['MeetingRecordingResponse'];
import { randomUuid } from '../lib/randomUuid';
import { publishTo } from './callsEvents';
import { canReadMeetingSession } from './meetingSessions';
import type {
  EndReason,
  MeetingMessageRecord,
  MeetingRecord,
  MeetingRecordingRecord,
} from './meetingsStore';
import type { DemoStore } from './store';

/**
 * The end reason a read answers. The stored record keeps `host_ended` for a meeting that a
 * whole-event cancel ended before it ever ran, so reads answer `event_cancelled` for it
 * instead; a meeting live at the cancel keeps its `startedAtMs`, so it keeps its own reason.
 */
export function derivedEndReason(meeting: MeetingRecord): EndReason | null {
  if (meeting.status === 'ended' && meeting.cancelledAtMs !== null && meeting.startedAtMs === null) {
    return 'event_cancelled';
  }
  return meeting.endReason;
}

/** `meeting.status_changed` to every participant of the meeting, from the row as it now stands. */
export function publishMeetingStatusChanged(store: DemoStore, meeting: MeetingRecord): void {
  const data = {
    meetingId: meeting.id,
    status: meeting.status,
    startedAt: meeting.startedAtMs !== null ? new Date(meeting.startedAtMs).toISOString() : null,
    endedAt: meeting.endedAt,
    endReason: derivedEndReason(meeting),
    updatedAt: meeting.updatedAt,
  };
  for (const p of meeting.participants) {
    publishTo(store, p.orgId, p.userId, 'meeting.status_changed', data);
  }
}

/** `meeting.roster_changed` to every participant, actor included (admit, deny, knock, lobby toggle). */
export function publishMeetingRosterChangedToAll(store: DemoStore, meeting: MeetingRecord): void {
  for (const p of meeting.participants) {
    publishTo(store, p.orgId, p.userId, 'meeting.roster_changed', { meetingId: meeting.id });
  }
}

/** `meeting.settings_changed` to every participant row, host included, in every admission state. */
export function publishMeetingSettingsChanged(store: DemoStore, meeting: MeetingRecord): void {
  const data = {
    meetingId: meeting.id,
    isChatEnabled: meeting.isChatEnabled,
  };
  for (const p of meeting.participants) {
    publishTo(store, p.orgId, p.userId, 'meeting.settings_changed', data);
  }
}

/** The demo has no compose step, so only a finished recording may be deleted. */
export function isRecordingDeletable(status: MeetingRecordingRecord['status']): boolean {
  return status === 'ready' || status === 'failed';
}

/** The wire shape of one recording row; internal demo fields never leave the store. */
export function toMeetingRecordingResponse(recording: MeetingRecordingRecord): MeetingRecordingResponse {
  return {
    id: recording.id,
    meetingId: recording.meetingId,
    sessionNumber: recording.sessionNumber,
    status: recording.status,
    startedBy: recording.startedBy,
    startedAt: recording.startedAt,
    endedAt: recording.endedAt,
    endReason: recording.endReason,
    durationSeconds: recording.durationSeconds,
    sizeBytes: recording.sizeBytes,
    contentType: recording.contentType,
    isDeletable: isRecordingDeletable(recording.status),
    isDelayed: false,
    expectedReadyAt: null,
    hasMissingPeople: false,
    hasMissingPictures: false,
    createdAt: recording.createdAt,
    updatedAt: recording.updatedAt,
  };
}

/**
 * `meeting.recording_changed` to every participant except a rejected one: the lobby still gets
 * it, so a person waiting for admission sees the consent notice before they are let in.
 */
export function publishMeetingRecordingChanged(
  store: DemoStore,
  meeting: MeetingRecord,
  recording: MeetingRecordingRecord
): void {
  const data = {
    meetingId: meeting.id,
    recordingId: recording.id,
    sessionNumber: recording.sessionNumber,
    status: recording.status,
    isDeletable: isRecordingDeletable(recording.status),
    startedBy: recording.startedBy,
    startedAt: recording.startedAt,
    endedAt: recording.endedAt,
    endReason: recording.endReason,
    updatedAt: recording.updatedAt,
    isConsentEnforced: false,
    isOptIn: true,
  };
  for (const p of meeting.participants) {
    if (p.admissionState === 'rejected') continue;
    publishTo(store, p.orgId, p.userId, 'meeting.recording_changed', data);
  }
}

/** `meeting.recording_ready` only to participants who may read the recording's session now. */
export function publishMeetingRecordingReady(
  store: DemoStore,
  meeting: MeetingRecord,
  recording: MeetingRecordingRecord
): void {
  const eventId = randomUuid();
  const occurredAt = store.nowIso();
  const data = { meetingId: meeting.id, recording: toMeetingRecordingResponse(recording) };
  for (const p of meeting.participants) {
    if (!canReadMeetingSession(store, meeting, p, recording.sessionNumber)) continue;
    store.eventBus.publishToUser(p.orgId, p.userId, {
      id: eventId,
      type: 'meeting.recording_ready',
      occurredAt,
      tenantId: p.orgId,
      data,
    });
  }
}

/**
 * `meeting.recording_deleted` only to participants who may read the recording's session now, the
 * same audience as `meeting.recording_ready`. The frame carries the two ids and no recording body.
 */
export function publishMeetingRecordingDeleted(
  store: DemoStore,
  meeting: MeetingRecord,
  recording: MeetingRecordingRecord
): void {
  const eventId = randomUuid();
  const occurredAt = store.nowIso();
  const data = { meetingId: meeting.id, recordingId: recording.id };
  for (const p of meeting.participants) {
    if (!canReadMeetingSession(store, meeting, p, recording.sessionNumber)) continue;
    store.eventBus.publishToUser(p.orgId, p.userId, {
      id: eventId,
      type: 'meeting.recording_deleted',
      occurredAt,
      tenantId: p.orgId,
      data,
    });
  }
}

/** `meeting.message_created` to every participant who may read `message.sessionNumber` at delivery. */
export function publishMeetingMessageCreated(
  store: DemoStore,
  meeting: MeetingRecord,
  message: MeetingMessageRecord
): void {
  const eventId = randomUuid();
  const occurredAt = store.nowIso();
  const data = { meetingId: meeting.id, message };
  for (const p of meeting.participants) {
    if (!canReadMeetingSession(store, meeting, p, message.sessionNumber)) continue;
    store.eventBus.publishToUser(p.orgId, p.userId, {
      id: eventId,
      type: 'meeting.message_created',
      occurredAt,
      tenantId: p.orgId,
      data,
    });
  }
}
