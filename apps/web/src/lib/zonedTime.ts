// Wall-clock time in an IANA zone, without a date library. Matches the server's rules
// (docs/calendar-meetings.md "Calendar"): a wall clock inside a DST gap shifts forward by the gap,
// and one inside a DST overlap takes the earlier instant.

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(timeZone: string): Intl.DateTimeFormat | null {
  if (!formatters.has(timeZone)) {
    try {
      formatters.set(
        timeZone,
        new Intl.DateTimeFormat('en-US', {
          timeZone,
          hourCycle: 'h23',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
      );
    } catch {
      formatters.set(timeZone, null);
    }
  }
  return formatters.get(timeZone) ?? null;
}

const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const DAY_MS = 86_400_000;

/** True when the runtime knows `timeZone`. */
export function isKnownTimeZone(timeZone: string): boolean {
  return formatterFor(timeZone) !== null;
}

/** Milliseconds `timeZone` is ahead of UTC at `instantMs`. Throws on an unknown zone. */
export function zoneOffsetMs(instantMs: number, timeZone: string): number {
  const formatter = formatterFor(timeZone);
  if (!formatter) throw new RangeError(`Unknown time zone ${timeZone}`);
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(instantMs))) parts[part.type] = part.value;
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second)
  );
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

/** Milliseconds of `YYYY-MM-DDTHH:MM[:SS]` read as if it were UTC, or null when malformed. */
export function parseWallClock(local: string): number | null {
  const m = WALL_CLOCK.exec(local);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '0'].map(Number);
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) {
    return null;
  }
  return ms;
}

/** The instant of a wall clock in `timeZone` (gap: shift forward; overlap: earlier). Null when malformed. */
export function wallClockToInstant(local: string, timeZone: string): Date | null {
  const naive = parseWallClock(local);
  if (naive === null || !isKnownTimeZone(timeZone)) return null;
  const before = zoneOffsetMs(naive - DAY_MS, timeZone);
  const after = zoneOffsetMs(naive + DAY_MS, timeZone);
  const candidates = [...new Set([before, after, zoneOffsetMs(naive, timeZone)])]
    .map((offset) => naive - offset)
    .filter((instant) => naive - zoneOffsetMs(instant, timeZone) === instant)
    .sort((a, b) => a - b);
  if (candidates.length > 0) return new Date(candidates[0]);
  // In a gap: keep the offset in force before it, which moves the wall clock forward by the gap.
  return new Date(naive - before);
}

/** The wall clock `YYYY-MM-DDTHH:MM:SS` of `instant` in `timeZone`. */
export function instantToWallClock(instant: Date | string | number, timeZone: string): string {
  const ms = new Date(instant).getTime();
  return new Date(ms + zoneOffsetMs(ms, timeZone)).toISOString().slice(0, 19);
}

/** The instant of midnight starting `date` (`YYYY-MM-DD`) in `timeZone`. */
export function startOfDayInstant(date: string, timeZone: string): Date | null {
  return wallClockToInstant(`${date}T00:00:00`, timeZone);
}

/** RFC 3339 UTC with exactly three decimals, the wire format of every `...At` field. */
export function toWireInstant(instant: Date): string {
  return instant.toISOString();
}
