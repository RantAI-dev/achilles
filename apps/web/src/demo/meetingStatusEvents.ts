// `meeting.status_changed` and the lobby `meeting.roster_changed` of the demo door, sent to every
// participant row (the actor included) after the write, with the same frame shape as the server.
import { publishTo } from './callsEvents';
import type { MeetingRecord } from './meetingsStore';
import type { DemoStore } from './store';

/** `meeting.status_changed` to every participant of the meeting, from the row as it now stands. */
export function publishMeetingStatusChanged(store: DemoStore, meeting: MeetingRecord): void {
  const data = {
    meetingId: meeting.id,
    status: meeting.status,
    startedAt: meeting.startedAtMs !== null ? new Date(meeting.startedAtMs).toISOString() : null,
    endedAt: meeting.endedAt,
    endReason: meeting.endReason,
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
