import type { LocalTime, WorkingHours } from '../../lib/workingHours';

export interface HoursStripGeometry {
  /** The shaded working-hours band, as percentages of the 24-hour track. Null on a day off or without hours. */
  band: { left: number; width: number } | null;
  /** The current local time, as a percentage of the track. */
  markerLeft: number;
}

const MINUTES_PER_DAY = 24 * 60;

function toMinutes(hhmm: string): number {
  const [hours, minutes] = hhmm.split(':').map(Number);
  return hours * 60 + minutes;
}

/**
 * Where the band and the current time sit on a 24-hour strip. Null when the local time is unknown,
 * so the strip is hidden rather than drawn at a wrong place.
 */
export function hoursStripGeometry(
  hours: WorkingHours | null | undefined,
  local: LocalTime | null
): HoursStripGeometry | null {
  if (!local) return null;
  const markerLeft = (local.minutes / MINUTES_PER_DAY) * 100;
  if (!hours || !hours.days.includes(local.weekday)) return { band: null, markerLeft };
  const start = toMinutes(hours.start);
  const end = toMinutes(hours.end);
  return {
    band: {
      left: (start / MINUTES_PER_DAY) * 100,
      width: ((end - start) / MINUTES_PER_DAY) * 100,
    },
    markerLeft,
  };
}
