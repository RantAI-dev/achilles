import type { ScheduleEvent } from './useHomeSchedule';

/**
 * The Home header's meeting count for today: the caller's non-cancelled events today, plus the
 * meeting that is live now (the same one the Home live widget shows, from the meetings list that
 * `meeting.status_changed` frames keep fresh) when no counted event already carries it. A
 * scheduled meeting that has gone live is counted once, not twice, and an instant meeting with
 * no calendar event today still counts, so the header never says "No meetings today" mid-call.
 */
export function homeMeetingsTodayCount(
  today: readonly ScheduleEvent[],
  liveMeeting: { id: string } | null | undefined
): number {
  const scheduled = today.filter((e) => !e.cancelledAt);
  const carriesLive = liveMeeting != null && scheduled.some((e) => e.meetingId === liveMeeting.id);
  return scheduled.length + (liveMeeting && !carriesLive ? 1 : 0);
}
