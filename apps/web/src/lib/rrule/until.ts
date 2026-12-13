import {
  addDays,
  formatIsoDate,
  fromEpochDays,
  parseCompactDate,
  parseCompactUtcInstant,
  parseIsoDate,
  parseIsoLocalDateTime,
  toEpochDays,
} from './date';
import { formatCompactUtc } from './split';
import type { CivilDate, SeriesStart } from './types';
import { formatterFor, resolveWallClock, wallClockAsUtcMs } from './zone';

const MS_PER_DAY = 86_400_000;

function sameTimeOfDay(a: { hour: number; minute: number; second: number }, b: { hour: number; minute: number; second: number }): boolean {
  return a.hour === b.hour && a.minute === b.minute && a.second === b.second;
}

function untilUnchanged(oldStart: SeriesStart, newStart: SeriesStart): boolean {
  if (oldStart.kind === 'allDay' && newStart.kind === 'allDay') return true;
  if (oldStart.kind !== 'timed' || newStart.kind !== 'timed') return false;
  const oldDt = parseIsoLocalDateTime(oldStart.startLocal);
  const newDt = parseIsoLocalDateTime(newStart.startLocal);
  if (!oldDt || !newDt) return false;
  return oldStart.timeZone === newStart.timeZone && sameTimeOfDay(oldDt, newDt);
}

/**
 * Day shift to apply to the last day when both starts name the same instant in different zones:
 * moving the last day with the start date preserves the last occurrence across DST differences.
 */
function zoneDayShift(oldStart: SeriesStart, newStart: SeriesStart): number {
  if (oldStart.kind !== 'timed' || newStart.kind !== 'timed') return 0;
  if (oldStart.timeZone === newStart.timeZone) return 0;
  const oldDt = parseIsoLocalDateTime(oldStart.startLocal);
  const newDt = parseIsoLocalDateTime(newStart.startLocal);
  const oldFmt = formatterFor(oldStart.timeZone);
  const newFmt = formatterFor(newStart.timeZone);
  if (!oldDt || !newDt || !oldFmt || !newFmt) return 0;
  if (resolveWallClock(oldDt, oldFmt) !== resolveWallClock(newDt, newFmt)) return 0;
  return toEpochDays(newDt) - toEpochDays(oldDt);
}

/**
 * The last calendar day of a stored series from its raw `UNTIL` value (`YYYYMMDD` or
 * `YYYYMMDDTHHMMSSZ`). Timed instants are read in `oldStart`'s zone: that wall date when its
 * wall time is at or after `oldStart`'s time of day, otherwise the day before.
 */
export function lastDayOfUntil(untilRaw: string, oldStart: SeriesStart): CivilDate | null {
  if (oldStart.kind === 'allDay') {
    return parseCompactDate(untilRaw);
  }
  const ms = parseCompactUtcInstant(untilRaw);
  const startDt = parseIsoLocalDateTime(oldStart.startLocal);
  const formatter = formatterFor(oldStart.timeZone);
  if (ms === null || !startDt || !formatter) return null;
  const wallUtcMs = wallClockAsUtcMs(formatter, ms);
  const epochDay = Math.floor(wallUtcMs / MS_PER_DAY);
  const wallDate = fromEpochDays(epochDay);
  const wallTimeMs = wallUtcMs - epochDay * MS_PER_DAY;
  const startTimeMs = ((startDt.hour * 60 + startDt.minute) * 60 + startDt.second) * 1000;
  return wallTimeMs >= startTimeMs ? wallDate : addDays(wallDate, -1);
}

/**
 * Formats `lastDay` as an `UNTIL` value for `newStart`: `YYYYMMDD` for all-day, or compact UTC
 * at `newStart`'s time of day in its zone resolved as `expandRule` resolves an occurrence.
 */
export function untilForDate(lastDay: CivilDate, newStart: SeriesStart): string | null {
  if (newStart.kind === 'allDay') {
    return `${String(lastDay.year).padStart(4, '0')}${String(lastDay.month).padStart(2, '0')}${String(lastDay.day).padStart(2, '0')}`;
  }
  const startDt = parseIsoLocalDateTime(newStart.startLocal);
  const formatter = formatterFor(newStart.timeZone);
  if (!startDt || !formatter) return null;
  const instantMs = resolveWallClock(
    {
      year: lastDay.year,
      month: lastDay.month,
      day: lastDay.day,
      hour: startDt.hour,
      minute: startDt.minute,
      second: startDt.second,
    },
    formatter,
  );
  return formatCompactUtc(instantMs);
}

/**
 * The start a stored rule belongs to for a "following" split at `keyMs`: the opened occurrence's
 * date with the master's time of day, zone and duration (even if DST shifts that day's occurrence).
 */
export function seriesStartAtOccurrence(masterStart: SeriesStart, keyMs: number): SeriesStart {
  if (masterStart.kind === 'timed') {
    const formatter = formatterFor(masterStart.timeZone);
    if (!formatter) return masterStart;
    const wallUtcMs = wallClockAsUtcMs(formatter, keyMs);
    const date = formatIsoDate(fromEpochDays(Math.floor(wallUtcMs / MS_PER_DAY)));
    return { ...masterStart, startLocal: `${date}T${masterStart.startLocal.slice(11)}` };
  }
  const startDate = fromEpochDays(Math.floor(keyMs / MS_PER_DAY));
  const masterS = parseIsoDate(masterStart.startOn);
  const masterE = parseIsoDate(masterStart.endOn);
  const span = masterS && masterE ? Math.max(0, toEpochDays(masterE) - toEpochDays(masterS)) : 0;
  return {
    kind: 'allDay',
    startOn: formatIsoDate(startDate),
    endOn: formatIsoDate(addDays(startDate, span)),
  };
}

/**
 * Returns `rule` with `UNTIL` recomputed so the last calendar day stays the same when the series
 * start moves from `oldStart` to `newStart`. Rules without `UNTIL`, and all-day or same-zone
 * same-time moves, come back byte-for-byte as given.
 */
export function adjustRuleUntil(rule: string, oldStart: SeriesStart, newStart: SeriesStart): string | null {
  const parts = rule.split(';');
  const untilIdx = parts.findIndex((p) => p.startsWith('UNTIL='));
  if (untilIdx === -1) return rule;
  if (untilUnchanged(oldStart, newStart)) return rule;
  const lastDay = lastDayOfUntil(parts[untilIdx].slice(6), oldStart);
  if (!lastDay) return null;
  const nextUntil = untilForDate(addDays(lastDay, zoneDayShift(oldStart, newStart)), newStart);
  if (!nextUntil) return null;
  const nextParts = [...parts];
  nextParts[untilIdx] = `UNTIL=${nextUntil}`;
  return nextParts.join(';');
}
