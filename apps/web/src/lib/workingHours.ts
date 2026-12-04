/**
 * Local time and working hours for the directory profile (W2-7). Pure; uses only Intl. A time zone
 * the runtime's ICU does not know (the server list can be newer than the browser) reads as unknown,
 * never as an error.
 */

export interface WorkingHours {
  /** ISO weekdays, 1 = Monday to 7 = Sunday, ascending. */
  days: number[];
  /** `HH:MM`. */
  start: string;
  /** `HH:MM`, or `24:00`; later than `start`. */
  end: string;
}

export type WorkingState = 'working' | 'off_hours' | 'day_off' | 'unknown';

export interface LocalTime {
  /** `HH:MM`, 24-hour. */
  time: string;
  /** ISO weekday, 1 = Monday to 7 = Sunday. */
  weekday: number;
  /** Minutes since local midnight, 0 to 1439. */
  minutes: number;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const DAY_NAMES = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(timeZone: string): Intl.DateTimeFormat | null {
  if (!formatters.has(timeZone)) {
    let formatter: Intl.DateTimeFormat | null = null;
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      });
    } catch {
      formatter = null;
    }
    formatters.set(timeZone, formatter);
  }
  return formatters.get(timeZone) ?? null;
}

interface WallClock extends LocalTime {
  /** The wall-clock reading as if it were UTC, in ms; differences give the zone offset. */
  asUtc: number;
}

function wallClock(timeZone: string, now: Date): WallClock | null {
  const formatter = formatterFor(timeZone);
  if (!formatter) return null;
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(now)) parts[part.type] = part.value;
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  const weekday = WEEKDAYS[parts.weekday];
  if (!weekday || Number.isNaN(hour) || Number.isNaN(minute)) return null;
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), hour, minute);
  return {
    time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    weekday,
    minutes: hour * 60 + minute,
    asUtc,
  };
}

/** The wall-clock time in `timeZone` at `now`, or null when the zone is unknown to the runtime. */
export function localTimeIn(timeZone: string, now: Date): LocalTime | null {
  const clock = wallClock(timeZone, now);
  return clock ? { time: clock.time, weekday: clock.weekday, minutes: clock.minutes } : null;
}

export function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/**
 * Whether the person is inside their working hours at `now`: `start` is included and `end` is not.
 * A day not in `days` is `day_off`. Missing hours, a missing zone or an unknown zone is `unknown`.
 */
export function workingState(
  hours: WorkingHours | null | undefined,
  timeZone: string | null | undefined,
  now: Date
): WorkingState {
  if (!hours || !timeZone) return 'unknown';
  const local = localTimeIn(timeZone, now);
  if (!local) return 'unknown';
  if (!hours.days.includes(local.weekday)) return 'day_off';
  const inside = local.minutes >= toMinutes(hours.start) && local.minutes < toMinutes(hours.end);
  return inside ? 'working' : 'off_hours';
}

function formatDays(days: number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  if (sorted.length === 7) return 'Every day';
  const runs: number[][] = [];
  for (const day of sorted) {
    const last = runs[runs.length - 1];
    if (last && last[last.length - 1] === day - 1) last.push(day);
    else runs.push([day]);
  }
  return runs
    .map((run) =>
      run.length >= 3
        ? `${DAY_NAMES[run[0]]}–${DAY_NAMES[run[run.length - 1]]}`
        : run.map((d) => DAY_NAMES[d]).join(', ')
    )
    .join(', ');
}

/** `Mon–Fri · 09:00–18:00`; runs of three or more days collapse; '' when there are no hours. */
export function formatWorkingHours(hours: WorkingHours | null | undefined): string {
  if (!hours || hours.days.length === 0) return '';
  return `${formatDays(hours.days)} · ${hours.start}–${hours.end}`;
}

/**
 * How far `timeZone` is ahead of `viewerTimeZone` at `now`, in minutes (negative when behind), or
 * null when either zone is unknown to the runtime.
 */
export function offsetFromViewer(timeZone: string, viewerTimeZone: string, now: Date): number | null {
  const theirs = wallClock(timeZone, now);
  const mine = wallClock(viewerTimeZone, now);
  if (!theirs || !mine) return null;
  return Math.round((theirs.asUtc - mine.asUtc) / 60_000);
}
