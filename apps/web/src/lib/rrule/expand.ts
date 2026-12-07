import {
  addDays,
  compareDate,
  daysInMonth,
  formatIsoDate,
  formatIsoInstant,
  isValidDate,
  isoWeekday,
  MAX_DATE,
  parseIsoDate,
  parseIsoLocalDateTime,
  toEpochDays,
} from './date';
import type { CivilDate, Occurrence, Rule, SeriesStart, Window } from './types';
import { formatterFor, resolveWallClock } from './zone';

const MS_PER_DAY = 86_400_000;
const H26_MS = 26 * 3_600_000;

export function week0MondayFor(d: CivilDate): CivilDate {
  return addDays(d, -(isoWeekday(d) - 1));
}

export function candidatesForPeriod(
  rule: Rule,
  startDate: CivilDate,
  week0Monday: CivilDate,
  periodIndex: number,
): CivilDate[] {
  switch (rule.freq) {
    case 'DAILY':
      return [addDays(startDate, periodIndex * rule.interval)];
    case 'WEEKLY': {
      const monday = addDays(week0Monday, periodIndex * rule.interval * 7);
      const weekdays = rule.byDay
        ? [...new Set(rule.byDay.map((b) => b.weekday))].sort((a, b) => a - b)
        : [isoWeekday(startDate)];
      return weekdays.map((w) => addDays(monday, w - 1));
    }
    case 'MONTHLY': {
      const total = startDate.year * 12 + (startDate.month - 1) + periodIndex * rule.interval;
      const year = Math.floor(total / 12);
      const month = (total % 12) + 1;
      const dim = daysInMonth(year, month);
      const days: number[] = [];

      if (rule.byDay) {
        for (const entry of rule.byDay) {
          const ord = entry.ordinal!;
          if (ord > 0) {
            const firstWd = isoWeekday({ year, month, day: 1 });
            const firstDay = 1 + ((entry.weekday - firstWd + 7) % 7);
            const day = firstDay + (ord - 1) * 7;
            if (day <= dim) days.push(day);
          } else {
            const lastWd = isoWeekday({ year, month, day: dim });
            const lastDay = dim - ((lastWd - entry.weekday + 7) % 7);
            const day = lastDay + (ord + 1) * 7;
            if (day >= 1) days.push(day);
          }
        }
      } else if (rule.byMonthDay) {
        for (const m of rule.byMonthDay) {
          const day = m > 0 ? m : dim + 1 + m;
          if (day >= 1 && day <= dim) days.push(day);
        }
      } else if (startDate.day <= dim) {
        days.push(startDate.day);
      }

      days.sort((a, b) => a - b);
      const out: CivilDate[] = [];
      let prev = -1;
      for (const day of days) {
        if (day !== prev) {
          out.push({ year, month, day });
          prev = day;
        }
      }
      return out;
    }
    case 'YEARLY': {
      const year = startDate.year + periodIndex * rule.interval;
      if (isValidDate(year, startDate.month, startDate.day)) {
        return [{ year, month: startDate.month, day: startDate.day }];
      }
      return [];
    }
  }
}

function periodStartDate(
  rule: Rule,
  startDate: CivilDate,
  week0Monday: CivilDate,
  periodIndex: number,
): CivilDate {
  switch (rule.freq) {
    case 'DAILY':
      return addDays(startDate, periodIndex * rule.interval);
    case 'WEEKLY':
      return addDays(week0Monday, periodIndex * rule.interval * 7);
    case 'MONTHLY': {
      const total = startDate.year * 12 + (startDate.month - 1) + periodIndex * rule.interval;
      return { year: Math.floor(total / 12), month: (total % 12) + 1, day: 1 };
    }
    case 'YEARLY':
      return { year: startDate.year + periodIndex * rule.interval, month: 1, day: 1 };
  }
}

function initialPeriodIndex(
  rule: Rule,
  startDate: CivilDate,
  week0Monday: CivilDate,
  targetDate: CivilDate,
): number {
  if (compareDate(targetDate, startDate) <= 0) return 0;
  switch (rule.freq) {
    case 'DAILY':
      return Math.max(0, Math.floor((toEpochDays(targetDate) - toEpochDays(startDate)) / rule.interval));
    case 'WEEKLY':
      return Math.max(0, Math.floor((toEpochDays(targetDate) - toEpochDays(week0Monday)) / (rule.interval * 7)));
    case 'MONTHLY': {
      const months = (targetDate.year - startDate.year) * 12 + (targetDate.month - startDate.month);
      return Math.max(0, Math.floor(months / rule.interval));
    }
    case 'YEARLY':
      return Math.max(0, Math.floor((targetDate.year - startDate.year) / rule.interval));
  }
}

function expandTimed(
  rule: Rule,
  start: Extract<SeriesStart, { kind: 'timed' }>,
  window?: Window,
): Occurrence[] {
  const startDt = parseIsoLocalDateTime(start.startLocal);
  const formatter = formatterFor(start.timeZone);
  if (!startDt || !formatter) return [];

  let fromMs = -Infinity;
  let toMs = Infinity;
  if (window) {
    if (!('fromAt' in window)) return [];
    fromMs = Date.parse(window.fromAt);
    toMs = Date.parse(window.toAt);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs) || fromMs >= toMs) return [];
  }

  const startDate: CivilDate = { year: startDt.year, month: startDt.month, day: startDt.day };
  const week0Monday = week0MondayFor(startDate);
  const durationMs = start.durationMinutes * 60_000;
  const untilMs = rule.until?.kind === 'instant' ? rule.until.ms : null;

  let period = 0;
  if (window && rule.count === null) {
    const targetMs = fromMs - durationMs - H26_MS;
    const targetEpochDay = Math.floor(targetMs / MS_PER_DAY) - 1;
    const dt = new Date(targetEpochDay * MS_PER_DAY);
    const targetDate: CivilDate = {
      year: dt.getUTCFullYear(),
      month: dt.getUTCMonth() + 1,
      day: dt.getUTCDate(),
    };
    period = initialPeriodIndex(rule, startDate, week0Monday, targetDate);
  }

  const out: Occurrence[] = [];
  let prevStartMs: number | null = null;
  let count = 0;

  while (true) {
    if (compareDate(periodStartDate(rule, startDate, week0Monday, period), MAX_DATE) > 0) break;
    const candidates = candidatesForPeriod(rule, startDate, week0Monday, period);
    let stop = false;

    for (const d of candidates) {
      if (compareDate(d, startDate) < 0) continue;
      if (compareDate(d, MAX_DATE) > 0) {
        stop = true;
        break;
      }

      const startMs = resolveWallClock(
        {
          year: d.year,
          month: d.month,
          day: d.day,
          hour: startDt.hour,
          minute: startDt.minute,
          second: startDt.second,
        },
        formatter,
      );

      // Dateline skip (e.g. Pacific/Apia 2011-12-30): drop and do not count.
      if (prevStartMs !== null && startMs <= prevStartMs) continue;
      if (untilMs !== null && startMs > untilMs) {
        stop = true;
        break;
      }

      prevStartMs = startMs;
      count++;

      if (window && startMs >= toMs) {
        stop = true;
        break;
      }

      const endMs = startMs + durationMs;
      if (!window || (startMs < toMs && endMs > fromMs)) {
        out.push({ startAt: formatIsoInstant(startMs), endAt: formatIsoInstant(endMs) });
      }

      if (rule.count !== null && count >= rule.count) {
        stop = true;
        break;
      }
    }

    if (stop) break;
    period++;
  }

  return out;
}

function expandAllDay(
  rule: Rule,
  start: Extract<SeriesStart, { kind: 'allDay' }>,
  window?: Window,
): Occurrence[] {
  const startDate = parseIsoDate(start.startOn);
  const endDate = parseIsoDate(start.endOn);
  if (!startDate || !endDate) return [];

  let fromOn: CivilDate | null = null;
  let toOn: CivilDate | null = null;
  if (window) {
    if (!('fromOn' in window)) return [];
    fromOn = parseIsoDate(window.fromOn);
    toOn = parseIsoDate(window.toOn);
    if (!fromOn || !toOn || compareDate(fromOn, toOn) > 0) return [];
  }

  const spanDays = toEpochDays(endDate) - toEpochDays(startDate);
  const week0Monday = week0MondayFor(startDate);
  const untilDate = rule.until?.kind === 'date' ? rule.until.date : null;

  let period = 0;
  if (fromOn && rule.count === null) {
    const targetDate = addDays(fromOn, -spanDays);
    period = initialPeriodIndex(rule, startDate, week0Monday, targetDate);
  }

  const out: Occurrence[] = [];
  let count = 0;

  while (true) {
    if (compareDate(periodStartDate(rule, startDate, week0Monday, period), MAX_DATE) > 0) break;
    const candidates = candidatesForPeriod(rule, startDate, week0Monday, period);
    let stop = false;

    for (const d of candidates) {
      if (compareDate(d, startDate) < 0) continue;
      const occEnd = addDays(d, spanDays);
      if (compareDate(occEnd, MAX_DATE) > 0) {
        stop = true;
        break;
      }
      if (untilDate && compareDate(d, untilDate) > 0) {
        stop = true;
        break;
      }

      count++;

      if (toOn && compareDate(d, toOn) > 0) {
        stop = true;
        break;
      }

      if (!fromOn || !toOn || (compareDate(occEnd, fromOn) >= 0 && compareDate(d, toOn) <= 0)) {
        out.push({ startOn: formatIsoDate(d), endOn: formatIsoDate(occEnd) });
      }

      if (rule.count !== null && count >= rule.count) {
        stop = true;
        break;
      }
    }

    if (stop) break;
    period++;
  }

  return out;
}

export function expandRule(rule: Rule, start: SeriesStart, window?: Window): Occurrence[] {
  if (!window && rule.count === null && rule.until === null) return [];
  if (start.kind === 'timed') return expandTimed(rule, start, window);
  return expandAllDay(rule, start, window);
}
