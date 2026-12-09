import type { MeetingResponse } from '../../../api/clients/meetings';

/**
 * Rooms & Schedule lists instant and scheduled meetings only. A DM or group call also runs on a
 * meeting (kind `call`), but its record is the system message in the conversation
 * (docs/calendar-meetings.md "Calls"), so it stays out of this list. Opening one by id still works.
 */
export function isListedMeeting(meeting: Pick<MeetingResponse, 'kind'>): boolean {
  return meeting.kind !== 'call';
}
