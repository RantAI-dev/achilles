import type { MeetingParticipantRecord, MeetingRecord } from './meetingsStore';
import type { DemoStore } from './store';

/**
 * Brings the running session in line with the meeting and its participant rows
 * (`crates/achilles-meetings/src/sessions.rs`). Idempotent.
 */
export function syncRunningSession(meeting: MeetingRecord): void {
  if (meeting.status === 'live' && meeting.sessionOpenedAtMs !== meeting.startedAtMs) {
    meeting.sessionNumber += 1;
    meeting.sessionOpenedAtMs = meeting.startedAtMs;
  }

  if (meeting.status !== 'live' || meeting.kind === 'call') {
    return;
  }

  const sessionNumber = meeting.sessionNumber;
  for (const p of meeting.participants) {
    if (p.admissionState === 'admitted') {
      if (!p.sessions.has(sessionNumber)) {
        p.sessions.set(sessionNumber, p.connectedAtMs);
      }
    } else if (p.admissionState === 'rejected') {
      p.sessions.delete(sessionNumber);
    } else {
      // Pending or waiting participants who never connected in this session lose its record.
      if (p.sessions.get(sessionNumber) === null && p.connectedAtMs === null) {
        p.sessions.delete(sessionNumber);
      }
    }

    if (p.sessions.has(sessionNumber) && p.sessions.get(sessionNumber) === null && p.connectedAtMs !== null) {
      p.sessions.set(sessionNumber, p.connectedAtMs);
    }
  }
}

/**
 * Whether `participant` may read `sessionNumber` of `meeting` now, shared by message listing
 * and `meeting.message_created` frame delivery (`crates/achilles-meetings/src/session_access.rs`).
 */
export function canReadMeetingSession(
  store: DemoStore,
  meeting: MeetingRecord,
  participant: MeetingParticipantRecord,
  sessionNumber: number
): boolean {
  if (meeting.kind === 'call') return false;
  if (meeting.orgId !== null && participant.orgId !== meeting.orgId) return false;
  if (participant.admissionState === 'rejected') return false;

  const user = store.users.get(participant.userId);
  const membership = store.findMembership(participant.orgId, participant.userId);
  if (!user || !membership || user.status !== 'active' || membership.deactivatedAt !== null) {
    return false;
  }

  if (participant.role === 'host') return true;
  return participant.sessions.has(sessionNumber);
}
