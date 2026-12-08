import { addDays, formatIsoDate, formatIsoInstant, parseIsoDate } from './date';
import { expandRule } from './expand';
import type { Occurrence, Rule, SeriesStart } from './types';

/** The instant an occurrence is keyed by: its start, or midnight UTC of its start date when all-day. */
export function occurrenceKeyMs(o: Occurrence): number {
  return 'startAt' in o ? Date.parse(o.startAt) : Date.parse(`${o.startOn}T00:00:00.000Z`);
}

/** Compact UTC instant, as RFC 5545 writes UNTIL for a timed series: `20270113T090000Z`. */
export function formatCompactUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function untilOf(last: Occurrence): NonNullable<Rule['until']> {
  if ('startAt' in last) {
    const ms = Date.parse(last.startAt);
    return { kind: 'instant', ms, raw: formatCompactUtc(ms) };
  }
  const date = parseIsoDate(last.startOn);
  if (!date) throw new Error(`Invalid all-day occurrence date ${last.startOn}`);
  return { kind: 'date', date, raw: last.startOn.replace(/-/g, '') };
}

export interface SeriesSplit {
  /** The rule of the occurrences before the split point, or null when none is left. */
  head: Rule | null;
  /** The rule of the occurrences from the split point on, or null when none is left. */
  tail: Rule | null;
}

/**
 * Splits a series at `splitMs`, the key of the first occurrence that moves to the new series.
 *
 * COUNT is recounted: the head keeps the occurrences before the split, and the tail keeps the rest.
 * An unbounded or UNTIL rule keeps its tail as it is; the head ends at the last occurrence before the
 * split, so an unbounded series gets UNTIL in compact UTC (or a date when all-day). `rule` must be a
 * parsed rule whose start is the series start; the tail is then expanded from the split occurrence.
 */
export function splitRuleAt(rule: Rule, start: SeriesStart, splitMs: number): SeriesSplit {
  const window =
    start.kind === 'timed'
      ? { fromAt: '1970-01-01T00:00:00.000Z', toAt: formatIsoInstant(splitMs) }
      : {
          fromOn: '1970-01-01',
          toOn: formatIsoDate(addDays(parseIsoDate(new Date(splitMs).toISOString().slice(0, 10))!, 1)),
        };
  const prefix = expandRule(rule, start, window).filter((o) => occurrenceKeyMs(o) < splitMs);
  const last = prefix[prefix.length - 1];

  if (rule.count !== null) {
    const headCount = prefix.length;
    const left = rule.count - headCount;
    return {
      head: headCount > 0 ? { ...rule, count: headCount } : null,
      tail: left > 0 ? { ...rule, count: left } : null,
    };
  }
  return {
    head: last ? { ...rule, until: untilOf(last) } : null,
    tail: rule,
  };
}
