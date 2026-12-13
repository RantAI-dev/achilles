import type { EventResponse, PatchEventRequest } from '../../api/clients/calendar';
import { canonicalRule, expandRule, parseRule, type Occurrence, type SeriesStart } from '../../lib/rrule';
import { splitRuleAt } from '../../lib/rrule/split';
import { formatShortDate } from '../../lib/schedule';
import { instantToWallClock, wallClockToInstant } from '../../lib/zonedTime';
import type { SeriesScope } from './recurrenceScope';
import { masterSeriesStart } from './scopedPatch';
import { seriesStartOfBody } from './seriesStartShift';

export const PREVIEW_ROWS = 5;

export interface RulePreview {
  /** The first occurrences the server will create, in order. */
  next: Occurrence[];
  /** Every occurrence when the rule is bounded; null when it repeats without an end. */
  total: number | null;
}

/** What the scope dialog lists under one scope: its dates, or the refusal that replaces them. */
export interface ScopeDates {
  dates: RulePreview | null;
  refusal: string | null;
}

/** Expands a built rule with the repo's expander, so the preview is what the server creates. */
export function previewRule(rule: string, start: SeriesStart): RulePreview | null {
  const parsed = parseRule(rule, start, false, 'stored');
  if (!parsed.ok) return null;
  if (parsed.rule.count !== null || parsed.rule.until !== null) {
    const all = expandRule(parsed.rule, start);
    return { next: all.slice(0, PREVIEW_ROWS), total: all.length };
  }
  // The expander returns nothing for a rule with no end, so its first rows come from a count of the same rule.
  return { next: expandRule({ ...parsed.rule, count: PREVIEW_ROWS }, start), total: null };
}

/** `YYYY-MM-DD` and `HH:MM` of one occurrence in the event's time zone; time is null for all-day. */
export function occurrenceWallClock(occurrence: Occurrence, timeZone: string): { date: string; time: string | null } {
  if ('startOn' in occurrence) return { date: occurrence.startOn, time: null };
  const wall = instantToWallClock(occurrence.startAt, timeZone);
  return { date: wall.slice(0, 10), time: wall.slice(11, 16) };
}

/** `Thu, Dec 10 · 10:00` in `timeZone`, or `Thu, Dec 10` for an all-day occurrence. */
export function occurrenceLabel(occurrence: Occurrence, timeZone: string): string {
  const { date, time } = occurrenceWallClock(occurrence, timeZone);
  return time ? `${formatShortDate(date)} · ${time}` : formatShortDate(date);
}

/**
 * The dates a scoped save creates, read from the PATCH it sends (`body`, see scopedPatchRequest), so
 * the scope dialog and the server agree. "This event" is the one date the save sends. "All events"
 * and "following" expand the rule the body carries; without one they keep the master's rule, and
 * "following" keeps the tail of it from the opened occurrence, as the server splits it. The master
 * has no list of cancelled occurrences, so a cancelled date stays in the dates and the total.
 */
export function previewOfPatch(body: PatchEventRequest, scope: SeriesScope, master: EventResponse | null): RulePreview | null {
  const start = seriesStartOfBody(body);
  if (start === null) return null;
  if (scope === 'this') {
    const occurrence = singleOccurrence(start);
    return occurrence === null ? null : { next: [occurrence], total: 1 };
  }
  // The server takes "following" only with the opened occurrence's key, so the preview needs it too.
  if (scope === 'following' && Number.isNaN(Date.parse(body.instanceStart ?? ''))) return null;
  if (master === null) return null;
  const rule = typeof body.rrule === 'string' ? body.rrule : keptRule(master, scope, body.instanceStart ?? null);
  return rule === null ? null : previewRule(rule, start);
}

/** The rule a save keeps when it sends none: the master's for "all", its tail from the opened occurrence for "following". */
export function keptRule(master: EventResponse, scope: SeriesScope, instanceStart: string | null): string | null {
  if (master.rrule === null) return null;
  if (scope === 'all') return master.rrule;
  const masterStart = masterSeriesStart(master);
  if (masterStart === null) return null;
  const parsed = parseRule(master.rrule, masterStart, false, 'stored');
  const keyMs = Date.parse(instanceStart ?? '');
  if (!parsed.ok || Number.isNaN(keyMs)) return null;
  const tail = splitRuleAt(parsed.rule, masterStart, keyMs).tail;
  return tail === null ? null : canonicalRule(tail);
}

function singleOccurrence(start: SeriesStart): Occurrence | null {
  if (start.kind === 'allDay') return { startOn: start.startOn, endOn: start.endOn };
  const instant = wallClockToInstant(start.startLocal, start.timeZone);
  if (instant === null) return null;
  return { startAt: instant.toISOString(), endAt: new Date(instant.getTime() + start.durationMinutes * 60_000).toISOString() };
}
