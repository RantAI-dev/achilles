import { repeatStateFromRule, type RepeatState } from './recurrenceRule';

const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** "Monday", "Monday and Thursday", "Monday, Wednesday and Friday": the weekday list, in order. */
export function joinWeekdayNames(weekdays: readonly number[]): string {
  const names = [...weekdays].sort((a, b) => a - b).map((w) => DAY_NAMES[w]);
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * The phrase names only the days the rule states. A rule without BYDAY or BYMONTHDAY repeats on its
 * series start, which an occurrence in the middle of the series does not show.
 */
function frequencyPhrase(rule: string, state: RepeatState): string {
  const n = state.interval;
  const hasByDay = /(?:^|;)BYDAY=/.test(rule);
  const monthDay = /(?:^|;)BYMONTHDAY=(\d+)/.exec(rule)?.[1];
  switch (state.freq) {
    case 'daily':
      return n === 1 ? 'Daily' : `Every ${n} days`;
    case 'weekly': {
      const base = n === 1 ? 'Weekly' : `Every ${n} weeks`;
      return hasByDay ? `${base} on ${joinWeekdayNames(state.weekdays)}` : base;
    }
    case 'monthly': {
      const base = n === 1 ? 'Monthly' : `Every ${n} months`;
      return monthDay ? `${base} on day ${Number(monthDay)}` : base;
    }
    case 'yearly':
      return n === 1 ? 'Yearly' : `Every ${n} years`;
    default:
      return '';
  }
}

/** A plain-language line for a stored rule, such as "Weekly on Monday and Thursday, 6 times". */
export function summarizeRule(rule: string, startDate: string, timeZone: string): string {
  const state = repeatStateFromRule(rule, startDate, timeZone);
  const phrase = frequencyPhrase(rule, state);
  if (phrase === '') return rule;
  const end = state.end;
  if (end.kind === 'count') return `${phrase}, ${end.count} ${end.count === 1 ? 'time' : 'times'}`;
  if (end.kind === 'until') return `${phrase} until ${end.date}`;
  return phrase;
}
