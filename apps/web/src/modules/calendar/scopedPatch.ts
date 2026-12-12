import type { EventResponse, PatchEventRequest } from '../../api/clients/calendar';
import type { SeriesStart } from '../../lib/rrule';
import { ruleProblemsAgainst } from './recurrenceRule';
import { isExceptionRow, scopeTargetFor, type SeriesRowRef, type SeriesScope } from './recurrenceScope';
import { applyStoredZoneToBody, followingStart, putStartInBody, seriesStartOfBody, shiftSeriesStartForAll, startInStoredZone } from './seriesStartShift';
import { effectiveRuleForScope } from './ruleShift';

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
  /** The stored rule, so an untouched repeat control can move its rule with a moved date. */
  storedRule?: string | null;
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

  // "All" moves the whole series, so it sends the shifted series start (see
  // seriesStartShift.ts), never the opened occurrence's own start.
  if (args.scope === 'all') {
    const masterStart = args.master ? masterSeriesStart(args.master) : null;
    const formStart = seriesStartOfBody(body);
    const allShifted = masterStart && formStart
      ? shiftSeriesStartForAll({ formStart, occurrenceStart: args.occurrenceStart, masterStart, touched: args.startTouched })
      : null;
    if (allShifted === null) return null;
    body.isAllDay = allShifted.kind === 'allDay';
    putStartInBody(body, allShifted);
  } else if (args.scope === 'following') {
    // "Following" starts a new series, so it goes out in the master's zone.
    const formStart = seriesStartOfBody(body);
    const masterStart = args.master ? masterSeriesStart(args.master) : null;
    const movedInstance = isExceptionRow(args.row) ? args.row.recurrenceInstanceStart : null;
    if (formStart) putStartInBody(body, followingStart({ formStart, occurrenceStart: args.occurrenceStart, masterStart, movedInstance }));
  } else {
    applyStoredZoneToBody(body, args.occurrenceStart);
  }

  delete body.rrule;
  if (args.scope !== 'this' && (args.ruleChanged || args.storedRule)) {
    // An untouched repeat control whose date moved sends the rule shifted to follow the date.
    const effective = effectiveRuleForScope({
      storedRule: args.storedRule ?? null,
      builtRule: args.rule,
      ruleChanged: args.ruleChanged,
      occurrenceStart: args.occurrenceStart,
      effectiveStart: seriesStartOfBody(body),
    });
    if (effective.refuse !== null) return null;
    if (effective.rule !== null) body.rrule = effective.rule;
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
  /** The stored rule, so a moved date under an untouched control is checked as its shifted rule. */
  storedRule?: string | null;
}): string | null {
  if (args.scope === 'this') return null;
  const effective =
    args.scope === 'all'
      ? shiftSeriesStartForAll({ formStart: args.formStart, occurrenceStart: args.occurrenceStart, masterStart: args.masterStart, touched: args.startTouched })
      : args.scope === 'following'
        ? startInStoredZone(args.formStart, args.masterStart ?? args.occurrenceStart, args.occurrenceStart)
        : args.formStart;
  if (effective === null) return null;
  if (args.ruleChanged) {
    return args.rule === null ? null : ruleProblemsAgainst(args.rule, effective, args.hasRoom);
  }
  if (!args.storedRule) return null;
  if (args.occurrenceStart) {
    const shifted = effectiveRuleForScope({
      storedRule: args.storedRule,
      builtRule: args.rule,
      ruleChanged: false,
      occurrenceStart: args.occurrenceStart,
      effectiveStart: effective,
    });
    if (shifted.refuse !== null) return shifted.refuse;
    if (shifted.rule !== null) return ruleProblemsAgainst(shifted.rule, effective, args.hasRoom);
  }
  return ruleProblemsAgainst(args.storedRule, effective, args.hasRoom);
}
