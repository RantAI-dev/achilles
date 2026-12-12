import type { EventResponse, PatchEventRequest } from '../../api/clients/calendar';
import type { SeriesStart } from '../../lib/rrule';
import { ruleProblemsAgainst, seriesStartDate } from './recurrenceRule';
import { isExceptionRow, scopeTargetFor, type SeriesRowRef, type SeriesScope } from './recurrenceScope';
import { addDays, applyStoredZoneToBody, daysBetween, followingStart, instanceSeriesStart, putStartInBody, seriesFormStart, seriesStartOfBody, shiftSeriesStartForAll, startInStoredZone } from './seriesStartShift';
import { wallClockToInstant } from '../../lib/zonedTime';
import { allStartAdjustmentForRule, effectiveRuleForScope, REFUSE_MESSAGE } from './ruleShift';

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

/** The form start read in the series zone (the master's when known), for rule-shift dates. */
function formStartInStoredZone(formStart: SeriesStart, masterStart: SeriesStart | null, occurrenceStart: SeriesStart | null): SeriesStart {
  return startInStoredZone(formStart, masterStart ?? occurrenceStart, occurrenceStart);
}

function instanceKeyOf(start: SeriesStart | null): string | null {
  if (start === null) return null;
  if (start.kind === 'allDay') return `${start.startOn}T00:00:00.000Z`;
  const instant = wallClockToInstant(start.startLocal, start.timeZone);
  return instant ? instant.toISOString() : null;
}

/**
 * The pair a rule shift is counted from: for an exception row, the instance it replaced and the
 * form read field by field against the moved row (see seriesStartShift.ts); otherwise the opened
 * occurrence and the form in the series zone.
 */
export function shiftBasisForScope(args: {
  formStart: SeriesStart;
  occurrenceStart: SeriesStart | null;
  masterStart: SeriesStart | null;
  movedInstance: string | null;
}): { occurrenceStart: SeriesStart | null; effectiveStart: SeriesStart } {
  const formStored = formStartInStoredZone(args.formStart, args.masterStart, args.occurrenceStart);
  const { occurrenceStart, masterStart, movedInstance } = args;
  if (movedInstance !== null && masterStart !== null && occurrenceStart !== null && formStored.kind === occurrenceStart.kind && occurrenceStart.kind === masterStart.kind) {
    const basis = instanceSeriesStart({ masterStart, movedInstance });
    return { occurrenceStart: basis, effectiveStart: seriesFormStart({ formStored, occurrenceStart, masterStart, instanceStart: basis }) };
  }
  return { occurrenceStart, effectiveStart: formStored };
}

/**
 * The one start a scoped save sends for `scope`, in the series zone. The PATCH, validation, room
 * checks and preview all call this so they cannot disagree: "following" from an untouched
 * exception row sends the series' own time (`movedInstance` is its instance key), and "all" lands
 * where the stored rule's adjusted start puts it (see ruleShift.ts). Null only for "all" when no
 * series start can be built, or its rule cannot move without guessing.
 */
export function scopedStartForScope(args: {
  scope: SeriesScope;
  formStart: SeriesStart;
  occurrenceStart: SeriesStart | null;
  masterStart: SeriesStart | null;
  movedInstance: string | null;
  startTouched: boolean;
  ruleChanged: boolean;
  storedRule?: string | null;
}): SeriesStart | null {
  if (args.scope === 'this') return startInStoredZone(args.formStart, args.occurrenceStart);
  if (args.scope === 'following') {
    return followingStart({ formStart: args.formStart, occurrenceStart: args.occurrenceStart, masterStart: args.masterStart, movedInstance: args.movedInstance });
  }
  const base = shiftSeriesStartForAll({ formStart: args.formStart, occurrenceStart: args.occurrenceStart, masterStart: args.masterStart, touched: args.startTouched });
  if (base === null || !args.startTouched || !args.storedRule || args.occurrenceStart === null || args.masterStart === null) return base;
  // An exception row shifts from the instance it replaced, with the form read field by field.
  const basis = shiftBasisForScope({ formStart: args.formStart, occurrenceStart: args.occurrenceStart, masterStart: args.masterStart, movedInstance: args.movedInstance });
  const shiftedBase = args.movedInstance !== null && basis.occurrenceStart !== args.occurrenceStart
    ? shiftSeriesStartForAll({ formStart: basis.effectiveStart, occurrenceStart: basis.occurrenceStart, masterStart: args.masterStart, touched: true })
    : base;
  if (shiftedBase === null) return null;
  const occurrenceDate = seriesStartDate(startInStoredZone(basis.occurrenceStart ?? args.occurrenceStart, args.masterStart, basis.occurrenceStart ?? args.occurrenceStart));
  const formDate = seriesStartDate(basis.effectiveStart);
  const adjustment = allStartAdjustmentForRule({ storedRule: args.storedRule, occurrenceDate, formDate, masterDate: seriesStartDate(args.masterStart) });
  // A rule the user picked is checked against the plain shifted start, so its refusal has a message.
  if (adjustment.kind === 'refuse') return args.ruleChanged ? shiftedBase : null;
  if (adjustment.kind === 'keep') return shiftedBase;
  if (shiftedBase.kind === 'timed') return { ...shiftedBase, startLocal: `${adjustment.date}T${shiftedBase.startLocal.slice(11)}` };
  return { kind: 'allDay', startOn: adjustment.date, endOn: addDays(adjustment.date, daysBetween(shiftedBase.startOn, shiftedBase.endOn)) };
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

  const originalFormStart = seriesStartOfBody(body);
  const masterStart = args.master ? masterSeriesStart(args.master) : null;

  // "All" moves the whole series, so it sends the shifted series start (see seriesStartShift.ts),
  // never the opened occurrence's own start.
  if (args.scope === 'all') {
    const allShifted = masterStart && originalFormStart
      ? scopedStartForScope({ scope: 'all', formStart: originalFormStart, occurrenceStart: args.occurrenceStart, masterStart, movedInstance: isExceptionRow(args.row) ? args.row.recurrenceInstanceStart : null, startTouched: args.startTouched, ruleChanged: args.ruleChanged, storedRule: args.storedRule })
      : null;
    if (allShifted === null) return null;
    body.isAllDay = allShifted.kind === 'allDay';
    putStartInBody(body, allShifted);
  } else if (args.scope === 'following') {
    // "Following" starts a new series, so it goes out in the master's zone.
    const movedInstance = isExceptionRow(args.row) ? args.row.recurrenceInstanceStart : null;
    const start = originalFormStart
      ? scopedStartForScope({ scope: 'following', formStart: originalFormStart, occurrenceStart: args.occurrenceStart, masterStart, movedInstance, startTouched: args.startTouched, ruleChanged: args.ruleChanged, storedRule: args.storedRule })
      : null;
    if (start) putStartInBody(body, start);
  } else {
    applyStoredZoneToBody(body, args.occurrenceStart);
  }

  delete body.rrule;
  if (args.scope !== 'this' && (args.ruleChanged || args.storedRule)) {
    // An untouched repeat control whose date moved sends the rule shifted to follow the date.
    // The shift is read from the form date in the series zone, which the "all" series start (and
    // an untouched exception row's following start) can differ from.
    const movedInstance = isExceptionRow(args.row) ? args.row.recurrenceInstanceStart : null;
    const basis = originalFormStart
      ? shiftBasisForScope({ formStart: originalFormStart, occurrenceStart: args.occurrenceStart, masterStart, movedInstance })
      : null;
    const followingKey = args.scope === 'following' ? target.instanceStart ?? args.row.recurrenceInstanceStart : null;
    const effective = effectiveRuleForScope({
      storedRule: args.storedRule ?? null,
      builtRule: args.rule,
      ruleChanged: args.ruleChanged,
      occurrenceStart: basis?.occurrenceStart ?? args.occurrenceStart,
      effectiveStart: basis?.effectiveStart ?? null,
      following: args.scope === 'following' && masterStart !== null && followingKey !== null ? { masterStart, instanceKey: followingKey } : null,
    });
    if (effective.refuse !== null) return null;
    if (effective.rule !== null) body.rrule = effective.rule;
  }

  return { id: target.id, body };
}

/**
 * The parser's message when the rule a scoped save would send is refused against the start that save
 * would send (`scopedStartForScope`), or null when it parses. The rule shift itself is read from the
 * form date in the series zone, so a rule can be refused for one scope and valid for another.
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
  /** The opened row's instance key when it is an exception row, so "following" validates the start the PATCH sends. */
  movedInstance?: string | null;
}): string | null {
  if (args.scope === 'this') return null;
  const effective = scopedStartForScope({
    scope: args.scope,
    formStart: args.formStart,
    occurrenceStart: args.occurrenceStart,
    masterStart: args.masterStart,
    movedInstance: args.movedInstance ?? null,
    startTouched: args.startTouched,
    ruleChanged: args.ruleChanged,
    storedRule: args.storedRule,
  });
  if (!args.ruleChanged && args.storedRule) {
    if (args.occurrenceStart) {
      const basis = shiftBasisForScope({ formStart: args.formStart, occurrenceStart: args.occurrenceStart, masterStart: args.masterStart, movedInstance: args.movedInstance ?? null });
      const followingKey = args.scope === 'following' ? args.movedInstance ?? instanceKeyOf(args.occurrenceStart) : null;
      const shifted = effectiveRuleForScope({
        storedRule: args.storedRule,
        builtRule: args.rule,
        ruleChanged: false,
        occurrenceStart: basis.occurrenceStart,
        effectiveStart: basis.effectiveStart,
        following: args.scope === 'following' && args.masterStart !== null && followingKey !== null ? { masterStart: args.masterStart, instanceKey: followingKey } : null,
      });
      if (shifted.refuse !== null) return shifted.refuse;
      if (effective === null) return args.scope === 'all' && args.masterStart === null ? null : REFUSE_MESSAGE;
      if (shifted.rule !== null) return ruleProblemsAgainst(shifted.rule, effective, args.hasRoom);
    }
    return effective === null ? null : ruleProblemsAgainst(args.storedRule, effective, args.hasRoom);
  }
  if (effective === null || !args.ruleChanged) return null;
  return args.rule === null ? null : ruleProblemsAgainst(args.rule, effective, args.hasRoom);
}
