import { expandRule, parseRule, type Occurrence, type SeriesStart } from '../../lib/rrule';
import { instantToWallClock } from '../../lib/zonedTime';

export const PREVIEW_ROWS = 5;

export interface RulePreview {
  /** The first occurrences the server will create, in order. */
  next: Occurrence[];
  /** Every occurrence when the rule is bounded; null when it repeats without an end. */
  total: number | null;
}

/** Expands a built rule with the repo's expander, so the preview is what the server creates. */
export function previewRule(rule: string, start: SeriesStart): RulePreview | null {
  const parsed = parseRule(rule, start, false, 'stored');
  if (!parsed.ok) return null;
  const all = expandRule(parsed.rule, start);
  const bounded = parsed.rule.count !== null || parsed.rule.until !== null;
  return { next: all.slice(0, PREVIEW_ROWS), total: bounded ? all.length : null };
}

/** `YYYY-MM-DD` and `HH:MM` of one occurrence in the event's time zone; time is null for all-day. */
export function occurrenceWallClock(occurrence: Occurrence, timeZone: string): { date: string; time: string | null } {
  if ('startOn' in occurrence) return { date: occurrence.startOn, time: null };
  const wall = instantToWallClock(occurrence.startAt, timeZone);
  return { date: wall.slice(0, 10), time: wall.slice(11, 16) };
}
