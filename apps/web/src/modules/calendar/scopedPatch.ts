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
  if (args.scope === 'all' && !args.startTouched && args.master !== null) {
    const m = args.master;
    if (m.isAllDay) {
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
  const effective = args.scope === 'all' && !args.startTouched ? args.masterStart : args.formStart;
  return effective === null ? null : ruleProblemsAgainst(args.rule, effective, args.hasRoom);
}
