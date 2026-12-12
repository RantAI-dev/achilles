import type { EventResponse, PatchEventRequest } from '../../api/clients/calendar';
import type { SeriesStart } from '../../lib/rrule';
import { ruleProblemsAgainst } from './recurrenceRule';
import { scopeTargetFor, type SeriesRowRef, type SeriesScope } from './recurrenceScope';
import { seriesStartOfBody, shiftSeriesStartForAll, startInStoredZone } from './seriesStartShift';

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
  /** The series' own start, read from the master. Required for "all": without it nothing is built. */
  master: EventResponse | null;
  /** The opened occurrence's own start, as the form showed it before any edit. */
  occurrenceStart: SeriesStart | null;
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
  if (args.scope === 'all' && args.master === null) return null;
  const target = scopeTargetFor(args.row, args.scope);
  const body: PatchEventRequest = { ...args.body, editScope: target.editScope };
  delete body.instanceStart;
  if (target.instanceStart !== null) body.instanceStart = target.instanceStart;

  delete body.rrule;
  if (args.ruleChanged && args.scope !== 'this' && args.rule !== null) body.rrule = args.rule;

  // "All" moves the whole series, so it sends the shifted series start (see
  // seriesStartShift.ts), never the opened occurrence's own start.
  if (args.scope === 'all') {
    const masterStart = args.master ? masterSeriesStart(args.master) : null;
    const formStart = seriesStartOfBody(body);
    const shifted = masterStart && formStart
      ? shiftSeriesStartForAll({ formStart, occurrenceStart: args.occurrenceStart, masterStart, touched: args.startTouched })
      : null;
    if (shifted === null) return null;
    if (shifted.kind === 'allDay') {
      Object.assign(body, { isAllDay: true, startOn: shifted.startOn, endOn: shifted.endOn });
      delete body.startLocal;
      delete body.timeZone;
      delete body.durationMinutes;
    } else {
      Object.assign(body, { isAllDay: false, startLocal: shifted.startLocal, timeZone: shifted.timeZone, durationMinutes: shifted.durationMinutes });
      delete body.startOn;
      delete body.endOn;
    }
  } else {
    // Every other scope sends the form's instant in the stored zone: "following" starts a new
    // series in the master's zone, "this" and a plain patch keep the opened row's zone.
    const formStart = seriesStartOfBody(body);
    if (formStart?.kind === 'timed') {
      const masterStart = args.master ? masterSeriesStart(args.master) : null;
      const stored = args.scope === 'following' ? (masterStart ?? args.occurrenceStart) : args.occurrenceStart;
      const converted = startInStoredZone(formStart, stored);
      if (converted.kind === 'timed' && converted.timeZone !== formStart.timeZone) {
        body.startLocal = converted.startLocal;
        body.timeZone = converted.timeZone;
      }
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
  occurrenceStart: SeriesStart | null;
  masterStart: SeriesStart | null;
  hasRoom: boolean;
}): string | null {
  if (args.scope === 'this' || !args.ruleChanged || args.rule === null) return null;
  const effective =
    args.scope === 'all'
      ? shiftSeriesStartForAll({ formStart: args.formStart, occurrenceStart: args.occurrenceStart, masterStart: args.masterStart, touched: args.startTouched })
      : args.scope === 'following'
        ? startInStoredZone(args.formStart, args.masterStart ?? args.occurrenceStart)
        : args.formStart;
  return effective === null ? null : ruleProblemsAgainst(args.rule, effective, args.hasRoom);
}
