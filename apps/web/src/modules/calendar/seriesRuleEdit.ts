import type { SeriesStart } from '../../lib/rrule';
import { addDays as addCivilDays, formatIsoDate, parseIsoDate } from '../../lib/rrule/date';
import { adjustRuleUntil, lastDayOfUntil, untilForDate } from '../../lib/rrule/until';
import { isoWeekdayOf, seriesStartDate, MAX_REPEAT_COUNT, type RepeatEnd, type RepeatFreq, type RepeatState } from './recurrenceRule';
import { occurrencesBefore, rebuildRule, ruleParts, shiftRuleForStart, REFUSE_MESSAGE } from './ruleShift';
import { addDays, dateInZone, daysBetween, showsOpenedStart } from './seriesStartShift';

// Editing the repeat rule of an existing series, per part. The form does not hold a copy of the
// whole control state: it holds what the user chose for each part (frequency, interval, end, and
// the weekdays added to or removed from the base weekdays), so moving the date can re-base the
// chips without freezing a part the user already touched.

export interface SeriesRuleEdits {
  freq?: RepeatFreq;
  interval?: number;
  end?: RepeatEnd;
  addedWeekdays: readonly number[];
  removedWeekdays: readonly number[];
  /** The base weekdays when a weekday was last picked or cleared; a later date move can swap one of them. */
  pickedOver?: readonly number[];
}

export const EMPTY_EDITS: SeriesRuleEdits = { addedWeekdays: [], removedWeekdays: [] };

const FREQ_BY_CODE: Record<string, RepeatFreq> = { DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly', YEARLY: 'yearly' };
const FREQ_CODE: Record<Exclude<RepeatFreq, 'none'>, string> = { daily: 'DAILY', weekly: 'WEEKLY', monthly: 'MONTHLY', yearly: 'YEARLY' };
const WEEKDAY_CODES = ['', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const CODE_WEEKDAYS: Record<string, number | undefined> = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7 };

export function storedFreqOf(storedRule: string): RepeatFreq {
  return FREQ_BY_CODE[ruleParts(storedRule).get('FREQ') ?? ''] ?? 'none';
}

function storedIntervalOf(storedRule: string): number {
  return Number(ruleParts(storedRule).get('INTERVAL') ?? '1');
}

/** The plain weekdays of a rule's BYDAY, or null when it has none or carries an ordinal. */
export function plainWeekdaysOfRule(rule: string): number[] | null {
  const raw = ruleParts(rule).get('BYDAY');
  if (raw === undefined) return null;
  const out: number[] = [];
  for (const code of raw.split(',')) {
    const weekday = CODE_WEEKDAYS[code];
    if (weekday === undefined) return null;
    out.push(weekday);
  }
  return out;
}

export function sameWeekdaySet(a: readonly number[], b: readonly number[]): boolean {
  const sa = [...new Set(a)].sort((x, y) => x - y);
  const sb = [...new Set(b)].sort((x, y) => x - y);
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}

/**
 * The UNTIL date the control shows, read in the series zone: the last day an occurrence can
 * start on, which is the day before the UNTIL wall date when the UNTIL instant falls earlier
 * in the day than the series start time. Null when the rule has no UNTIL.
 */
export function untilDisplayDate(storedRule: string, occurrenceStart: SeriesStart): string | null {
  const until = ruleParts(storedRule).get('UNTIL');
  if (until === undefined) return null;
  const day = lastDayOfUntil(until, occurrenceStart);
  return day ? formatIsoDate(day) : null;
}

/** The stored end as the control reads it (UNTIL as its shown date in the series zone). */
export function storedEndOf(storedRule: string, occurrenceStart: SeriesStart): RepeatEnd {
  const parts = ruleParts(storedRule);
  if (parts.has('COUNT')) return { kind: 'count', count: Number(parts.get('COUNT')) };
  if (parts.has('UNTIL')) {
    const date = untilDisplayDate(storedRule, occurrenceStart);
    if (date !== null) return { kind: 'until', date };
  }
  return { kind: 'never' };
}

export interface StoredRuleForCrossing {
  rule: string;
  /** True when UNTIL moved because the start crossed midnight only in the series zone. */
  endMoved: boolean;
}

/**
 * Stored rule used as the edit base: when the form start crosses midnight only in the series
 * zone, moves an UNTIL rule's last day by that difference at `oldStart`'s time and zone.
 */
export function storedRuleForCrossing(args: {
  storedRule: string;
  formStart: SeriesStart;
  openedStart: SeriesStart | null;
  oldStart?: SeriesStart | null;
  viewerTimeZone?: string | null;
  startTouched?: boolean;
}): StoredRuleForCrossing {
  if (args.startTouched === false) return { rule: args.storedRule, endMoved: false };
  const parts = args.storedRule.split(';');
  const untilIdx = parts.findIndex((p) => p.startsWith('UNTIL='));
  if (untilIdx === -1) return { rule: args.storedRule, endMoved: false };
  const { formStart, openedStart } = args;
  if (openedStart === null || openedStart.kind === 'allDay' || showsOpenedStart(formStart, openedStart)) {
    return { rule: args.storedRule, endMoved: false };
  }
  const viewerZone = formStart.kind === 'timed' ? formStart.timeZone : (args.viewerTimeZone ?? null);
  // A row edited on its own can carry another zone than its series; the series start moves in the series' own.
  const seriesZone = args.oldStart?.kind === 'timed' ? args.oldStart.timeZone : openedStart.timeZone;
  const formInSeries = formStart.kind === 'allDay' ? formStart.startOn : dateInZone(formStart, seriesZone);
  const formInViewer = formStart.kind === 'allDay' ? formStart.startOn : dateInZone(formStart, viewerZone);
  const crossing =
    daysBetween(dateInZone(openedStart, seriesZone), formInSeries) -
    daysBetween(dateInZone(openedStart, viewerZone), formInViewer);
  if (crossing === 0) return { rule: args.storedRule, endMoved: false };
  const basisStart = args.oldStart ?? openedStart;
  const lastDay = lastDayOfUntil(parts[untilIdx].slice(6), basisStart);
  if (!lastDay) return { rule: args.storedRule, endMoved: false };
  const nextUntil = untilForDate(addCivilDays(lastDay, crossing), basisStart);
  if (!nextUntil) return { rule: args.storedRule, endMoved: false };
  const nextParts = [...parts];
  nextParts[untilIdx] = `UNTIL=${nextUntil}`;
  const rule = nextParts.join(';');
  return { rule, endMoved: rule !== args.storedRule };
}

/**
 * The weekdays the chips show before any weekday edit: for a weekly rule with BYDAY, its
 * weekdays shifted to the form's current date (unshifted when the shift refuses); otherwise
 * the weekday of the form's current date in the series zone. Neither needs the master.
 */
export function baseWeekdaysFor(args: {
  storedRule: string;
  occurrenceStart: SeriesStart;
  formStart: SeriesStart;
}): number[] {
  const parts = ruleParts(args.storedRule);
  if (parts.get('FREQ') === 'WEEKLY' && parts.has('BYDAY')) {
    const stored = plainWeekdaysOfRule(args.storedRule);
    if (stored !== null) {
      const shifted = shiftRuleForStart(args.storedRule, args.occurrenceStart, args.formStart);
      if (shifted.kind === 'shifted') return plainWeekdaysOfRule(shifted.rule) ?? stored;
      return stored;
    }
  }
  return [isoWeekdayOf(seriesStartDate(args.formStart))];
}

export function chosenWeekdaysOf(edits: SeriesRuleEdits, baseWeekdays: readonly number[]): number[] {
  const chosen = new Set(baseWeekdays.filter((w) => !edits.removedWeekdays.includes(w)));
  for (const w of edits.addedWeekdays) chosen.add(w);
  // A date move swaps a base day for another: a cleared day stays cleared on its new weekday,
  // and a day that lands on a picked one stays where it was, so no chosen day disappears.
  const pickedOver = edits.pickedOver ?? baseWeekdays;
  const left = pickedOver.filter((w) => !baseWeekdays.includes(w));
  const arrived = baseWeekdays.filter((w) => !pickedOver.includes(w));
  if (arrived.some((w) => edits.addedWeekdays.includes(w))) {
    for (const w of left) if (!edits.removedWeekdays.includes(w)) chosen.add(w);
  } else if (left.length > 0 && left.every((w) => edits.removedWeekdays.includes(w))) {
    for (const w of arrived) chosen.delete(w);
  }
  return [...chosen].filter((w) => w >= 1 && w <= 7).sort((a, b) => a - b);
}

/**
 * The edits after the control showed `shown` and the user left it at `next`. Days are kept against the
 * base of the first pick, so a pick between two date moves changes nothing else. Clearing a base day,
 * clicking the day the move replaced, or a result that base cannot express starts again from the current base.
 */
export function pickWeekdays(edits: SeriesRuleEdits, baseWeekdays: readonly number[], next: readonly number[]): SeriesRuleEdits {
  // Back to the base days: nothing is picked any more, so a later pick must not count from an older base.
  if (sameWeekdaySet(next, baseWeekdays)) return { ...edits, addedWeekdays: [], removedWeekdays: [], pickedOver: undefined };
  const shown = chosenWeekdaysOf(edits, baseWeekdays);
  const cleared = shown.filter((w) => !next.includes(w));
  const carried = {
    ...edits,
    addedWeekdays: [...edits.addedWeekdays.filter((w) => !cleared.includes(w)), ...next.filter((w) => !shown.includes(w) && !edits.removedWeekdays.includes(w))],
    removedWeekdays: edits.removedWeekdays.filter((w) => !next.includes(w)),
  };
  const clicked = [...cleared, ...next.filter((w) => !shown.includes(w))];
  const replacedClicked = clicked.some((w) => edits.pickedOver?.includes(w) && !baseWeekdays.includes(w));
  if (edits.pickedOver && !replacedClicked && cleared.every((w) => edits.addedWeekdays.includes(w)) && sameWeekdaySet(chosenWeekdaysOf(carried, baseWeekdays), next)) return carried;
  return {
    ...edits,
    addedWeekdays: next.filter((w) => !baseWeekdays.includes(w)),
    removedWeekdays: baseWeekdays.filter((w) => !next.includes(w)),
    pickedOver: baseWeekdays,
  };
}

export interface TouchedParts {
  freq: boolean;
  interval: boolean;
  end: boolean;
  weekdays: boolean;
  any: boolean;
  chosenFreq: RepeatFreq;
  chosenInterval: number;
  chosenEnd: RepeatEnd;
  chosenWeekdays: number[];
  storedFreq: RepeatFreq;
  storedEnd: RepeatEnd;
}

export function sameEnd(a: RepeatEnd, b: RepeatEnd): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'count' && b.kind === 'count') return a.count === b.count;
  if (a.kind === 'until' && b.kind === 'until') return a.date === b.date;
  return true;
}

/** Which parts differ from their base. Weekdays count only while the chosen frequency is weekly. */
export function touchedPartsOf(args: {
  storedRule: string;
  edits: SeriesRuleEdits;
  baseWeekdays: readonly number[];
  occurrenceStart: SeriesStart;
}): TouchedParts {
  const storedFreq = storedFreqOf(args.storedRule);
  const storedEnd = storedEndOf(args.storedRule, args.occurrenceStart);
  const chosenFreq = args.edits.freq ?? storedFreq;
  const chosenInterval = args.edits.interval ?? storedIntervalOf(args.storedRule);
  const chosenEnd = args.edits.end ?? storedEnd;
  const chosenWeekdays = chosenWeekdaysOf(args.edits, args.baseWeekdays);
  const freq = chosenFreq !== storedFreq;
  const interval = chosenInterval !== storedIntervalOf(args.storedRule);
  const end = !sameEnd(chosenEnd, storedEnd);
  const weekdays = chosenFreq === 'weekly' && !sameWeekdaySet(chosenWeekdays, args.baseWeekdays);
  return { freq, interval, end, weekdays, any: freq || interval || end || weekdays, chosenFreq, chosenInterval, chosenEnd, chosenWeekdays, storedFreq, storedEnd };
}

/** The state the repeat control shows for a series edit. */
export function displayStateOf(args: {
  storedRule: string;
  edits: SeriesRuleEdits;
  baseWeekdays: readonly number[];
  occurrenceStart: SeriesStart;
}): RepeatState {
  const touched = touchedPartsOf(args);
  return { freq: touched.chosenFreq, interval: touched.chosenInterval, weekdays: touched.chosenWeekdays, end: touched.chosenEnd };
}

export type RuleForScope =
  | { kind: 'rule'; rule: string }
  | { kind: 'none' }
  | { kind: 'refuse'; message: string };

/** A touched UNTIL date written at the scope start's time of day (plain date for all-day). */
function untilValueFor(date: string, scopeStart: SeriesStart): string | null {
  const parsed = parseIsoDate(date);
  return parsed ? untilForDate(parsed, scopeStart) : null;
}

export function storedRuleStart(args: {
  scope: 'following' | 'all';
  basisOccurrenceStart: SeriesStart;
  masterStart: SeriesStart | null;
}): SeriesStart {
  if (args.scope === 'all') return args.masterStart ?? args.basisOccurrenceStart;
  if (args.masterStart?.kind === 'timed' && args.basisOccurrenceStart.kind === 'timed') {
    return {
      ...args.masterStart,
      startLocal: `${args.basisOccurrenceStart.startLocal.slice(0, 10)}T${args.masterStart.startLocal.slice(11)}`,
    };
  }
  return args.basisOccurrenceStart;
}

function recountFollowing(args: {
  parts: Map<string, string>;
  storedRule: string;
  masterStart: SeriesStart | null;
  instanceKey: string | null;
}): RuleForScope | { parts: Map<string, string> } {
  const countRaw = ruleParts(args.storedRule).get('COUNT');
  if (countRaw === undefined) return { parts: args.parts };
  if (args.masterStart === null || args.instanceKey === null) {
    // Without the master the tail cannot be recounted yet; the count stays as a placeholder
    // so the rule can still be judged from the opened occurrence.
    return { parts: args.parts };
  }
  const before = occurrencesBefore(args.storedRule, args.masterStart, args.instanceKey);
  if (before === null) return { parts: args.parts };
  const remaining = Number(countRaw) - before;
  if (!Number.isInteger(remaining) || remaining < 1) return { kind: 'refuse', message: REFUSE_MESSAGE };
  args.parts.set('COUNT', String(remaining));
  return { parts: args.parts };
}

/**
 * The rule one scope sends: the stored rule plus the touched parts, for the scope start given
 * (before the weekday move). With no part touched there is no rule, except the
 * moved-date shift of ruleShift.ts. A refusal is the shift's message, or the count message.
 */
export function ruleForScope(args: {
  storedRule: string;
  endMoved?: boolean;
  edits: SeriesRuleEdits;
  baseWeekdays: readonly number[];
  scope: 'following' | 'all';
  scopeStart: SeriesStart;
  basisOccurrenceStart: SeriesStart;
  basisFormStart: SeriesStart;
  masterStart: SeriesStart | null;
  instanceKey: string | null;
}): RuleForScope {
  const touched = touchedPartsOf({
    storedRule: args.storedRule,
    edits: args.edits,
    baseWeekdays: args.baseWeekdays,
    occurrenceStart: args.basisOccurrenceStart,
  });
  const shifted = shiftRuleForStart(args.storedRule, args.basisOccurrenceStart, args.basisFormStart);

  if (!touched.any) {
    if (shifted.kind === 'unchanged' && !args.endMoved) return { kind: 'none' };
    if (shifted.kind === 'refuse') return { kind: 'refuse', message: shifted.message };
    let rule = shifted.kind === 'shifted' ? shifted.rule : args.storedRule;
    const parts = ruleParts(rule);
    if (args.scope === 'following') {
      const recounted = recountFollowing({ parts, storedRule: args.storedRule, masterStart: args.masterStart, instanceKey: args.instanceKey });
      if ('kind' in recounted) return recounted;
      rule = rebuildRule(recounted.parts, {});
    }
    const oldStart = storedRuleStart(args);
    return { kind: 'rule', rule: adjustRuleUntil(rule, oldStart, args.scopeStart) ?? rule };
  }

  if (touched.chosenFreq === 'none') return { kind: 'none' };
  if (touched.chosenFreq === 'weekly' && touched.chosenWeekdays.length === 0) {
    return { kind: 'refuse', message: 'Choose at least one weekday.' };
  }
  if (touched.end && touched.chosenEnd.kind === 'count') {
    const count = touched.chosenEnd.count;
    if (!Number.isInteger(count) || count < 1 || count > MAX_REPEAT_COUNT) {
      return { kind: 'refuse', message: `Enter an occurrence count from 1 to ${MAX_REPEAT_COUNT}.` };
    }
  }

  const parts = ruleParts(args.storedRule);
  parts.set('FREQ', FREQ_CODE[touched.chosenFreq]);
  if (touched.chosenInterval === 1) parts.delete('INTERVAL');
  else parts.set('INTERVAL', String(touched.chosenInterval));

  // Day parts.
  if (touched.freq && touched.chosenFreq === 'weekly') {
    parts.set('BYDAY', touched.chosenWeekdays.map((w) => WEEKDAY_CODES[w]).join(','));
    parts.delete('BYMONTHDAY');
  } else if (touched.freq && touched.chosenFreq === 'monthly') {
    parts.set('BYMONTHDAY', String(Number(seriesStartDate(args.scopeStart).slice(8, 10))));
    parts.delete('BYDAY');
  } else if (touched.freq) {
    parts.delete('BYDAY');
    parts.delete('BYMONTHDAY');
  } else if (touched.weekdays) {
    parts.set('BYDAY', touched.chosenWeekdays.map((w) => WEEKDAY_CODES[w]).join(','));
    parts.delete('BYMONTHDAY');
  } else {
    if (shifted.kind === 'refuse') return { kind: 'refuse', message: shifted.message };
    const source = shifted.kind === 'shifted' ? ruleParts(shifted.rule) : ruleParts(args.storedRule);
    if (source.has('BYDAY')) parts.set('BYDAY', source.get('BYDAY') as string);
    else parts.delete('BYDAY');
    if (source.has('BYMONTHDAY')) parts.set('BYMONTHDAY', source.get('BYMONTHDAY') as string);
    else parts.delete('BYMONTHDAY');
  }

  // End.
  if (touched.end) {
    parts.delete('COUNT');
    parts.delete('UNTIL');
    if (touched.chosenEnd.kind === 'count') {
      parts.set('COUNT', String(touched.chosenEnd.count));
    } else if (touched.chosenEnd.kind === 'until') {
      const until = untilValueFor(touched.chosenEnd.date, args.scopeStart);
      if (until === null) return { kind: 'refuse', message: 'Choose a valid end date.' };
      parts.set('UNTIL', until);
    }
    return { kind: 'rule', rule: rebuildRule(parts, {}) };
  }
  if (args.scope === 'following') {
    const recounted = recountFollowing({ parts, storedRule: args.storedRule, masterStart: args.masterStart, instanceKey: args.instanceKey });
    if ('kind' in recounted) return recounted;
  }
  const rebuilt = rebuildRule(parts, {});
  const oldStart = storedRuleStart(args);
  return { kind: 'rule', rule: adjustRuleUntil(rebuilt, oldStart, args.scopeStart) ?? rebuilt };
}

/**
 * When the weekdays were touched or the frequency changed to weekly, a scope start
 * whose weekday is not chosen moves forward to the first chosen weekday, same time and length.
 */
export function startOnRuleDay(args: {
  start: SeriesStart;
  weekdays: readonly number[];
  apply: boolean;
}): SeriesStart {
  if (!args.apply || args.weekdays.length === 0) return args.start;
  const date = seriesStartDate(args.start);
  const weekday = isoWeekdayOf(date);
  if (args.weekdays.includes(weekday)) return args.start;
  for (let delta = 1; delta <= 7; delta++) {
    const candidate = isoWeekdayOf(addDays(date, delta));
    if (args.weekdays.includes(candidate)) {
      const moved = addDays(date, delta);
      if (args.start.kind === 'timed') return { ...args.start, startLocal: `${moved}T${args.start.startLocal.slice(11)}` };
      const span = Math.max(0, Math.round((Date.parse(`${args.start.endOn}T00:00:00.000Z`) - Date.parse(`${args.start.startOn}T00:00:00.000Z`)) / 86_400_000));
      return { kind: 'allDay', startOn: moved, endOn: addDays(moved, span) };
    }
  }
  return args.start;
}

const WEEKDAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const ORDINAL_WORDS: Record<number, string> = {
  1: 'first', 2: 'second', 3: 'third', 4: 'fourth', 5: 'fifth',
  '-1': 'last', '-2': 'second to last', '-3': 'third to last', '-4': 'fourth to last', '-5': 'fifth to last',
};

function joinPhrases(phrases: readonly string[]): string {
  if (phrases.length <= 1) return phrases.join('');
  return `${phrases.slice(0, -1).join(', ')} and ${phrases[phrases.length - 1]}`;
}

/**
 * What the control says a monthly series repeats on. A monthly rule chosen now, or a
 * stored monthly rule without day parts, keeps today's sentence; stored day parts are named.
 */
export function monthlySentence(args: {
  storedRule: string;
  chosenFreq: RepeatFreq;
  freqTouched: boolean;
}): string | null {
  if (args.chosenFreq !== 'monthly') return null;
  const today = 'Repeats on the same day of the month as the start.';
  if (args.freqTouched) return today;
  const parts = ruleParts(args.storedRule);
  const byDay = parts.get('BYDAY');
  if (byDay !== undefined) {
    const phrases = byDay.split(',').map((entry) => {
      const match = /^(-?\d+)(MO|TU|WE|TH|FR|SA|SU)$/.exec(entry);
      if (!match) return entry;
      const weekday = CODE_WEEKDAYS[match[2]];
      return `the ${ORDINAL_WORDS[Number(match[1])] ?? match[1]} ${WEEKDAY_NAMES[weekday ?? 0]}`;
    });
    return `Repeats on ${joinPhrases(phrases)} of the month.`;
  }
  const byMonthDay = parts.get('BYMONTHDAY');
  if (byMonthDay !== undefined) {
    const phrases = byMonthDay.split(',').map((entry, index) => {
      const day = Number(entry);
      if (day === -1) return 'the last day';
      return index === 0 ? `day ${day}` : String(day);
    });
    return `Repeats on ${joinPhrases(phrases)} of the month.`;
  }
  return today;
}
