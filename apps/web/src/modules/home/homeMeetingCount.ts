import type { ScheduleEvent } from './useHomeSchedule';

/**
 * The Home header's meeting count for today: the caller's non-cancelled events today, plus every
 * live meeting (from the meetings list that `meeting.status_changed` frames keep fresh) that no
 * counted event already carries. A scheduled meeting that has gone live is counted once, not
 * twice, and an instant meeting with no calendar event today still counts, so the header never
 * says "No meetings today" mid-call.
 */
export function homeMeetingsTodayCount(
  today: readonly ScheduleEvent[],
  liveMeetings: readonly { id: string }[] | null | undefined
): number {
  const scheduled = today.filter((e) => !e.cancelledAt);
  const carried = new Set(scheduled.map((e) => e.meetingId).filter((id) => id !== null));
  const extra = new Set((liveMeetings ?? []).map((m) => m.id).filter((id) => !carried.has(id)));
  return scheduled.length + extra.size;
}
