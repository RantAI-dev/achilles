// The `meeting.roster_changed` socket frame (plan W3-30, "Realtime"). The server sends it to every seated
// participant but the actor after an add, so open meeting pages refresh their roster.

export interface MeetingRosterFrame {
  meetingId: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Returns the meeting a roster frame names, or `null` for any other frame. */
export function parseMeetingRosterFrame(frame: unknown): MeetingRosterFrame | null {
  const obj = asRecord(frame);
  if (!obj || obj.type !== 'event') return null;
  const event = asRecord(obj.event);
  if (!event || event.type !== 'meeting.roster_changed') return null;
  const data = asRecord(event.data);
  if (!data || typeof data.meetingId !== 'string' || data.meetingId.length === 0) return null;
  return { meetingId: data.meetingId };
}
