// Whether a validated series edit changes anything: the no-op match for a series patch and the
// attendee set helpers it compares with.
import { type CalendarEventRecord } from '../calendarStore';
import type { ValidatedEventData } from './calendarEventsValidate';

/** The non-organizer attendee user ids of a record, as a set. */
export const nonOrganizerAttendeeIds = (ev: CalendarEventRecord): Set<string> =>
  new Set(ev.attendees.filter((a) => a.userId !== ev.organizerId).map((a) => a.userId));

export const sameIds = (a: Set<string>, b: Set<string>): boolean => a.size === b.size && [...b].every((id) => a.has(id));

/** Whether nothing changed against `base`: a no-op edit returns the existing view with no audit row. */
export function validatedMatches(base: CalendarEventRecord, v: ValidatedEventData): boolean {
  const attendees = nonOrganizerAttendeeIds(base);
  // The server's validation drops the organizer from the request's attendeeIds, so both sides
  // compare non-organizer sets: re-sending the organizer must not count as a change.
  const next = new Set(v.attendeeIds.filter((id) => id !== base.organizerId));
  return (
    base.reminderMinutes === v.reminderMinutes &&
    base.title === v.title &&
    base.layer === v.layer &&
    base.teamId === v.teamId &&
    base.kind === v.kind &&
    base.showAs === v.showAs &&
    base.visibility === v.visibility &&
    base.description === v.description &&
    base.location === v.location &&
    base.color === v.color &&
    base.roomId === v.roomId &&
    base.agendaDocId === v.agendaDocId &&
    JSON.stringify(base.conference) === JSON.stringify(v.conference) &&
    base.isAllDay === v.isAllDay &&
    base.startLocal === v.startLocal &&
    base.timeZone === v.timeZone &&
    base.durationMinutes === v.durationMinutes &&
    base.startOn === v.startOn &&
    base.endOn === v.endOn &&
    sameIds(attendees, next)
  );
}
