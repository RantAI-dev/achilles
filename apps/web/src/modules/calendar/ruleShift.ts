import { expandRule, parseRule, type SeriesStart } from '../../lib/rrule';
import { isoWeekdayOf, seriesStartDate } from './recurrenceRule';
import { addDays, daysBetween } from './seriesStartShift';

// Moving an occurrence's date while leaving the repeat control untouched: "all events" and
// "this and following events" move the rule with the date, as Google Calendar does. A weekly
// rule's weekday for the opened occurrence becomes the new start's weekday (other weekdays
// stay), and a monthly day-of-month rule takes the new start's day. Rules that already parse
// against the new start (daily, yearly, weekly moved by whole weeks, ...) need no new rule.
// Anything else refuses rather than guessing, and the form shows that message before sending.

export type RuleShift =
  | { kind: 'unchanged' }
  | { kind: 'shifted'; rule: string }
  | { kind: 'refuse'; message: string };

export const REFUSE_MESSAGE = 'This repeat pattern cannot move with the new date. Change the repeat pattern instead.';

const WEEKDAY_CODES = ['', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const CODE_WEEKDAYS: Record<string, number> = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7 };

function ruleParts(rule: string): Map<string, string> {
  const parts = new Map<string, string>();
  for (const part of rule.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) parts.set(part.slice(0, eq), part.slice(eq + 1));
  }
  return parts;
}

function rebuildRule(parts: Map<string, string>, override: Record<string, string>): string {
  const merged = new Map([...parts, ...Object.entries(override)]);
  const ordered = ['FREQ', 'INTERVAL', 'BYDAY', 'BYMONTHDAY', 'COUNT', 'UNTIL'];
  return ordered
    .filter((key) => merged.has(key))
    .map((key) => `${key}=${merged.get(key)}`)
    .join(';');
}

/** Whether the days of a rule include the start's day. The end is left out: it belongs to the start the save sends. */
function daysFit(parts: Map<string, string>, start: SeriesStart): boolean {
  const days = new Map([...parts].filter(([key]) => key !== 'COUNT' && key !== 'UNTIL'));
  return parseRule(rebuildRule(days, {}), start, false, 'stored').ok;
}

function shiftedRule(parts: Map<string, string>, override: Record<string, string>, effectiveStart: SeriesStart): RuleShift {
  if (!daysFit(new Map([...parts, ...Object.entries(override)]), effectiveStart)) return { kind: 'refuse', message: REFUSE_MESSAGE };
  return { kind: 'shifted', rule: rebuildRule(parts, override) };
}

/**
 * How `storedRule` follows a start moved from `occurrenceStart` to `effectiveStart`. Both dates
 * are read as given, so callers pass the opened and moved dates in the series' own zone; this is
 * the date the user moved the occurrence to, not the series start an "all" save may keep. COUNT and
 * UNTIL are carried over unjudged: `validateScopedRule` checks them against the start that is sent.
 */
export function shiftRuleForStart(
  storedRule: string,
  occurrenceStart: SeriesStart,
  effectiveStart: SeriesStart
): RuleShift {
  const occurrenceDate = seriesStartDate(occurrenceStart);
  const effectiveDate = seriesStartDate(effectiveStart);
  if (occurrenceDate === effectiveDate) return { kind: 'unchanged' };

  const parts = ruleParts(storedRule);
  const freq = parts.get('FREQ');

  // Moving onto a day the rule already has would silently drop the opened day (Thu to Mon in
  // MO,TH), even though the stored rule parses against the new date. Refuse instead.
  if (freq === 'WEEKLY' && parts.has('BYDAY')) {
    const weekdays = (parts.get('BYDAY') as string).split(',').map((code) => CODE_WEEKDAYS[code]);
    const occurrenceWeekday = isoWeekdayOf(occurrenceDate);
    const newWeekday = isoWeekdayOf(effectiveDate);
    if (weekdays.includes(occurrenceWeekday) && newWeekday !== occurrenceWeekday && weekdays.includes(newWeekday)) {
      return { kind: 'refuse', message: REFUSE_MESSAGE };
    }
  }
  if (freq === 'MONTHLY' && parts.has('BYMONTHDAY') && !parts.has('BYDAY')) {
    const days = (parts.get('BYMONTHDAY') as string).split(',').map(Number);
    const occurrenceDay = Number(occurrenceDate.slice(8, 10));
    const newDay = Number(effectiveDate.slice(8, 10));
    if (days.includes(occurrenceDay) && newDay !== occurrenceDay && days.includes(newDay)) {
      return { kind: 'refuse', message: REFUSE_MESSAGE };
    }
  }

  if (daysFit(parts, effectiveStart)) return { kind: 'unchanged' };

  if (freq === 'WEEKLY' && parts.has('BYDAY')) {
    const weekdays = (parts.get('BYDAY') as string).split(',').map((code) => CODE_WEEKDAYS[code]);
    if (weekdays.some((weekday) => weekday === undefined)) return { kind: 'refuse', message: REFUSE_MESSAGE };
    const occurrenceWeekday = isoWeekdayOf(occurrenceDate);
    if (!weekdays.includes(occurrenceWeekday)) return { kind: 'refuse', message: REFUSE_MESSAGE };
    const newWeekday = isoWeekdayOf(effectiveDate);
    const replaced = [...new Set(weekdays.map((weekday) => (weekday === occurrenceWeekday ? newWeekday : weekday)))]
      .sort((a, b) => a - b);
    return shiftedRule(parts, { BYDAY: replaced.map((weekday) => WEEKDAY_CODES[weekday]).join(',') }, effectiveStart);
  }

  if (freq === 'MONTHLY' && parts.has('BYMONTHDAY') && !parts.has('BYDAY')) {
    const days = (parts.get('BYMONTHDAY') as string).split(',').map(Number);
    const occurrenceDay = Number(occurrenceDate.slice(8, 10));
    if (!days.includes(occurrenceDay)) return { kind: 'refuse', message: REFUSE_MESSAGE };
    const newDay = Number(effectiveDate.slice(8, 10));
    const replaced = [...new Set(days.map((day) => (day === occurrenceDay ? newDay : day)))];
    return shiftedRule(parts, { BYMONTHDAY: replaced.join(',') }, effectiveStart);
  }

  return { kind: 'refuse', message: REFUSE_MESSAGE };
}

export type AllStartAdjustment =
  | { kind: 'keep' }
  | { kind: 'date'; date: string }
  | { kind: 'refuse'; message: string };

function addMonthsToDate(date: string, months: number, day: number): string | null {
  const year = Number(date.slice(0, 4));
  const monthIndex = year * 12 + (Number(date.slice(5, 7)) - 1) + months;
  const targetYear = Math.floor(monthIndex / 12);
  const targetMonth = (monthIndex % 12) + 1;
  const daysInMonth = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return null;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${targetYear}-${pad(targetMonth)}-${pad(day)}`;
}

/**
 * Where an "all" series start lands for a multi-day rule, given the opened occurrence date, the
 * date the user moved it to, and the master date (all in the series' zone). A weekly start moves
 * by the whole weeks in the move, plus the full move when the master sits on the opened weekday;
 * a monthly start moves by the whole months, with its day replaced only in that same case. Other
 * rules keep the plain shifted start. Refuses when the new day is already in the rule, or would
 * land on a day the master's month does not have.
 */
export function allStartAdjustmentForRule(args: {
  storedRule: string;
  occurrenceDate: string;
  formDate: string;
  masterDate: string;
}): AllStartAdjustment {
  if (args.occurrenceDate === args.formDate) return { kind: 'keep' };
  const parts = ruleParts(args.storedRule);
  const freq = parts.get('FREQ');

  if (freq === 'WEEKLY' && parts.has('BYDAY')) {
    const weekdays = (parts.get('BYDAY') as string).split(',').map((code) => CODE_WEEKDAYS[code]);
    if (weekdays.some((weekday) => weekday === undefined)) return { kind: 'refuse', message: REFUSE_MESSAGE };
    if (new Set(weekdays).size < 2) return { kind: 'keep' };
    const occurrenceWeekday = isoWeekdayOf(args.occurrenceDate);
    if (!weekdays.includes(occurrenceWeekday)) return { kind: 'refuse', message: REFUSE_MESSAGE };
    const newWeekday = isoWeekdayOf(args.formDate);
    if (newWeekday !== occurrenceWeekday && weekdays.includes(newWeekday)) return { kind: 'refuse', message: REFUSE_MESSAGE };
    if (isoWeekdayOf(args.masterDate) === occurrenceWeekday) return { kind: 'keep' };
    const wholeWeeks = Math.trunc(daysBetween(args.occurrenceDate, args.formDate) / 7) * 7;
    return { kind: 'date', date: addDays(args.masterDate, wholeWeeks) };
  }

  if (freq === 'MONTHLY' && parts.has('BYMONTHDAY') && !parts.has('BYDAY')) {
    const days = (parts.get('BYMONTHDAY') as string).split(',').map(Number);
    const occurrenceDay = Number(args.occurrenceDate.slice(8, 10));
    if (!days.includes(occurrenceDay)) return { kind: 'refuse', message: REFUSE_MESSAGE };
    const newDay = Number(args.formDate.slice(8, 10));
    if (newDay !== occurrenceDay && days.includes(newDay)) return { kind: 'refuse', message: REFUSE_MESSAGE };
    const masterDay = Number(args.masterDate.slice(8, 10));
    const targetDay = masterDay === occurrenceDay ? newDay : masterDay;
    const months = (Number(args.formDate.slice(0, 4)) * 12 + Number(args.formDate.slice(5, 7))) - (Number(args.occurrenceDate.slice(0, 4)) * 12 + Number(args.occurrenceDate.slice(5, 7)));
    const date = addMonthsToDate(args.masterDate, months, targetDay);
    return date === null ? { kind: 'refuse', message: REFUSE_MESSAGE } : { kind: 'date', date };
  }

  return { kind: 'keep' };
}

/**
 * The rule a scoped save sends when the occurrence moved to `effectiveStart` (the form date in
 * the series' zone, which an "all" series start can differ from): the built rule when the repeat
 * control changed, the shifted stored rule when the date moved under an untouched control, and
 * null (send nothing, the server keeps the stored rule) when the stored rule already fits.
 */
export function effectiveRuleForScope(args: {
  storedRule: string | null;
  builtRule: string | null;
  ruleChanged: boolean;
  occurrenceStart: SeriesStart | null;
  effectiveStart: SeriesStart | null;
  /** For "following": the tail keeps only the occurrences from the opened one on, as the server inherits it. */
  following?: { masterStart: SeriesStart; instanceKey: string } | null;
}): { rule: string | null; refuse: string | null } {
  if (args.ruleChanged || !args.storedRule) return { rule: args.builtRule, refuse: null };
  if (!args.occurrenceStart || !args.effectiveStart) return { rule: null, refuse: null };
  const shifted = shiftRuleForStart(args.storedRule, args.occurrenceStart, args.effectiveStart);
  if (shifted.kind === 'shifted') {
    if (!args.following) return { rule: shifted.rule, refuse: null };
    const before = occurrencesBefore(args.storedRule, args.following.masterStart, args.following.instanceKey);
    if (before === null) return { rule: shifted.rule, refuse: null };
    const parts = ruleParts(shifted.rule);
    const count = Number(parts.get('COUNT'));
    if (!Number.isInteger(count) || count - before < 1) return { rule: null, refuse: REFUSE_MESSAGE };
    return { rule: rebuildRule(parts, { COUNT: String(count - before) }), refuse: null };
  }
  if (shifted.kind === 'refuse') return { rule: null, refuse: shifted.message };
  return { rule: null, refuse: null };
}

/**
 * How many occurrences of `storedRule` from `masterStart` fall before `instanceKey`. Cancelled and
 * moved occurrences are occurrences of the expansion, as on the server. Null when the rule has no
 * COUNT (UNTIL never shrinks) or cannot be read.
 */
function occurrencesBefore(storedRule: string, masterStart: SeriesStart, instanceKey: string): number | null {
  const parsed = parseRule(storedRule, masterStart, false, 'stored');
  if (!parsed.ok || parsed.rule.count === null) return null;
  const occurrences = expandRule(parsed.rule, masterStart);
  if (masterStart.kind === 'timed') {
    const boundary = Date.parse(instanceKey);
    if (Number.isNaN(boundary)) return null;
    return occurrences.filter((occurrence) => 'startAt' in occurrence && Date.parse(occurrence.startAt) < boundary).length;
  }
  const boundaryMs = Date.parse(instanceKey);
  if (Number.isNaN(boundaryMs)) return null;
  const boundary = new Date(boundaryMs).toISOString().slice(0, 10);
  return occurrences.filter((occurrence) => 'startOn' in occurrence && occurrence.startOn < boundary).length;
}
