import { canonicalRule, parseRule, type SeriesStart } from '../../lib/rrule';
import { instantToWallClock, wallClockToInstant } from '../../lib/zonedTime';

// The repeat control's model and the RRULE it builds. The rule is checked by the repo's own
// parser (lib/rrule), so the form accepts exactly what the server accepts.

export type RepeatFreq = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly';

export type RepeatEnd = { kind: 'never' } | { kind: 'count'; count: number } | { kind: 'until'; date: string };

export interface RepeatState {
  freq: RepeatFreq;
  /** 1 to 100: "every N". */
  interval: number;
  /** ISO weekdays (1 = Monday .. 7 = Sunday) for a weekly series. */
  weekdays: number[];
  end: RepeatEnd;
}

export const MAX_REPEAT_COUNT = 500;

const FREQ_CODE: Record<Exclude<RepeatFreq, 'none'>, string> = {
  daily: 'DAILY',
  weekly: 'WEEKLY',
  monthly: 'MONTHLY',
  yearly: 'YEARLY',
};
const WEEKDAY_CODES = ['', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

/** Messages for the parser's error codes (lib/rrule/parse.ts); the codes stay in the lookup, not on screen. */
export const RULE_MESSAGES: Record<string, string> = {
  invalid_format: 'The repeat pattern is not valid.',
  unsupported: 'This repeat pattern is not supported.',
  out_of_range:
    'The repeat is out of range: at most 500 occurrences and an end date within 5 years. A meeting room allows at most 365 occurrences within 12 months.',
  start_not_in_rule: 'The first occurrence must fall on one of the repeat days.',
  room_series_unbounded: 'A repeating meeting room booking needs an end: a number of occurrences or an end date.',
  overlapping_occurrences: 'Occurrences would overlap. Shorten the event or repeat less often.',
};

export function isoWeekdayOf(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return day === 0 ? 7 : day;
}

export function defaultRepeatState(startDate: string): RepeatState {
  return { freq: 'none', interval: 1, weekdays: [isoWeekdayOf(startDate)], end: { kind: 'count', count: 10 } };
}

export type RuleResult = { ok: true; rule: string | null } | { ok: false; message: string };

/** The date a series starts on, for all-day and timed starts alike. */
export function seriesStartDate(start: SeriesStart): string {
  return start.kind === 'timed' ? start.startLocal.slice(0, 10) : start.startOn;
}

/** The readable message when `raw` is refused against `start`, or null when it parses. */
export function ruleProblemsAgainst(raw: string, start: SeriesStart, hasRoom: boolean): string | null {
  const parsed = parseRule(raw, start, hasRoom);
  return parsed.ok ? null : (RULE_MESSAGES[parsed.code] ?? RULE_MESSAGES.unsupported);
}

/** The compact UTC instant `YYYYMMDDTHHMMSSZ` that a timed UNTIL takes. */
function compactUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace('.000Z', 'Z');
}

function untilValue(end: { date: string }, start: SeriesStart): string | null {
  if (start.kind === 'allDay') return end.date.replace(/-/g, '');
  const instant = wallClockToInstant(`${end.date}${start.startLocal.slice(10, 19)}`, start.timeZone);
  return instant === null ? null : compactUtc(instant.getTime());
}

/** Builds the rule the form sends, or the message to show when the parser refuses it. */
export function buildRepeatRule(state: RepeatState, start: SeriesStart, hasRoom: boolean): RuleResult {
  if (state.freq === 'none') return { ok: true, rule: null };
  const startDate = start.kind === 'timed' ? start.startLocal.slice(0, 10) : start.startOn;
  const parts = [`FREQ=${FREQ_CODE[state.freq]}`];
  if (state.interval !== 1) parts.push(`INTERVAL=${state.interval}`);
  if (state.freq === 'weekly') {
    if (state.weekdays.length === 0) return { ok: false, message: 'Choose at least one weekday.' };
    parts.push(`BYDAY=${[...state.weekdays].sort((a, b) => a - b).map((w) => WEEKDAY_CODES[w]).join(',')}`);
  }
  if (state.freq === 'monthly') parts.push(`BYMONTHDAY=${Number(startDate.slice(8, 10))}`);

  if (state.end.kind === 'count') {
    const count = state.end.count;
    if (!Number.isInteger(count) || count < 1 || count > MAX_REPEAT_COUNT) {
      return { ok: false, message: `Enter an occurrence count from 1 to ${MAX_REPEAT_COUNT}.` };
    }
    parts.push(`COUNT=${count}`);
  } else if (state.end.kind === 'until') {
    const until = untilValue(state.end, start);
    if (until === null) return { ok: false, message: 'Choose a valid end date.' };
    parts.push(`UNTIL=${until}`);
  }

  const raw = parts.join(';');
  const parsed = parseRule(raw, start, hasRoom);
  if (!parsed.ok) return { ok: false, message: RULE_MESSAGES[parsed.code] ?? RULE_MESSAGES.unsupported };
  return { ok: true, rule: canonicalRule(parsed.rule) };
}

/**
 * Reads a stored rule back into the form's model. It reads the fields directly rather than through
 * the parser, so an occurrence that is not the series' first start still opens with its rule.
 */
export function repeatStateFromRule(rule: string, startDate: string, timeZone: string): RepeatState {
  const kv = new Map(rule.split(';').map((part) => {
    const eq = part.indexOf('=');
    return [part.slice(0, eq), part.slice(eq + 1)] as const;
  }));
  const freq = ({ DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly', YEARLY: 'yearly' } as const)[kv.get('FREQ') ?? ''];
  const interval = Number(kv.get('INTERVAL') ?? '1');
  const byDay = kv.get('BYDAY');
  const weekdays = byDay ? byDay.split(',').map((code) => WEEKDAY_CODES.indexOf(code)) : [isoWeekdayOf(startDate)];

  let end: RepeatEnd = { kind: 'never' };
  if (kv.has('COUNT')) end = { kind: 'count', count: Number(kv.get('COUNT')) };
  const until = kv.get('UNTIL');
  if (until !== undefined) {
    const date = until.length === 8
      ? `${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6, 8)}`
      : instantToWallClock(Date.parse(`${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6, 8)}T${until.slice(9, 11)}:${until.slice(11, 13)}:${until.slice(13, 15)}Z`), timeZone).slice(0, 10);
    end = { kind: 'until', date };
  }

  return {
    freq: freq ?? 'none',
    interval,
    weekdays,
    end,
  };
}
