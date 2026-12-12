// `meeting.status_changed` and the lobby `meeting.roster_changed` of the demo door, sent to every
// participant row (the actor included) after the write, with the same frame shape as the server.
import { publishTo } from './callsEvents';
import type { EndReason, MeetingRecord } from './meetingsStore';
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
