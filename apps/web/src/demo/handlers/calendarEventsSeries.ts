// Edits and cancellations of a recurring series by scope: `this`, `following` or `all`
// (docs/calendar-meetings.md "Calendar"). A single event keeps its own path in calendarEvents.ts.
import { canonicalRule, expandRule, type Occurrence, type Rule, type SeriesStart } from '../../lib/rrule';
import { formatIsoInstant } from '../../lib/rrule/date';
import { occurrenceKeyMs, splitRuleAt } from '../../lib/rrule/split';
import { seriesStartAtOccurrence } from '../../lib/rrule/until';
import { adoptOccurrenceAnswers, moveOccurrenceAnswers } from '../calendarAnswers';
import { type CalendarEventRecord, newCalendarId } from '../calendarStore';
import { forgedConferenceErrorFor, provisionMeeting } from './calendarConference';
import { isOwnAchillesLink } from './calendarSeriesMeetings';
import { guestDeniedRefusal, guestPatchRefusal, guestRoomBaselineRefusal, guestRoomOrLayerRefusal, isUnchangedRebuild, patchRoomBookingRefusal } from './calendarGuestGuard';
import {
  exceptionRecordOf,
  hasRule,
  isExceptionRecord,
  occurrenceKey,
  seriesStartOf as recordSeriesStart,
  wallClockIn,
} from '../calendarSeriesRows';
import { parseRfc3339Instant, resolveTimedSlot } from '../calendarTime';
import {
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  noContentResponse,
  parseRawQuery,
} from '../http';
import type { RequestContext } from './auth';
import { collectEventUnknownFields, isAchillesConference, sameConference, validateEventInput } from './calendarEventsValidate';
import {
  applyValidated,
  type Caller,
  checkEventReferences,
  keptRuleField,
  occurrenceSpans,
  parseRuleField,
  patchInput,
  type RuleField,
  seriesStartOf,
  singleSpan,
} from './calendarEventsShared';
import { nonOrganizerAttendeeIds, sameIds, validatedMatches } from './calendarSeriesMatch';

type Scope = 'this' | 'following' | 'all';

const SCOPES = new Set<string>(['this', 'following', 'all']);
const DAY_MS = 86_400_000;

/** The series start and parsed rule of a master, or null when the stored rule does not parse. */
function ruleOf(ev: CalendarEventRecord): { start: SeriesStart; rule: Rule } | null {
  if (!hasRule(ev)) return null;
  const start = recordSeriesStart(ev);
  if (!start) return null;
  const parsed = parseRuleField(ev.rrule, start, false);
  return parsed.ok ? { start, rule: parsed.rule } : null;
}

function dateOfMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Whether the series' rule generates an occurrence at `keyMs`, whether or not an exception replaces it. */
export function isOccurrence(ev: CalendarEventRecord, keyMs: number): boolean {
  const parsed = ruleOf(ev);
  if (!parsed) return false;
  return occurrenceAt(parsed.rule, parsed.start, keyMs) !== null;
}

/** The occurrence a rule generates at `keyMs`, or null. */
function occurrenceAt(rule: Rule, start: SeriesStart, keyMs: number): Occurrence | null {
  const key = formatIsoInstant(keyMs);
  const window =
    start.kind === 'timed'
      ? { fromAt: formatIsoInstant(keyMs - 1), toAt: formatIsoInstant(keyMs + 1) }
      : { fromOn: dateOfMs(keyMs), toOn: dateOfMs(keyMs + DAY_MS) };
  return expandRule(rule, start, window).find((o) => occurrenceKey(o) === key) ?? null;
}

/** The start instant of the series' first occurrence: the anchor `following` at k=0 still addresses. */
function firstKeyMs(ev: CalendarEventRecord): number | null {
  const parsed = ruleOf(ev);
  if (!parsed) return null;
  if (parsed.start.kind === 'allDay') return Date.parse(`${parsed.start.startOn}T00:00:00.000Z`);
  return resolveTimedSlot(parsed.start.startLocal, parsed.start.timeZone, parsed.start.durationMinutes)?.startAtMs ?? null;
}

/** The patch base for `this`/`following`: the master shifted onto its occurrence (shift_existing_values_to_occurrence). */
function shiftedBase(ev: CalendarEventRecord, rule: Rule, start: SeriesStart, keyMs: number): CalendarEventRecord {
  const occ = occurrenceAt(rule, start, keyMs);
  if (!occ) return ev;
  if ('startAt' in occ) return { ...ev, startLocal: ev.timeZone ? wallClockIn(keyMs, ev.timeZone) : ev.startLocal, startOn: null, endOn: null };
  return { ...ev, startLocal: null, timeZone: null, durationMinutes: null, startOn: occ.startOn, endOn: occ.endOn };
}

/** The key of the last occurrence of a bounded series, if it has one. */
function lastKeyMs(rule: Rule, start: SeriesStart): number | null {
  if (rule.count === null && rule.until === null) return null;
  const occs = expandRule(rule, start);
  const last = occs[occs.length - 1];
  return last ? occurrenceKeyMs(last) : null;
}

function exceptionsOf(events: Map<string, CalendarEventRecord>, masterId: string): CalendarEventRecord[] {
  return [...events.values()].filter((e) => e.seriesId === masterId);
}

/** Cancels the master and its live exceptions with it; tombstones keep who cancelled them. */
function cancelWholeSeries(events: Map<string, CalendarEventRecord>, master: CalendarEventRecord, callerId: string, now: string): void {
  master.cancelledAt = now;
  master.cancelledBy = callerId;
  master.updatedAt = now;
  for (const ex of exceptionsOf(events, master.id)) {
    if (ex.cancelledAt === null) {
      ex.cancelledAt = now;
      ex.cancelledBy = callerId;
      ex.updatedAt = now;
    }
  }
}

/**
 * Gives every cancelled occurrence of `master` the master's attendees, as the server does: a user the
 * master dropped loses the row, a user it added gets one at the master's answer, and a user who stays
 * keeps the answer the occurrence already has.
 */
function syncTombstoneAttendees(events: Map<string, CalendarEventRecord>, master: CalendarEventRecord): void {
  for (const ex of exceptionsOf(events, master.id)) {
    if (ex.cancelledAt === null) continue;
    const kept = new Map(ex.attendees.map((a) => [a.userId, a]));
    ex.attendees = master.attendees.map(
      (a) => kept.get(a.userId) ?? { userId: a.userId, rsvp: a.rsvp, proposedStartAt: null, proposedEndAt: null },
    );
  }
}

function cloneRecord(ev: CalendarEventRecord, now: string): CalendarEventRecord {
  return {
    ...ev,
    slotSeq: newCalendarId(),
    attendees: ev.attendees.map((a) => ({ ...a })),
    conference: ev.conference ? { ...ev.conference } : null,
    createdAt: now,
    updatedAt: now,
  };
}

function invalid(ctx: RequestContext, errors: FieldError[]): Response {
  return errorResponse('invalid_request', ctx.requestId, { errors });
}

/** Scope addressing for a PATCH: which record the body edits, and the key it addresses. */
function addressPatch(
  ctx: RequestContext,
  event: CalendarEventRecord,
  obj: Record<string, unknown>,
): { ok: true; scope: Scope | null; keyMs: number | null } | { ok: false; response: Response } {
  const errors: FieldError[] = [];
  const isException = event.seriesId !== null;
  let scope: Scope | null = null;
  let keyMs: number | null = null;

  if (isException) {
    // An exception row edits in place: the server accepts editScope "this" and rejects the rest.
    if ('editScope' in obj && obj.editScope !== 'this') errors.push(fieldError('/editScope', 'invalid', 'Exception events only support editScope "this".'));
    if ('instanceStart' in obj) errors.push(fieldError('/instanceStart', 'invalid', 'instanceStart is not allowed on an exception.'));
    if ('rrule' in obj) errors.push(fieldError('/rrule', 'invalid', 'rrule is not allowed on an exception.'));
  } else if (!hasRule(event)) {
    if ('editScope' in obj) errors.push(fieldError('/editScope', 'invalid', 'editScope is only allowed on recurring events.'));
    if ('instanceStart' in obj) errors.push(fieldError('/instanceStart', 'invalid', 'instanceStart requires editScope.'));
  } else {
    if (!('editScope' in obj)) {
      errors.push(fieldError('/editScope', 'required', 'editScope is required when editing a recurring series.'));
    } else if (typeof obj.editScope !== 'string' || !SCOPES.has(obj.editScope)) {
      errors.push(fieldError('/editScope', 'invalid', 'Use "this", "following", or "all".'));
    } else {
      scope = obj.editScope as Scope;
    }
    if (scope === 'all' && 'instanceStart' in obj) {
      errors.push(fieldError('/instanceStart', 'invalid', 'instanceStart is not allowed with editScope "all".'));
    } else if (scope === 'this' || scope === 'following') {
      if (!('instanceStart' in obj)) {
        errors.push(fieldError('/instanceStart', 'required', 'instanceStart is required with editScope "this" or "following".'));
      } else {
        const ms = typeof obj.instanceStart === 'string' ? parseRfc3339Instant(obj.instanceStart) : null;
        if (ms === null) {
          errors.push(fieldError('/instanceStart', 'invalid_format', 'Use an RFC 3339 instant.'));
        } else if (!isOccurrence(event, ms)) {
          errors.push(fieldError('/instanceStart', 'not_an_occurrence', 'instanceStart is not an occurrence of this series.'));
        } else {
          keyMs = ms;
        }
      }
    }
    if (scope === 'this' && 'rrule' in obj) {
      errors.push(fieldError('/rrule', 'invalid', 'rrule is not allowed with editScope "this".'));
    }
  }
  if (errors.length > 0) return { ok: false, response: invalid(ctx, errors) };
  return { ok: true, scope, keyMs };
}

/** PATCH on a series master or an exception. The caller has checked the organizer and the cancellation. */
export function handleSeriesPatch(
  ctx: RequestContext,
  caller: Caller,
  event: CalendarEventRecord,
  obj: Record<string, unknown>,
): Response {
  const address = addressPatch(ctx, event, obj);
  if (!address.ok) return address.response;
  let { scope, keyMs } = address;
  // Reminders are series-wide: an exception or a this-edit cannot carry its own.
  if ('reminderMinutes' in obj && (isExceptionRecord(event) || scope === 'this')) {
    return invalid(ctx, [fieldError('/reminderMinutes', 'invalid', 'Reminders apply to the whole series.')]);
  }
  if (scope === 'following' && keyMs !== null && keyMs === firstKeyMs(event)) scope = 'all';

  const isException = isExceptionRecord(event);
  const events = ctx.store.calendar.events;
  const thisKey = keyMs !== null ? formatIsoInstant(keyMs) : isException ? event.recurrenceInstanceStart : null;
  const existingThis =
    scope === 'this' && thisKey !== null
      ? exceptionsOf(events, event.id).find((e) => e.recurrenceInstanceStart === thisKey)
      : undefined;
  if (existingThis?.cancelledAt) {
    return errorResponse('conflict', ctx.requestId, { message: 'This occurrence is cancelled.' });
  }

  // `this` and `following` merge over the occurrence, not the series anchor, so an unset
  // startLocal falls back to the addressed occurrence's own start (shift_existing_values_to_occurrence).
  let base = existingThis ?? event;
  if ((scope === 'this' || scope === 'following') && !existingThis && keyMs !== null) {
    const parsed = ruleOf(event);
    if (parsed) base = shiftedBase(event, parsed.rule, parsed.start, keyMs);
  }

  // Scope, reminder and cancelled-occurrence checks above run before the room baseline,
  // as the server judges them before delegating to the scoped edit.
  const baselineErr = guestRoomBaselineRefusal(ctx, caller, base, obj);
  if (baselineErr) return baselineErr;

  // A "this" edit may send back the link stored on the occurrence it lands on, or the master's
  // current Achilles link; every other scope may only send back the stored row's own value.
  const masterRec = isException ? events.get(event.seriesId!) : event;
  const allowed: (Record<string, unknown> | null)[] = [(existingThis ?? event).conference];
  if ((isException || scope === 'this') && masterRec && isAchillesConference(masterRec.conference)) {
    allowed.push(masterRec.conference);
  }
  if ('conference' in obj) {
    const forged = forgedConferenceErrorFor(obj.conference, allowed);
    if (forged) return invalid(ctx, [forged]);
  }

  const body: Record<string, unknown> = { ...obj };
  delete body.editScope;
  delete body.instanceStart;
  delete body.rrule;
  const validated = validateEventInput(patchInput(base, body), collectEventUnknownFields(body));
  if (!validated.ok) return invalid(ctx, validated.errors);
  const v = validated.value;

  const deniedErr = guestDeniedRefusal(ctx, caller, base, v);
  if (deniedErr) return deniedErr;
  const refErr = checkEventReferences(ctx, caller, validated);
  if (refErr) return refErr;

  const now = ctx.store.nowIso();
  const tz = ctx.store.calendar.resolveProjectionTimeZone(ctx.store, caller.orgId, caller.userId);
  const respond = (rec: CalendarEventRecord) =>
    jsonResponse(ctx.store.calendar.toEventResponse(ctx.store, rec, tz), 200, ctx.requestId);
  const noop = (base: CalendarEventRecord) => validatedMatches(base, v);

  if (isException || scope === 'this') {
    const familyId = isException ? event.seriesId! : event.id;
    const refused = patchRoomBookingRefusal(ctx, caller, base, v, singleSpan(v), (h) => h.familyId === familyId && h.key === thisKey); if (refused) return refused;

    if (isException) {
      if (noop(base)) return respond(event);
      applyValidated(event, v, now);
      ctx.store.audit(caller.orgId, 'calendar.event_updated', 'calendar_event', event.id);
      return respond(event);
    }
    if (existingThis) {
      if (noop(base)) return respond(existingThis);
      applyValidated(existingThis, v, now);
      ctx.store.audit(caller.orgId, 'calendar.event_updated', 'calendar_event', existingThis.id);
      return respond(existingThis);
    }
    if (noop(base)) {
      // No-op `this` returns the shifted occurrence view and stores no exception.
      const view = cloneRecord(event, now);
      view.id = event.id;
      view.seriesId = event.id;
      view.recurrenceInstanceStart = thisKey;
      view.cancelledAt = null;
      view.cancelledBy = null;
      applyValidated(view, v, now);
      return respond(view);
    }
    const exception = exceptionRecordOf(event, thisKey, newCalendarId(), newCalendarId(), now);
    if (thisKey !== null) adoptOccurrenceAnswers(ctx.store, event.id, thisKey, exception);
    applyValidated(exception, v, now);
    events.set(exception.id, exception);
    ctx.store.audit(caller.orgId, 'calendar.event_updated', 'calendar_event', exception.id);
    return respond(exception);
  }

  if (!isException && scope === null) {
    // A single event patched with an rrule turns into a series in place; without one it is an in-place single update.
    if (!('rrule' in obj) || obj.rrule === null) {
      const guestErr = guestPatchRefusal(ctx, caller, event, v, singleSpan(v)); if (guestErr) return guestErr;
      if (noop(event)) return respond(event);
      applyValidated(event, v, now);
      ctx.store.audit(caller.orgId, 'calendar.event_updated', 'calendar_event', event.id);
      return respond(event);
    }
    const start = seriesStartOf(v);
    if (!start) return invalid(ctx, [fieldError('/startLocal', 'required', 'startLocal is required.')]);
    const roomErr = guestRoomOrLayerRefusal(ctx, caller, event, v); if (roomErr) return roomErr;
    const next = parseRuleField(obj.rrule, start, v.roomId !== null);
    if (!next.ok) return invalid(ctx, next.errors);
    const refused = patchRoomBookingRefusal(ctx, caller, event, v, occurrenceSpans(next.rule, start), (h) => h.familyId === event.id); if (refused) return refused;
    event.rrule = next.text;
    applyValidated(event, v, now);
    ctx.store.audit(caller.orgId, 'calendar.event_updated', 'calendar_event', event.id);
    return respond(event);
  }

  const start = seriesStartOf(v);
  if (!start) return invalid(ctx, [fieldError('/startLocal', 'required', 'startLocal is required.')]);
  const hasRoom = v.roomId !== null;

  if (scope === 'all') {
    const roomErr = guestRoomOrLayerRefusal(ctx, caller, event, v); if (roomErr) return roomErr;
    let next: RuleField | null = null;
    if (!('rrule' in obj) || obj.rrule !== null) {
      next = 'rrule' in obj ? parseRuleField(obj.rrule, start, hasRoom) : keptRuleField(event.rrule!, recordSeriesStart(event), start, hasRoom);
      if (!next.ok) return invalid(ctx, next.errors);
    }
    // A tombstone's instant wants no hold, so the rebuild books nothing new for it, as the server computes.
    const hiddenKeys = new Set(exceptionsOf(events, event.id).filter((ex) => ex.cancelledAt !== null).map((ex) => ex.recurrenceInstanceStart).filter((k) => k !== null));
    const spans = next?.ok ? occurrenceSpans(next.rule, start).filter((s) => !hiddenKeys.has(formatIsoInstant(s.startAtMs))) : singleSpan(v);
    const hasLiveException = exceptionsOf(events, event.id).some((ex) => ex.cancelledAt === null);
    const refused = patchRoomBookingRefusal(ctx, caller, event, v, spans, (h) => h.familyId === event.id, isUnchangedRebuild(event, v, next?.ok ? next.text === event.rrule : event.rrule === null)); if (refused) return refused;
    // Untouched tombstones do not count, so an all that changes nothing is still a no-op.
    if (!hasLiveException && validatedMatches(event, v) && (next?.ok ? next.text === event.rrule : event.rrule === null)) {
      return respond(event);
    }
    // Deleting only live exceptions keeps cancelled occurrences hidden; tombstones that no longer
    // occur under the updated series are pruned. Clearing the rule deletes every exception.
    for (const ex of exceptionsOf(events, event.id)) {
      if (next?.ok) {
        if (ex.cancelledAt === null) events.delete(ex.id);
        else if (ex.recurrenceInstanceStart === null || !occurrenceAt(next.rule, start, Date.parse(ex.recurrenceInstanceStart))) events.delete(ex.id);
      } else {
        events.delete(ex.id);
      }
    }
    event.rrule = next?.ok ? next.text : null;
    const attendeesBefore = nonOrganizerAttendeeIds(event);
    applyValidated(event, v, now);
    // Like the server, tombstones follow the series only when its non-organizer attendee set changed.
    if (!sameIds(nonOrganizerAttendeeIds(event), attendeesBefore)) syncTombstoneAttendees(events, event);
    ctx.store.audit(caller.orgId, 'calendar.event_updated', 'calendar_event', event.id);
    return respond(event);
  }

  // following: the old series keeps the occurrences before the split; the new one takes the patch.
  const master = ruleOf(event);
  if (!master || keyMs === null) return invalid(ctx, [fieldError('/rrule', 'invalid', 'The series has no rule.')]);
  const split = splitRuleAt(master.rule, master.start, keyMs);
  const roomErr = guestRoomOrLayerRefusal(ctx, caller, base, v); if (roomErr) return roomErr;
  let nextRule: RuleField;
  if ('rrule' in obj) {
    if (obj.rrule === null) return invalid(ctx, [fieldError('/rrule', 'invalid', 'rrule cannot be cleared with editScope "following".')]);
    nextRule = parseRuleField(obj.rrule, start, hasRoom);
  } else {
    if (!split.tail) return invalid(ctx, [fieldError('/instanceStart', 'not_an_occurrence', 'No occurrence is left from this point.')]);
    nextRule = keptRuleField(canonicalRule(split.tail), seriesStartAtOccurrence(master.start, keyMs), start, hasRoom);
  }
  if (!nextRule.ok) return invalid(ctx, nextRule.errors);

  const splitMs = keyMs;
  const hasLaterException = exceptionsOf(events, event.id).some(
    (ex) => ex.recurrenceInstanceStart !== null && Date.parse(ex.recurrenceInstanceStart) >= splitMs,
  );
  if (!hasLaterException && !('rrule' in obj) && validatedMatches(base, v)) return respond(event);

  // Reparented tombstones want no hold in the tail, as the server computes wanted holds.
  const tombstoneKeys = new Set(exceptionsOf(events, event.id).filter((ex) => ex.cancelledAt !== null && ex.recurrenceInstanceStart !== null && Date.parse(ex.recurrenceInstanceStart) >= splitMs).map((ex) => ex.recurrenceInstanceStart!));
  const tailSpans = occurrenceSpans(nextRule.rule, start).filter((s) => !tombstoneKeys.has(formatIsoInstant(s.startAtMs)));
  const refused = patchRoomBookingRefusal(ctx, caller, base, v, tailSpans, (h) => h.familyId === event.id && h.key !== null && Date.parse(h.key) >= splitMs, isUnchangedRebuild(base, v, !('rrule' in obj)), event); if (refused) return refused;

  // Live exceptions at or after the split go; tombstones move to the new series while they still
  // hide one of its occurrences, so the split does not bring a cancelled occurrence back.
  const tailStart = seriesStartOf(v)!;
  const tail = exceptionsOf(events, event.id).filter(
    (ex) => ex.recurrenceInstanceStart !== null && Date.parse(ex.recurrenceInstanceStart) >= splitMs,
  );
  const nextId = newCalendarId();
  moveOccurrenceAnswers(ctx.store, event.id, nextId, (key) => Date.parse(key) >= splitMs);
  const movedTombstones: CalendarEventRecord[] = [];
  for (const ex of tail) {
    if (ex.cancelledAt === null) {
      events.delete(ex.id);
    } else if (ex.recurrenceInstanceStart !== null && occurrenceAt(nextRule.rule, tailStart, Date.parse(ex.recurrenceInstanceStart))) {
      ex.seriesId = nextId;
      ex.updatedAt = now;
      movedTombstones.push(ex);
    } else {
      events.delete(ex.id);
    }
  }
  if (split.head) {
    event.rrule = canonicalRule(split.head);
  } else {
    event.cancelledAt = now;
    event.cancelledBy = caller.userId;
  }
  event.updatedAt = now;

  const next = cloneRecord(event, now);
  next.id = nextId;
  next.rrule = nextRule.text;
  next.seriesId = null;
  next.recurrenceInstanceStart = null;
  next.cancelledAt = null;
  next.cancelledBy = null;
  applyValidated(next, v, now);
  // Only a split that keeps the old link hands the new series a meeting of its own; a cleared,
  // replaced or out-of-office link stays as the patch left it, and the old meeting is untouched.
  const keepsOldLink = isAchillesConference(event.conference) && sameConference(v.conference, event.conference);
  if (keepsOldLink) {
    next.conference = provisionMeeting(ctx.store, next);
  }
  events.set(next.id, next);
  // Moved tombstones follow the server's split rules: a row still naming an Achilles meeting takes
  // the new series' conference; a row that dropped its meeting (null) or switched providers keeps
  // its stored value, except under a provisioning split, where a null row follows the new meeting.
  for (const ex of movedTombstones) {
    if (isOwnAchillesLink(ex.conference, ex.id)) continue;
    if (isAchillesConference(ex.conference)) {
      ex.conference = next.conference ? { ...next.conference } : null;
    } else if (keepsOldLink && ex.kind !== 'ooo' && ex.conference === null) {
      ex.conference = { ...next.conference };
    }
  }
  // The moved tombstones now belong to the new series, so they take its attendees.
  syncTombstoneAttendees(events, next);
  ctx.store.audit(caller.orgId, 'calendar.event_updated', 'calendar_event', next.id);
  return respond(next);
}

/** DELETE with `editScope` and `instanceStart` on a series master. Repeats are no-ops (204). */
export function handleSeriesDelete(
  ctx: RequestContext,
  caller: Caller,
  event: CalendarEventRecord,
  rawQuery: string | undefined,
): Response {
  const query = parseRawQuery(rawQuery);
  const scopeRaw = query.values.get('editScope');
  const instanceRaw = query.values.get('instanceStart');
  const errors: FieldError[] = [];
  let scope: Scope | null = null;
  let keyMs: number | null = null;
  let pastEndNoOp = false;

  if (isExceptionRecord(event)) {
    // An exception row cancels in place: the server accepts editScope "this" and rejects the rest.
    if (scopeRaw !== undefined && scopeRaw !== 'this') errors.push(fieldError('/editScope', 'invalid', 'Exception events only support editScope "this".'));
    if (scopeRaw === 'this') scope = 'this';
    if (instanceRaw !== undefined) errors.push(fieldError('/instanceStart', 'invalid', 'instanceStart is not allowed when addressing an exception directly.'));
  } else if (!hasRule(event)) {
    if (scopeRaw !== undefined) errors.push(fieldError('/editScope', 'invalid', 'editScope is only allowed on a recurring series.'));
    if (instanceRaw !== undefined) errors.push(fieldError('/instanceStart', 'invalid', 'instanceStart requires editScope.'));
  } else if (scopeRaw === undefined) {
    errors.push(fieldError('/editScope', 'required', 'editScope is required when cancelling a recurring series.'));
  } else if (!SCOPES.has(scopeRaw)) {
    errors.push(fieldError('/editScope', 'invalid', 'Use "this", "following", or "all".'));
  } else {
    scope = scopeRaw as Scope;
    if (scope === 'all' && instanceRaw !== undefined) {
      errors.push(fieldError('/instanceStart', 'invalid', 'instanceStart is not allowed with editScope "all".'));
    } else if (scope !== 'all') {
      const ms = instanceRaw === undefined ? null : parseRfc3339Instant(instanceRaw);
      if (ms === null) {
        errors.push(fieldError('/instanceStart', instanceRaw === undefined ? 'required' : 'invalid_format', 'Use an RFC 3339 instant.'));
      } else {
        keyMs = ms;
        if (!isOccurrence(event, ms)) {
          // A bounded series cancels past its end as a no-op; a key off the rule inside the range is 400.
          const parsed = ruleOf(event);
          const last = parsed ? lastKeyMs(parsed.rule, parsed.start) : null;
          if (last !== null && ms > last) {
            pastEndNoOp = true;
          } else {
            errors.push(fieldError('/instanceStart', 'not_an_occurrence', 'instanceStart is not an occurrence of this series.'));
          }
        }
      }
    }
  }
  if (errors.length > 0) return invalid(ctx, errors);
  if (pastEndNoOp) return noContentResponse(ctx.requestId);

  const now = ctx.store.nowIso();
  const events = ctx.store.calendar.events;
  const noChange = () => noContentResponse(ctx.requestId);

  if (event.cancelledAt !== null) return noChange();

  if (isExceptionRecord(event)) {
    event.cancelledAt = now;
    event.cancelledBy = caller.userId;
    event.updatedAt = now;
    ctx.store.audit(caller.orgId, 'calendar.event_cancelled', 'calendar_event', event.id);
    return noChange();
  }

  if (scope === 'all') {
    cancelWholeSeries(events, event, caller.userId, now);
    ctx.store.audit(caller.orgId, 'calendar.event_cancelled', 'calendar_event', event.id);
    return noChange();
  }

  if (scope === 'this' && keyMs !== null) {
    const key = formatIsoInstant(keyMs);
    const existing = exceptionsOf(events, event.id).find((e) => e.recurrenceInstanceStart === key);
    if (existing) {
      if (existing.cancelledAt !== null) return noChange();
      existing.cancelledAt = now;
      existing.cancelledBy = caller.userId;
      existing.updatedAt = now;
      ctx.store.audit(caller.orgId, 'calendar.event_cancelled', 'calendar_event', existing.id);
      return noChange();
    }
    const exception: CalendarEventRecord = {
      ...cloneRecord(event, now),
      id: newCalendarId(),
      rrule: null,
      seriesId: event.id,
      recurrenceInstanceStart: key,
      cancelledAt: now,
      cancelledBy: caller.userId,
    };
    // The tombstone sits at the slot it cancels, shifted off the master like the server's.
    const parsed = ruleOf(event);
    const occ = parsed ? occurrenceAt(parsed.rule, parsed.start, keyMs) : null;
    if (occ && 'startAt' in occ) {
      exception.startLocal = event.timeZone ? wallClockIn(keyMs, event.timeZone) : exception.startLocal;
      exception.startAt = occ.startAt;
      exception.endAt = occ.endAt;
      exception.startAtMs = Date.parse(occ.startAt);
      exception.endAtMs = Date.parse(occ.endAt);
      exception.startOn = null;
      exception.endOn = null;
    } else if (occ) {
      exception.startLocal = null;
      exception.timeZone = null;
      exception.durationMinutes = null;
      exception.startAt = null;
      exception.endAt = null;
      exception.startAtMs = null;
      exception.endAtMs = null;
      exception.startOn = occ.startOn;
      exception.endOn = occ.endOn;
    }
    events.set(exception.id, exception);
    ctx.store.audit(caller.orgId, 'calendar.event_cancelled', 'calendar_event', exception.id);
    return noChange();
  }

  // following: keep the occurrences before the split; a repeat finds nothing to change.
  if (keyMs === null) return noChange();
  const master = ruleOf(event);
  if (!master) return noChange();
  const split = splitRuleAt(master.rule, master.start, keyMs);
  const nextRule = split.head ? canonicalRule(split.head) : null;
  const hasTail = [...exceptionsOf(events, event.id)].some(
    (ex) => ex.recurrenceInstanceStart !== null && Date.parse(ex.recurrenceInstanceStart) >= keyMs,
  );
  if (nextRule === event.rrule && !hasTail) return noChange();

  // `following` at the first occurrence cancels the whole series, exceptions included.
  if (nextRule === null) {
    cancelWholeSeries(events, event, caller.userId, now);
    ctx.store.audit(caller.orgId, 'calendar.event_cancelled', 'calendar_event', event.id);
    return noChange();
  }
  for (const ex of exceptionsOf(events, event.id)) {
    if (ex.recurrenceInstanceStart !== null && Date.parse(ex.recurrenceInstanceStart) >= keyMs) events.delete(ex.id);
  }
  event.rrule = nextRule;
  event.updatedAt = now;
  ctx.store.audit(caller.orgId, 'calendar.event_cancelled', 'calendar_event', event.id);
  return noChange();
}
