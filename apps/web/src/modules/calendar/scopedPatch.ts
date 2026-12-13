import type { EventResponse, PatchEventRequest } from '../../api/clients/calendar';
import type { SeriesStart } from '../../lib/rrule';
import { ruleProblemsAgainst, seriesStartDate } from './recurrenceRule';
import { isExceptionRow, scopeTargetFor, type SeriesRowRef, type SeriesScope } from './recurrenceScope';
import { addDays, applyStoredZoneToBody, daysBetween, followingStart, instanceSeriesStart, putStartInBody, seriesFormStart, seriesStartOfBody, shiftSeriesStartForAll, startInStoredZone } from './seriesStartShift';
import { wallClockToInstant } from '../../lib/zonedTime';
import { allStartAdjustmentForRule, REFUSE_MESSAGE, ruleParts } from './ruleShift';
import { baseWeekdaysFor, EMPTY_EDITS, plainWeekdaysOfRule, ruleForScope, sameWeekdaySet, startOnRuleDay, touchedPartsOf, type SeriesRuleEdits } from './seriesRuleEdit';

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
  /** Per-part edits from the repeat control; when present they, not `rule`, decide the rule sent. */
  edits?: SeriesRuleEdits | null;
  /** A scope already resolved by the caller (see resolveScopeFor): its start and rule are sent as given. */
  resolution?: { start: SeriesStart; rule: string | null } | null;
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

/** Whether a changed weekly rule's weekdays differ from the stored ones (or there are none to compare). */
function derivedWeekdayChange(rule: string | null, storedRule: string | null): { apply: boolean; weekdays: number[] } {
  if (rule === null || ruleParts(rule).get('FREQ') !== 'WEEKLY') return { apply: false, weekdays: [] };
  const weekdays = plainWeekdaysOfRule(rule);
  if (weekdays === null) return { apply: false, weekdays: [] };
  if (storedRule === null || ruleParts(storedRule).get('FREQ') !== 'WEEKLY') return { apply: true, weekdays };
  const storedWeekdays = plainWeekdaysOfRule(storedRule);
  if (storedWeekdays === null) return { apply: true, weekdays };
  return { apply: !sameWeekdaySet(weekdays, storedWeekdays), weekdays };
}

export interface ResolvedScope {
  start: SeriesStart | null;
  /** The rule the PATCH carries, or null when it carries none. */
  rule: string | null;
  /** The readable refusal for this scope, or null. */
  refuse: string | null;
  carriesRule: boolean;
  /** The following count still needs the master to recount the tail. */
  recountPending: boolean;
  /** The PATCH cannot be built at all (refused shift, or "all" without a start). */
  blockPatch: boolean;
}

/**
 * One scope resolved once: the start it sends (after rule 7), the rule it carries, and its
 * refusal. The PATCH, the validation, the room checks and the previews all read this result,
 * so they cannot disagree. With per-part `edits` the rule comes from seriesRuleEdit.ts; without
 * them the caller's built `legacyRule` is the rule a changed control picked, and an untouched
 * control moves the stored rule with the date as before.
 */
export function resolveScopeFor(args: {
  scope: SeriesScope;
  formStart: SeriesStart;
  occurrenceStart: SeriesStart | null;
  masterStart: SeriesStart | null;
  movedInstance: string | null;
  startTouched: boolean;
  storedRule?: string | null;
  hasRoom: boolean;
  edits?: SeriesRuleEdits | null;
  legacyRule?: string | null;
  legacyRuleChanged?: boolean;
  instanceKey?: string | null;
}): ResolvedScope {
  if (args.scope === 'this') {
    return { start: startInStoredZone(args.formStart, args.occurrenceStart), rule: null, refuse: null, carriesRule: false, recountPending: false, blockPatch: false };
  }
  const stored = args.storedRule ?? null;
  const basis = shiftBasisForScope({ formStart: args.formStart, occurrenceStart: args.occurrenceStart, masterStart: args.masterStart, movedInstance: args.movedInstance });
  const basisOccurrence = basis.occurrenceStart ?? args.occurrenceStart;

  let touchedAny = false;
  let weekdaysTouched = false;
  let applyRule7 = false;
  let chosenWeekdays: readonly number[] = [];
  let baseWeekdays: readonly number[] = [];
  if (args.edits && stored !== null && basisOccurrence !== null) {
    baseWeekdays = baseWeekdaysFor({ storedRule: stored, occurrenceStart: basisOccurrence, formStart: basis.effectiveStart });
    const touched = touchedPartsOf({ storedRule: stored, edits: args.edits, baseWeekdays, occurrenceStart: basisOccurrence });
    touchedAny = touched.any;
    weekdaysTouched = touched.weekdays;
    applyRule7 = touched.weekdays || (touched.freq && touched.chosenFreq === 'weekly');
    chosenWeekdays = touched.chosenWeekdays;
  } else if (args.legacyRuleChanged) {
    touchedAny = true;
    const derived = derivedWeekdayChange(args.legacyRule ?? null, stored);
    weekdaysTouched = derived.apply;
    applyRule7 = derived.apply;
    chosenWeekdays = derived.weekdays;
  }

  // The scope start before rule 7: "following" from the form, "all" shifted from the master.
  let pre: SeriesStart | null;
  if (args.scope === 'following') {
    pre = followingStart({ formStart: args.formStart, occurrenceStart: args.occurrenceStart, masterStart: args.masterStart, movedInstance: args.movedInstance });
  } else {
    pre = shiftSeriesStartForAll({ formStart: args.formStart, occurrenceStart: args.occurrenceStart, masterStart: args.masterStart, touched: args.startTouched });
    if (pre !== null && args.startTouched && stored !== null && args.occurrenceStart !== null && args.masterStart !== null && basisOccurrence !== null) {
      const shiftedBase = args.movedInstance !== null && basis.occurrenceStart !== args.occurrenceStart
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
          // Rule 7's fallback: the master's date plus the whole weeks of the move, not the plain shift.
          const wholeWeeks = Math.trunc(daysBetween(occurrenceDate, formDate) / 7) * 7;
          pre = withStartDate(shiftedBase, addDays(seriesStartDate(args.masterStart), wholeWeeks));
        } else if (adjustment.kind === 'refuse' && touchedAny) pre = shiftedBase;
        else if (adjustment.kind === 'refuse') pre = null;
        else pre = shiftedBase;
      }
    }
  }

  const instanceKey = args.instanceKey ?? args.movedInstance ?? instanceKeyOf(args.occurrenceStart);
  let ruleToSend: string | null = null;
  let hardRefuse: string | null = null;
  let recountPending = false;
  if (pre !== null) {
    const edits = args.edits && stored !== null && basisOccurrence !== null ? args.edits : null;
    if (edits !== null && stored !== null && basisOccurrence !== null) {
      const built = ruleForScope({ storedRule: stored, edits, baseWeekdays, scope: args.scope, scopeStart: pre, basisOccurrenceStart: basisOccurrence, basisFormStart: basis.effectiveStart, masterStart: args.masterStart, instanceKey });
      if (built.kind === 'refuse') hardRefuse = built.message;
      else if (built.kind === 'rule') { ruleToSend = built.rule; recountPending = built.recountPending; }
    } else if (!args.legacyRuleChanged && stored !== null && basisOccurrence !== null) {
      const built = ruleForScope({ storedRule: stored, edits: EMPTY_EDITS, baseWeekdays: baseWeekdaysFor({ storedRule: stored, occurrenceStart: basisOccurrence, formStart: basis.effectiveStart }), scope: args.scope, scopeStart: pre, basisOccurrenceStart: basisOccurrence, basisFormStart: basis.effectiveStart, masterStart: args.masterStart, instanceKey });
      if (built.kind === 'refuse') hardRefuse = built.message;
      else if (built.kind === 'rule') { ruleToSend = built.rule; recountPending = built.recountPending; }
    } else if (args.legacyRuleChanged) {
      ruleToSend = args.legacyRule ?? null;
    }
  }

  const start = pre === null ? null : startOnRuleDay({ start: pre, weekdays: chosenWeekdays, apply: applyRule7 });
  let refuse: string | null = null;
  if (hardRefuse !== null) refuse = hardRefuse;
  else if (start === null) refuse = args.scope === 'all' && args.masterStart === null ? null : REFUSE_MESSAGE;
  else if (ruleToSend !== null) refuse = ruleProblemsAgainst(ruleToSend, start, args.hasRoom);
  else if (!touchedAny && stored !== null) refuse = ruleProblemsAgainst(stored, start, args.hasRoom);
  return { start, rule: ruleToSend, refuse, carriesRule: ruleToSend !== null, recountPending, blockPatch: hardRefuse !== null || start === null };
}

/**
 * The one start a scoped save sends for `scope`, in the series zone, after rule 7. Null only
 * for "all" when no series start can be built, or its rule cannot move without guessing.
 * `changedRule` is the rule the control picked for this scope; `edits` supersedes it.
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
  edits?: SeriesRuleEdits | null;
  changedRule?: string | null;
}): SeriesStart | null {
  return resolveScopeFor({
    scope: args.scope,
    formStart: args.formStart,
    occurrenceStart: args.occurrenceStart,
    masterStart: args.masterStart,
    movedInstance: args.movedInstance,
    startTouched: args.startTouched,
    storedRule: args.storedRule,
    hasRoom: false,
    edits: args.edits ?? null,
    legacyRule: args.changedRule ?? null,
    legacyRuleChanged: args.edits ? undefined : args.ruleChanged,
    instanceKey: args.movedInstance,
  }).start;
}

/**
 * The PATCH a scoped save sends. "this" never carries a rule (edit.rs refuses one), and the rule
 * is sent only when this scope carries one, so the server keeps the series' stored count or end
 * otherwise. Null when "all" has no series start to send: the occurrence's start must never
 * stand in for it, or when the scope's rule is refused outright.
 */
export function scopedPatchRequest(args: ScopedPatchArgs): ScopedPatch | null {
  if (args.scope === 'all' && args.master === null) return null;
  const target = scopeTargetFor(args.row, args.scope);
  const body: PatchEventRequest = { ...args.body, editScope: target.editScope };
  delete body.instanceStart;
  if (target.instanceStart !== null) body.instanceStart = target.instanceStart;
  delete body.rrule;

  if (args.scope === 'this') {
    applyStoredZoneToBody(body, args.occurrenceStart);
    return { id: target.id, body };
  }

  const masterStart = args.master ? masterSeriesStart(args.master) : null;
  let start: SeriesStart | null = null;
  let ruleToSend: string | null = null;
  if (args.resolution) {
    start = args.resolution.start;
    ruleToSend = args.resolution.rule;
  } else {
    const originalFormStart = seriesStartOfBody(args.body);
    if (originalFormStart === null) return args.scope === 'all' ? null : { id: target.id, body };
    const resolved = resolveScopeFor({
      scope: args.scope,
      formStart: originalFormStart,
      occurrenceStart: args.occurrenceStart,
      masterStart,
      movedInstance: isExceptionRow(args.row) ? args.row.recurrenceInstanceStart : null,
      startTouched: args.startTouched,
      storedRule: args.storedRule,
      hasRoom: false,
      edits: args.edits ?? null,
      legacyRule: args.rule,
      legacyRuleChanged: args.ruleChanged,
      instanceKey: target.instanceStart,
    });
    if (resolved.blockPatch || resolved.start === null) return null;
    start = resolved.start;
    ruleToSend = resolved.rule;
  }
  if (args.scope === 'all') {
    body.isAllDay = start.kind === 'allDay';
    putStartInBody(body, start);
  } else {
    putStartInBody(body, start);
  }
  if (ruleToSend !== null) body.rrule = ruleToSend;
  return { id: target.id, body };
}

/**
 * The parser's message when the rule a scoped save would send is refused against the start that
 * save sends, or null when it parses.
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
  storedRule?: string | null;
  movedInstance?: string | null;
  edits?: SeriesRuleEdits | null;
}): string | null {
  if (args.scope === 'this') return null;
  const instanceKey = args.scope === 'following' ? (args.movedInstance ?? instanceKeyOf(args.occurrenceStart)) : null;
  return resolveScopeFor({
    scope: args.scope,
    formStart: args.formStart,
    occurrenceStart: args.occurrenceStart,
    masterStart: args.masterStart,
    movedInstance: args.movedInstance ?? null,
    startTouched: args.startTouched,
    storedRule: args.storedRule,
    hasRoom: args.hasRoom,
    edits: args.edits ?? null,
    legacyRule: args.rule,
    legacyRuleChanged: args.ruleChanged,
    instanceKey,
  }).refuse;
}
