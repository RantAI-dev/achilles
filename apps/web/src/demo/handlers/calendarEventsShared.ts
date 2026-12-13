// What the event handlers share: the PATCH merge, writing a validated body onto a record, and the RRULE
// field for create and edit (docs/calendar-meetings.md "Calendar").
import { canonicalRule, expandRule, parseRule, type Rule, type SeriesStart } from '../../lib/rrule';
import { adjustRuleUntil } from '../../lib/rrule/until';
import { type CalendarEventRecord, type EventAttendeeRecord, isActiveOrgMember, isUserInTeam, newCalendarId } from '../calendarStore';
import { findHoldConflicts, type RoomHold } from '../calendarHolds';
import { errorResponse, fieldError, type FieldError } from '../http';
import type { RequestContext } from './auth';
import { type RawEventInput, validateEventInput, type ValidatedEventData } from './calendarEventsValidate';

const RULE_MESSAGES: Record<string, string> = {
  invalid_format: 'Use RFC 5545 rule syntax with FREQ, INTERVAL, BYDAY, BYMONTHDAY, COUNT or UNTIL.',
  unsupported: 'Use FREQ=DAILY, WEEKLY, MONTHLY or YEARLY with the supported keys only.',
  start_not_in_rule: 'The start must be the first occurrence of the rule.',
  out_of_range: 'A rule value is outside its allowed range.',
  room_series_unbounded: 'A series with a room needs COUNT or UNTIL.',
  overlapping_occurrences: 'Occurrences of a series with a room must not overlap.',
};

/** The body a PATCH merges over the record it edits, in the shape validateEventInput reads. */
export function patchInput(event: CalendarEventRecord, obj: Record<string, unknown>): RawEventInput {
  const nextLayerRaw = 'layer' in obj ? obj.layer : event.layer;
  const leavingTeam = event.layer === 'team' && nextLayerRaw !== 'team';
  const nextKindRaw = 'kind' in obj ? obj.kind : event.kind;
  let mergedShowAs = 'showAs' in obj ? obj.showAs : event.showAs;
  if (!('showAs' in obj) && nextKindRaw !== event.kind) {
    mergedShowAs = nextKindRaw === 'ooo' ? 'ooo' : 'busy';
  }

  const mergedIsAllDay = 'isAllDay' in obj ? obj.isAllDay : event.isAllDay;
  const existingAttendees = event.attendees.filter((a) => a.userId !== event.organizerId).map((a) => a.userId);

  return {
    title: 'title' in obj ? obj.title : event.title,
    layer: nextLayerRaw,
    teamId: 'teamId' in obj ? obj.teamId : leavingTeam ? null : event.teamId,
    kind: nextKindRaw,
    showAs: mergedShowAs,
    visibility: 'visibility' in obj ? obj.visibility : event.visibility,
    description: 'description' in obj ? obj.description : event.description,
    location: 'location' in obj ? obj.location : event.location,
    color: 'color' in obj ? obj.color : event.color,
    roomId: 'roomId' in obj ? obj.roomId : event.roomId,
    conference: 'conference' in obj ? obj.conference : event.conference,
    // Out-of-office never reminds, so a PATCH that turns an event into one clears the reminder.
    reminderMinutes:
      'reminderMinutes' in obj ? obj.reminderMinutes : nextKindRaw === 'ooo' ? null : event.reminderMinutes,
    agendaDocId: 'agendaDocId' in obj ? obj.agendaDocId : event.agendaDocId,
    attendeeIds: 'attendeeIds' in obj ? obj.attendeeIds : existingAttendees,
    isAllDay: mergedIsAllDay,
    startLocal: 'startLocal' in obj ? obj.startLocal : mergedIsAllDay ? null : event.startLocal,
    timeZone: 'timeZone' in obj ? obj.timeZone : mergedIsAllDay ? null : event.timeZone,
    durationMinutes: 'durationMinutes' in obj ? obj.durationMinutes : mergedIsAllDay ? null : event.durationMinutes,
    startOn: 'startOn' in obj ? obj.startOn : mergedIsAllDay ? event.startOn : null,
    endOn: 'endOn' in obj ? obj.endOn : mergedIsAllDay ? event.endOn : null,
  };
}

/** Writes a validated body onto `rec`. Attendees keep the rsvp they had; new ones need action. */
export function applyValidated(rec: CalendarEventRecord, v: ValidatedEventData, now: string): void {
  if (rec.roomId !== v.roomId || rec.startAtMs !== v.startAtMs || rec.endAtMs !== v.endAtMs) {
    rec.slotSeq = newCalendarId();
  }
  const existingByUser = new Map(rec.attendees.map((a) => [a.userId, a]));
  const attendees: EventAttendeeRecord[] = [{ userId: rec.organizerId, rsvp: 'accepted' }];
  for (const uid of v.attendeeIds) {
    if (uid !== rec.organizerId) {
      const kept = existingByUser.get(uid);
      attendees.push({
        userId: uid,
        rsvp: kept?.rsvp ?? 'needs_action',
        proposedStartAt: kept?.proposedStartAt ?? null,
        proposedEndAt: kept?.proposedEndAt ?? null,
      });
    }
  }
  rec.title = v.title;
  rec.layer = v.layer;
  rec.teamId = v.teamId;
  rec.kind = v.kind;
  rec.showAs = v.showAs;
  rec.visibility = v.visibility;
  rec.description = v.description;
  rec.location = v.location;
  rec.color = v.color;
  rec.roomId = v.roomId;
  rec.conference = v.conference;
  rec.reminderMinutes = v.reminderMinutes;
  rec.agendaDocId = v.agendaDocId;
  rec.isAllDay = v.isAllDay;
  rec.startLocal = v.startLocal;
  rec.timeZone = v.timeZone;
  rec.durationMinutes = v.durationMinutes;
  rec.startAt = v.startAt;
  rec.endAt = v.endAt;
  rec.startAtMs = v.startAtMs;
  rec.endAtMs = v.endAtMs;
  rec.startOn = v.startOn;
  rec.endOn = v.endOn;
  rec.attendees = attendees;
  rec.updatedAt = now;
}

/** The series start a validated body gives: its wall clock and zone, or its dates when all-day. */
export function seriesStartOf(v: ValidatedEventData): SeriesStart | null {
  if (v.isAllDay) {
    return v.startOn && v.endOn ? { kind: 'allDay', startOn: v.startOn, endOn: v.endOn } : null;
  }
  if (!v.startLocal || !v.timeZone || v.durationMinutes === null) return null;
  return { kind: 'timed', startLocal: v.startLocal, timeZone: v.timeZone, durationMinutes: v.durationMinutes };
}

export type RuleField = { ok: true; rule: Rule; text: string } | { ok: false; errors: FieldError[] };

/** Parses an `rrule` body field against its start. Errors sit on `/rrule` with the subset's code. */
export function parseRuleField(raw: unknown, start: SeriesStart, hasRoom: boolean): RuleField {
  if (typeof raw !== 'string') {
    return { ok: false, errors: [fieldError('/rrule', 'invalid_type', 'rrule must be a string.')] };
  }
  const parsed = parseRule(raw, start, hasRoom);
  if (!parsed.ok) {
    return { ok: false, errors: [fieldError('/rrule', parsed.code, RULE_MESSAGES[parsed.code] ?? 'rrule is not supported.')] };
  }
  return { ok: true, rule: parsed.rule, text: canonicalRule(parsed.rule) };
}

/** Adjusts a kept stored `rrule` to `newStart` so its last day stays unchanged, then validates it. */
export function keptRuleField(raw: string, oldStart: SeriesStart | null, newStart: SeriesStart, hasRoom: boolean): RuleField {
  const adjusted = oldStart ? adjustRuleUntil(raw, oldStart, newStart) : null;
  if (adjusted === null) {
    return { ok: false, errors: [fieldError('/rrule', 'invalid_format', RULE_MESSAGES.invalid_format)] };
  }
  return parseRuleField(adjusted, newStart, hasRoom);
}

/** Every occurrence a rule generates from its start, as `[startMs, endMs)` pairs. Bounded rules only. */
export function occurrenceSpans(rule: Rule, start: SeriesStart): { startAtMs: number; endAtMs: number }[] {
  return expandRule(rule, start)
    .filter((o): o is { startAt: string; endAt: string } => 'startAt' in o)
    .map((o) => ({ startAtMs: Date.parse(o.startAt), endAtMs: Date.parse(o.endAt) }));
}

export interface Caller {
  userId: string;
  orgId: string;
  role: string;
}

/** Checks the team, attendee, room and archive references of a validated body. */
export function checkEventReferences(
  ctx: RequestContext,
  caller: Caller,
  validated: ReturnType<typeof validateEventInput> & { ok: true }
): Response | null {
  const v = validated.value;
  if (v.layer === 'team' && v.teamId) {
    const team = ctx.store.teams.get(v.teamId);
    const inTeam = team && team.orgId === caller.orgId && isUserInTeam(ctx.store, caller.orgId, v.teamId, caller.userId);
    if (caller.role !== 'owner' && caller.role !== 'admin') {
      if (!inTeam) {
        return errorResponse('permission_denied', ctx.requestId, { message: 'You are not a member of that team.' });
      }
    } else if (!team || team.orgId !== caller.orgId) {
      return errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('/teamId', 'invalid', 'Team not found in this organization.')],
      });
    }
  }

  const refErrors: FieldError[] = [];
  for (let i = 0; i < v.attendeeIds.length; i += 1) {
    if (!isActiveOrgMember(ctx.store, caller.orgId, v.attendeeIds[i])) {
      refErrors.push(fieldError(`/attendeeIds/${i}`, 'invalid', 'Attendee must be an active member of the organization.'));
    }
  }

  let room: ReturnType<typeof ctx.store.calendar.rooms.get> | undefined;
  if (v.roomId) {
    room = ctx.store.calendar.rooms.get(v.roomId);
    if (!room || room.orgId !== caller.orgId) {
      refErrors.push(fieldError('/roomId', 'invalid', 'Meeting room not found in this organization.'));
    }
  }

  if (refErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: refErrors });
  }

  if (room && room.archivedAt !== null) {
    return errorResponse('conflict', ctx.requestId, { message: 'Meeting room is archived.' });
  }

  return null;
}

/** Whether a hold in the room clashes with any candidate span, other than the holds `ignore` names. Audits a clash. */
export function roomClashes(
  ctx: RequestContext,
  orgId: string,
  roomId: string | null,
  candidates: { startAtMs: number; endAtMs: number }[],
  ignore: (hold: Pick<RoomHold, 'familyId' | 'key'>) => boolean,
): boolean {
  if (roomId === null) return false;
  const clash = candidates.some(
    (c) => findHoldConflicts(ctx.store.calendar.events.values(), orgId, roomId, c.startAtMs, c.endAtMs, ignore).length > 0,
  );
  if (clash) ctx.store.audit(orgId, 'calendar.room_booking_conflict', 'meeting_room', roomId);
  return clash;
}

/** The one span a timed single event or exception occupies. */
export function singleSpan(v: ValidatedEventData): { startAtMs: number; endAtMs: number }[] {
  return v.startAtMs !== null && v.endAtMs !== null ? [{ startAtMs: v.startAtMs, endAtMs: v.endAtMs }] : [];
}
