import { canonicalRule, parseRule, type SeriesStart } from '../../lib/rrule';
import { RULE_MESSAGES, isoWeekdayOf, seriesStartDate } from './recurrenceRule';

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

const REFUSE_MESSAGE = 'This repeat pattern cannot move with the new date. Change the repeat pattern instead.';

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

function shiftedFromRaw(raw: string, effectiveStart: SeriesStart): RuleShift {
  const parsed = parseRule(raw, effectiveStart, false);
  if (!parsed.ok) return { kind: 'refuse', message: RULE_MESSAGES[parsed.code] ?? REFUSE_MESSAGE };
  return { kind: 'shifted', rule: canonicalRule(parsed.rule) };
}

/** How `storedRule` follows a start moved from `occurrenceStart` to `effectiveStart`. */
export function shiftRuleForStart(
  storedRule: string,
  occurrenceStart: SeriesStart,
  effectiveStart: SeriesStart
): RuleShift {
  const occurrenceDate = seriesStartDate(occurrenceStart);
  const effectiveDate = seriesStartDate(effectiveStart);
  if (occurrenceDate === effectiveDate) return { kind: 'unchanged' };
  if (parseRule(storedRule, effectiveStart, false, 'stored').ok) return { kind: 'unchanged' };

  const parts = ruleParts(storedRule);
  const freq = parts.get('FREQ');

  if (freq === 'WEEKLY' && parts.has('BYDAY')) {
    const weekdays = (parts.get('BYDAY') as string).split(',').map((code) => CODE_WEEKDAYS[code]);
    if (weekdays.some((weekday) => weekday === undefined)) return { kind: 'refuse', message: REFUSE_MESSAGE };
    const occurrenceWeekday = isoWeekdayOf(occurrenceDate);
    if (!weekdays.includes(occurrenceWeekday)) return { kind: 'refuse', message: REFUSE_MESSAGE };
    const newWeekday = isoWeekdayOf(effectiveDate);
    const replaced = [...new Set(weekdays.map((weekday) => (weekday === occurrenceWeekday ? newWeekday : weekday)))]
      .sort((a, b) => a - b);
    return shiftedFromRaw(
      rebuildRule(parts, { BYDAY: replaced.map((weekday) => WEEKDAY_CODES[weekday]).join(',') }),
      effectiveStart
    );
  }

  if (freq === 'MONTHLY' && parts.has('BYMONTHDAY') && !parts.has('BYDAY')) {
    const days = (parts.get('BYMONTHDAY') as string).split(',').map(Number);
    const occurrenceDay = Number(occurrenceDate.slice(8, 10));
    if (!days.includes(occurrenceDay)) return { kind: 'refuse', message: REFUSE_MESSAGE };
    const newDay = Number(effectiveDate.slice(8, 10));
    const replaced = [...new Set(days.map((day) => (day === occurrenceDay ? newDay : day)))];
    return shiftedFromRaw(rebuildRule(parts, { BYMONTHDAY: replaced.join(',') }), effectiveStart);
  }

  return { kind: 'refuse', message: REFUSE_MESSAGE };
}

/**
 * The rule a scoped save sends for `effectiveStart`: the built rule when the repeat control
 * changed, the shifted stored rule when the date moved under an untouched control, and null
 * (send nothing, the server keeps the stored rule) when the stored rule already fits.
 */
export function effectiveRuleForScope(args: {
  storedRule: string | null;
  builtRule: string | null;
  ruleChanged: boolean;
  occurrenceStart: SeriesStart | null;
  effectiveStart: SeriesStart | null;
}): { rule: string | null; refuse: string | null } {
  if (args.ruleChanged || !args.storedRule) return { rule: args.builtRule, refuse: null };
  if (!args.occurrenceStart || !args.effectiveStart) return { rule: null, refuse: null };
  const shifted = shiftRuleForStart(args.storedRule, args.occurrenceStart, args.effectiveStart);
  if (shifted.kind === 'shifted') return { rule: shifted.rule, refuse: null };
  if (shifted.kind === 'refuse') return { rule: null, refuse: shifted.message };
  return { rule: null, refuse: null };
}
