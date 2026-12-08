import { repeatStateFromRule, type RepeatState } from './recurrenceRule';

const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** "Monday", "Monday and Thursday", "Monday, Wednesday and Friday": the weekday list, in order. */
export function joinWeekdayNames(weekdays: readonly number[]): string {
  const names = [...weekdays].sort((a, b) => a - b).map((w) => DAY_NAMES[w]);
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function frequencyPhrase(state: RepeatState, startDate: string): string {
  const n = state.interval;
  const day = Number(startDate.slice(8, 10));
  switch (state.freq) {
    case 'daily':
      return n === 1 ? 'Daily' : `Every ${n} days`;
    case 'weekly': {
      const base = n === 1 ? 'Weekly' : `Every ${n} weeks`;
      return `${base} on ${joinWeekdayNames(state.weekdays)}`;
    }
    case 'monthly':
      return `${n === 1 ? 'Monthly' : `Every ${n} months`} on day ${day}`;
    case 'yearly':
      return n === 1 ? 'Yearly' : `Every ${n} years`;
    default:
      return '';
  }
}

/** A plain-language line for a stored rule, such as "Weekly on Monday and Thursday, 6 times". */
export function summarizeRule(rule: string, startDate: string, timeZone: string): string {
  const state = repeatStateFromRule(rule, startDate, timeZone);
  const phrase = frequencyPhrase(state, startDate);
  if (phrase === '') return rule;
  const end = state.end;
  if (end.kind === 'count') return `${phrase}, ${end.count} ${end.count === 1 ? 'time' : 'times'}`;
  if (end.kind === 'until') return `${phrase} until ${end.date}`;
  return phrase;
}
