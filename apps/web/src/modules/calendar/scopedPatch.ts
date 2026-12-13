import type { EventResponse, PatchEventRequest } from '../../api/clients/calendar';
import type { SeriesStart } from '../../lib/rrule';
import { adjustRuleUntil } from '../../lib/rrule/until';
import { ruleProblemsAgainst, seriesStartDate } from './recurrenceRule';
import { isExceptionRow, scopeTargetFor, type SeriesRowRef, type SeriesScope } from './recurrenceScope';
import { addDays, applyStoredZoneToBody, daysBetween, followingStart, instanceSeriesStart, putStartInBody, seriesFormStart, shiftSeriesStartForAll, startInStoredZone } from './seriesStartShift';
import { wallClockToInstant } from '../../lib/zonedTime';
import { allStartAdjustmentForRule, REFUSE_MESSAGE } from './ruleShift';
import { baseWeekdaysFor, ruleForScope, startOnRuleDay, storedRuleForCrossing, storedRuleStart, touchedPartsOf, type SeriesRuleEdits } from './seriesRuleEdit';

export interface ResolvedScope {
  start: SeriesStart | null;
  /** The rule the PATCH carries, or null when it carries none. */
  rule: string | null;
  /** The readable refusal for this scope, or null. */
  refuse: string | null;
  carriesRule: boolean;
}

export interface ScopedPatchArgs {
  /** The form's request body, as a single-event save would send it. */
  body: PatchEventRequest;
  /** The occurrence being saved. */
  row: SeriesRowRef;
  scope: SeriesScope;
  /** The opened occurrence's own start, as the form showed it before any edit. "this" keeps it. */
  occurrenceStart: SeriesStart | null;
  /** The scope as `resolveRowScope` resolved it. Its start and rule are sent as given. */
  resolution: ResolvedScope | null;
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

function withStartDate(start: SeriesStart, date: string): SeriesStart {
  if (start.kind === 'timed') return { ...start, startLocal: `${date}T${start.startLocal.slice(11)}` };
  return { kind: 'allDay', startOn: date, endOn: addDays(date, daysBetween(start.startOn, start.endOn)) };
}

/**
 * One scope of one row resolved once: the start it sends (moved onto a chosen weekday when the
 * weekdays changed), the rule it carries, and its refusal. The PATCH, the validation, the room
 * checks and the previews all read this result, so they cannot disagree. The rule comes from the
 * per-part `edits` (`EMPTY_EDITS` when the repeat control was not touched), and the moved instance
 * and instance key are read from the row, as the form reads them.
 */
export function resolveRowScope(args: {
  row: SeriesRowRef;
  scope: SeriesScope;
  formStart: SeriesStart;
  occurrenceStart: SeriesStart | null;
  masterStart: SeriesStart | null;
  startTouched: boolean;
  storedRule: string | null;
  hasRoom: boolean;
  edits: SeriesRuleEdits;
  viewerTimeZone?: string | null;
}): ResolvedScope {
  if (args.scope === 'this') {
    return { start: startInStoredZone(args.formStart, args.occurrenceStart), rule: null, refuse: null, carriesRule: false };
  }
  const movedInstance = isExceptionRow(args.row) ? args.row.recurrenceInstanceStart : null;
  const instanceKey = scopeTargetFor(args.row, args.scope).instanceStart ?? movedInstance ?? instanceKeyOf(args.occurrenceStart);
  const basis = shiftBasisForScope({ formStart: args.formStart, occurrenceStart: args.occurrenceStart, masterStart: args.masterStart, movedInstance });
  const basisOccurrence = basis.occurrenceStart ?? args.occurrenceStart;
  const shiftedStored = args.storedRule !== null
    ? storedRuleForCrossing({
        storedRule: args.storedRule,
        formStart: args.formStart,
        openedStart: args.occurrenceStart,
        oldStart: args.masterStart ?? basisOccurrence,
        viewerTimeZone: args.viewerTimeZone,
        startTouched: args.startTouched,
      })
    : null;
  const stored = shiftedStored?.rule ?? null;
  const endMoved = shiftedStored?.endMoved ?? false;

  let touchedAny = false;
  let weekdaysTouched = false;
  let moveStartToChosenWeekday = false;
  let chosenWeekdays: readonly number[] = [];
  let baseWeekdays: readonly number[] = [];
  if (stored !== null && basisOccurrence !== null) {
    baseWeekdays = baseWeekdaysFor({ storedRule: stored, occurrenceStart: basisOccurrence, formStart: basis.effectiveStart });
    const touched = touchedPartsOf({ storedRule: stored, edits: args.edits, baseWeekdays, occurrenceStart: basisOccurrence });
    touchedAny = touched.any;
    weekdaysTouched = touched.weekdays;
    moveStartToChosenWeekday = touched.weekdays || (touched.freq && touched.chosenFreq === 'weekly');
    chosenWeekdays = touched.chosenWeekdays;
  }

  // The scope start before it moves onto a chosen weekday: "following" from the form, "all" shifted from the master.
  let pre: SeriesStart | null;
  if (args.scope === 'following') {
    pre = followingStart({ formStart: args.formStart, occurrenceStart: args.occurrenceStart, masterStart: args.masterStart, movedInstance });
  } else {
    pre = shiftSeriesStartForAll({ formStart: args.formStart, occurrenceStart: args.occurrenceStart, masterStart: args.masterStart, touched: args.startTouched });
    if (pre !== null && args.startTouched && stored !== null && args.occurrenceStart !== null && args.masterStart !== null && basisOccurrence !== null) {
      const shiftedBase = movedInstance !== null && basis.occurrenceStart !== args.occurrenceStart
        ? shiftSeriesStartForAll({ formStart: basis.effectiveStart, occurrenceStart: basisOccurrence, masterStart: args.masterStart, touched: true })
        : pre;
      if (shiftedBase === null) {
        pre = null;
      } else {
        const occurrenceDate = seriesStartDate(startInStoredZone(basisOccurrence, args.masterStart, basisOccurrence));
        const formDate = seriesStartDate(basis.effectiveStart);
        const adjustment = allStartAdjustmentForRule({ storedRule: stored, occurrenceDate, formDate, masterDate: seriesStartDate(args.masterStart) });
        if (adjustment.kind === 'date') pre = withStartDate(shiftedBase, adjustment.date);
        else if (adjustment.kind === 'refuse' && weekdaysTouched) {
          // The plain shift lands outside the chosen weekdays, so the series starts on the master's date plus the whole weeks of the move.
          const wholeWeeks = Math.trunc(daysBetween(occurrenceDate, formDate) / 7) * 7;
          pre = withStartDate(shiftedBase, addDays(seriesStartDate(args.masterStart), wholeWeeks));
        } else if (adjustment.kind === 'refuse' && touchedAny) pre = shiftedBase;
        else if (adjustment.kind === 'refuse') pre = null;
        else pre = shiftedBase;
      }
    }
  }

  let ruleToSend: string | null = null;
  let hardRefuse: string | null = null;
  if (pre !== null && stored !== null && basisOccurrence !== null) {
    const built = ruleForScope({ storedRule: stored, endMoved, edits: args.edits, baseWeekdays, scope: args.scope, scopeStart: pre, basisOccurrenceStart: basisOccurrence, basisFormStart: basis.effectiveStart, masterStart: args.masterStart, instanceKey });
    if (built.kind === 'refuse') hardRefuse = built.message;
    else if (built.kind === 'rule') ruleToSend = built.rule;
  }

  const start = pre === null ? null : startOnRuleDay({ start: pre, weekdays: chosenWeekdays, apply: moveStartToChosenWeekday });
  let refuse: string | null = null;
  if (hardRefuse !== null) refuse = hardRefuse;
  else if (start === null) refuse = args.scope === 'all' && args.masterStart === null ? null : REFUSE_MESSAGE;
  else if (ruleToSend !== null) refuse = ruleProblemsAgainst(ruleToSend, start, args.hasRoom);
  else if (!touchedAny && stored !== null) {
    const judged = basisOccurrence !== null
      ? (adjustRuleUntil(stored, storedRuleStart({ scope: args.scope, basisOccurrenceStart: basisOccurrence, masterStart: args.masterStart }), start) ?? stored)
      : stored;
    refuse = ruleProblemsAgainst(judged, start, args.hasRoom);
  }
  return { start, rule: ruleToSend, refuse, carriesRule: ruleToSend !== null };
}

/**
 * The PATCH a scoped save sends, from the resolution `resolveRowScope` made for its scope.
 * "this" never carries a rule (edit.rs refuses one), and the rule is sent only when this scope
 * carries one, so the server keeps the series' stored count or end otherwise. Null only when the
 * scope has no start to send: the occurrence's start must never stand in for the series start.
 * A refusal (the rule parser, a room) does not stop the PATCH; the caller shows it instead.
 */
export function scopedPatchRequest(args: ScopedPatchArgs): ScopedPatch | null {
  const target = scopeTargetFor(args.row, args.scope);
  const body: PatchEventRequest = { ...args.body, editScope: target.editScope };
  delete body.instanceStart;
  if (target.instanceStart !== null) body.instanceStart = target.instanceStart;
  delete body.rrule;

  if (args.scope === 'this') {
    applyStoredZoneToBody(body, args.occurrenceStart);
    return { id: target.id, body };
  }

  const { resolution } = args;
  if (resolution === null || resolution.start === null) return null;
  if (args.scope === 'all') body.isAllDay = resolution.start.kind === 'allDay';
  putStartInBody(body, resolution.start);
  if (resolution.rule !== null) body.rrule = resolution.rule;
  return { id: target.id, body };
}
