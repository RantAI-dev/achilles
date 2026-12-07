import { civilDateTimeToUtcMs } from './date';
import type { CivilDateTime } from './types';

const H36_MS = 36 * 3_600_000;

const formatters = new Map<string, Intl.DateTimeFormat | null>();

export function formatterFor(timeZone: string): Intl.DateTimeFormat | null {
  if (!formatters.has(timeZone)) {
    let formatter: Intl.DateTimeFormat | null = null;
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      });
    } catch {
      formatter = null;
    }
    formatters.set(timeZone, formatter);
  }
  return formatters.get(timeZone) ?? null;
}

/**
 * Wall-clock reading in `formatter`'s zone at `instantMs`, expressed as if it were UTC (ms).
 * Differences against `instantMs` give the zone's UTC offset at that instant.
 */
export function wallClockAsUtcMs(formatter: Intl.DateTimeFormat, instantMs: number): number {
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of formatter.formatToParts(new Date(instantMs))) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        hour = Number(part.value) % 24;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'second':
        second = Number(part.value);
        break;
    }
  }
  return civilDateTimeToUtcMs({ year, month, day, hour, minute, second });
}

export function zoneOffsetMs(formatter: Intl.DateTimeFormat, instantMs: number): number {
  return wallClockAsUtcMs(formatter, instantMs) - instantMs;
}

/**
 * Resolve a wall-clock `CivilDateTime` in `timeZone` to a UTC instant (ms) using jiff-compatible
 * disambiguation: earlier instant on an overlap, shifted forward by the gap on a gap.
 */
export function resolveWallClock(dt: CivilDateTime, formatter: Intl.DateTimeFormat): number {
  const u = civilDateTimeToUtcMs(dt);
  const offU = zoneOffsetMs(formatter, u);
  const offBefore = zoneOffsetMs(formatter, u - offU - H36_MS);
  const offAfter = zoneOffsetMs(formatter, u - offU + H36_MS);
  const c1 = u - offBefore;
  const c2 = u - offAfter;
  const match1 = wallClockAsUtcMs(formatter, c1) === u;
  const match2 = c2 !== c1 && wallClockAsUtcMs(formatter, c2) === u;
  if (match1 && match2) return Math.min(c1, c2);
  if (match1) return c1;
  if (match2) return c2;
  return u - offBefore;
}
