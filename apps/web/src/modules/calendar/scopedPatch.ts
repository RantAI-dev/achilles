import type { EventResponse, PatchEventRequest } from '../../api/clients/calendar';
import type { SeriesStart } from '../../lib/rrule';
import { ruleProblemsAgainst } from './recurrenceRule';
import { scopeTargetFor, type SeriesRowRef, type SeriesScope } from './recurrenceScope';

export interface ScopedPatchArgs {
  /** The form's request body, as a single-event save would send it. */
  body: PatchEventRequest;
  /** The occurrence being saved. */
  row: SeriesRowRef;
  scope: SeriesScope;
  /** The rule the form built, or null when the event does not repeat. */
  rule: string | null;
  /** True when the repeat control moved away from the stored rule. */
  ruleChanged: boolean;
  /** The series' own start, read from the master. Used for "all" when the start fields were not edited. */
  master: EventResponse | null;
  startTouched: boolean;
}

export interface ScopedPatch {
  id: string;
  body: PatchEventRequest;
}

const DAY_MS = 86_400_000;

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function spanDays(startOn: string, endOn: string): number {
  const days = Math.round((Date.parse(`${endOn}T00:00:00.000Z`) - Date.parse(`${startOn}T00:00:00.000Z`)) / DAY_MS);
  return Number.isFinite(days) && days > 0 ? days : 0;
}

function startDateOf(start: SeriesStart): string {
  return start.kind === 'allDay' ? start.startOn : start.startLocal.slice(0, 10);
}

/** The master's start in the form's mode: its own date, with the form's span or time of day. */
export function anchoredMasterStart(formStart: SeriesStart, masterStart: SeriesStart): SeriesStart {
  if (formStart.kind === masterStart.kind) return masterStart;
  const masterDate = startDateOf(masterStart);
  if (formStart.kind === 'allDay') {
    return { kind: 'allDay', startOn: masterDate, endOn: addDays(masterDate, spanDays(formStart.startOn, formStart.endOn)) };
  }
  return { kind: 'timed', startLocal: `${masterDate}T${formStart.startLocal.slice(11)}`, timeZone: formStart.timeZone, durationMinutes: formStart.durationMinutes };
}

/** The master's own start as a series start, or null when the row cannot describe one. */
export function masterSeriesStart(master: EventResponse): SeriesStart | null {
  if (master.isAllDay) {
    return master.startOn && master.endOn ? { kind: 'allDay', startOn: master.startOn, endOn: master.endOn } : null;
  }
  if (master.startLocal === null || master.timeZone === null || master.durationMinutes === null) return null;
  return { kind: 'timed', startLocal: master.startLocal, timeZone: master.timeZone, durationMinutes: master.durationMinutes };
}

/**
 * The PATCH a scoped save sends. "this" never carries a rule (edit.rs refuses one), and the rule is
 * sent only when it changed, so the server keeps the series' stored count or end otherwise.
 * Null when "all" has no series start to send: the occurrence's start must never stand in for it.
 */
export function scopedPatchRequest(args: ScopedPatchArgs): ScopedPatch | null {
  if (args.scope === 'all' && !args.startTouched && args.master === null) return null;
  const target = scopeTargetFor(args.row, args.scope);
  const body: PatchEventRequest = { ...args.body, editScope: target.editScope };
  delete body.instanceStart;
  if (target.instanceStart !== null) body.instanceStart = target.instanceStart;

  delete body.rrule;
  if (args.ruleChanged && args.scope !== 'this' && args.rule !== null) body.rrule = args.rule;

  // "All" moves the whole series, so an untouched start keeps the series' own first start.
  // A toggled all-day switch is kept too, anchored to the master's date rather than the
  // opened occurrence's, with the form's span, time of day and duration.
  const bodyIsAllDay = body.isAllDay ?? body.startLocal === undefined;
  const modeMismatch = args.master !== null && bodyIsAllDay !== args.master.isAllDay;
  if (args.scope === 'all' && args.master !== null && (!args.startTouched || modeMismatch)) {
    const m = args.master;
    if (modeMismatch) {
      const masterStart = masterSeriesStart(m);
      const formStart: SeriesStart | null = bodyIsAllDay
        ? (body.startOn && body.endOn ? { kind: 'allDay', startOn: body.startOn, endOn: body.endOn } : null)
        : (body.startLocal && body.timeZone && typeof body.durationMinutes === 'number'
          ? { kind: 'timed', startLocal: body.startLocal, timeZone: body.timeZone, durationMinutes: body.durationMinutes }
          : null);
      const anchored = masterStart && formStart ? anchoredMasterStart(formStart, masterStart) : null;
      if (anchored?.kind === 'allDay') {
        Object.assign(body, { isAllDay: true, startOn: anchored.startOn, endOn: anchored.endOn });
        delete body.startLocal;
        delete body.timeZone;
        delete body.durationMinutes;
      } else if (anchored?.kind === 'timed') {
        Object.assign(body, { isAllDay: false, startLocal: anchored.startLocal, timeZone: anchored.timeZone, durationMinutes: anchored.durationMinutes });
        delete body.startOn;
        delete body.endOn;
      }
    } else if (m.isAllDay) {
      Object.assign(body, { isAllDay: true, startOn: m.startOn, endOn: m.endOn });
      delete body.startLocal;
      delete body.timeZone;
      delete body.durationMinutes;
    } else {
      Object.assign(body, { isAllDay: false, startLocal: m.startLocal, timeZone: m.timeZone, durationMinutes: m.durationMinutes });
      delete body.startOn;
      delete body.endOn;
    }
  }

  return { id: target.id, body };
}

/**
 * The parser's message when the rule a scoped save would send is refused against the start that save
 * would send, or null when it parses. "All" sends the series start ("following" and "this" the form's
 * start), so an edited weekday set can be valid for one scope and refused for another.
 */
export function validateScopedRule(args: {
  scope: SeriesScope;
  rule: string | null;
  ruleChanged: boolean;
  startTouched: boolean;
  formStart: SeriesStart;
  masterStart: SeriesStart | null;
  hasRoom: boolean;
}): string | null {
  if (args.scope === 'this' || !args.ruleChanged || args.rule === null) return null;
  const effective =
    args.scope === 'all' && args.masterStart !== null && args.formStart.kind !== args.masterStart.kind
      ? anchoredMasterStart(args.formStart, args.masterStart)
      : args.scope === 'all' && !args.startTouched
        ? args.masterStart
        : args.formStart;
  return effective === null ? null : ruleProblemsAgainst(args.rule, effective, args.hasRoom);
}
