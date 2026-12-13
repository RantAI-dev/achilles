// The meeting a call owns, as the meetings store keeps it (kind `call`, see meetingsStore.ts).
import type { MeetingParticipantRecord, MeetingRecord } from './meetingsStore';
import type { CallEndReason } from './callsStore';
import { syncRunningSession } from './meetingSessions';
import { publishMeetingStatusChanged } from './meetingStatusEvents';
import type { DemoStore } from './store';
import { randomUuid } from '../lib/randomUuid';

export type CallAdmission = MeetingParticipantRecord['admissionState'];

interface Person {
  orgId: string;
  userId: string;
}

/**
 * The host is the initiator, admitted. Each callee who rings waits as `pending` until they accept.
 * A cross-org call has no org of its own (`orgId` null); `hostOrgId` stays the initiator's org.
 */
export function createCallMeeting(
  store: DemoStore,
  initiator: Person,
  conversationId: string,
  title: string,
  callees: readonly Person[],
  crossOrg: boolean
): MeetingRecord {
  const id = randomUuid();
  const now = store.nowIso();
  const participants: MeetingParticipantRecord[] = [
    {
      id: randomUuid(),
      orgId: initiator.orgId,
      userId: initiator.userId,
      role: 'host',
      admissionState: 'admitted',
      livekitSid: null,
      connectedAtMs: null,
      sessions: new Map(),
    },
    ...callees.map(
      (callee): MeetingParticipantRecord => ({
        id: randomUuid(),
        orgId: callee.orgId,
        userId: callee.userId,
        role: 'participant',
        admissionState: 'pending',
        livekitSid: null,
        connectedAtMs: null,
        sessions: new Map(),
      })
    ),
  ];
  const meeting: MeetingRecord = {
    id,
    orgId: crossOrg ? null : initiator.orgId,
    hostOrgId: initiator.orgId,
    kind: 'call',
    status: 'idle',
    title,
    hostId: initiator.userId,
    calendarEventId: null,
    conversationId,
    isLobbyEnabled: false,
    isLocked: false,
    isChatEnabled: true,
    livekitRoomName: `m_${id}`,
    reapEpoch: 0,
    sessionNumber: 0,
    sessionOpenedAtMs: null,
    startedAtMs: null,
    emptySinceMs: null,
    cancelledAtMs: null,
    endedAt: null,
    endReason: null,
    createdAt: now,
    createdOrder: store.meetings.nextOrder(),
    updatedAt: now,
    participants,
  };
  store.meetings.meetings.set(id, meeting);
  syncRunningSession(meeting);
  publishMeetingStatusChanged(store, meeting);
  return meeting;
}

/** Sets a person's admission on the call's meeting. A person with no row gets one only when admitted. */
export function setCallAdmission(
  store: DemoStore,
  meetingId: string,
  person: Person,
  admission: CallAdmission
): void {
  const meeting = store.meetings.meetings.get(meetingId);
  if (!meeting) return;
  const row = store.meetings.findParticipantOf(meeting, person.orgId, person.userId);
  if (row) {
    row.admissionState = admission;
  } else if (admission === 'admitted') {
    meeting.participants.push({
      id: randomUuid(),
      orgId: person.orgId,
      userId: person.userId,
      role: 'participant',
      admissionState: 'admitted',
      livekitSid: null,
      connectedAtMs: null,
      sessions: new Map(),
    });
  }
  syncRunningSession(meeting);
  meeting.updatedAt = store.nowIso();
  store.meetings.emitRosterChange(meetingId);
}

/** A removed member loses the meeting: the server deletes their tuples, so the meeting reads as not found. */
export function removeCallAccess(store: DemoStore, meetingId: string, person: Person): void {
  const meeting = store.meetings.meetings.get(meetingId);
  if (!meeting) return;
  meeting.participants = meeting.participants.filter((p) => !(p.orgId === person.orgId && p.userId === person.userId));
  syncRunningSession(meeting);
  meeting.updatedAt = store.nowIso();
  store.meetings.emitRosterChange(meetingId);
}

/** The meeting's end reason for a call end: only a reaper-style end keeps its own name. */
export function callMeetingEndReason(reason: CallEndReason): 'empty' | 'max_duration' | 'host_ended' {
  if (reason === 'empty' || reason === 'max_duration') return reason;
  return 'host_ended';
}
