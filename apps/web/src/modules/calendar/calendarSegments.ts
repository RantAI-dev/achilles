import { addDays, formatShortDate } from '../../lib/schedule';
import { instantToWallClock, startOfDayInstant } from '../../lib/zonedTime';
import { formatInstantRange, hourFloatOfWallClock } from './calendarMappers';

export const HOUR_HEIGHT = 72;
export const GRID_HOURS: readonly number[] = Array.from({ length: 24 }, (_, h) => h);

export interface CalendarSegment {
  startHour: number;
  endHour: number;
  continuesBefore: boolean;
  continuesAfter: boolean;
}

export interface SegmentRange {
  startAt: string;
  endAt: string;
}

/**
 * The piece of `[startAt, endAt)` that falls on `dateIso` in `timeZone`, from the wall
 * clocks of the two instants. A range ending exactly at midnight has no segment on the
 * day that begins then. When clocks go back over a repeated hour, the wall-clock end can
 * read at or before the start on the same date; that segment instead ends at the start
 * plus the real elapsed time, capped at the day end.
 */
export function segmentOnDate(range: SegmentRange, dateIso: string, timeZone: string): CalendarSegment | null {
  const startMs = Date.parse(range.startAt);
  const endMs = Date.parse(range.endAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  const dayStart = startOfDayInstant(dateIso, timeZone);
  const nextDay = startOfDayInstant(addDays(dateIso, 1), timeZone);
  if (!dayStart || !nextDay) return null;
  const dayStartMs = dayStart.getTime();
  const dayEndMs = nextDay.getTime();

  if (startMs === endMs) {
    const wall = instantToWallClock(startMs, timeZone);
    if (wall.slice(0, 10) !== dateIso) return null;
    const hour = hourFloatOfWallClock(wall);
    return { startHour: hour, endHour: hour, continuesBefore: false, continuesAfter: false };
  }
  if (endMs <= dayStartMs || startMs >= dayEndMs) return null;

  const continuesBefore = startMs < dayStartMs;
  const continuesAfter = endMs > dayEndMs;
  const startHour = continuesBefore ? 0 : hourFloatOfWallClock(instantToWallClock(startMs, timeZone));
  let endHour = continuesAfter ? 24 : hourFloatOfWallClock(instantToWallClock(endMs, timeZone));
  if (!continuesBefore && !continuesAfter && endHour <= startHour) {
    endHour = Math.min(24, startHour + (endMs - startMs) / 3_600_000);
  }
  return { startHour, endHour: Math.max(endHour, startHour), continuesBefore, continuesAfter };
}

export interface SegmentBox {
  topPx: number;
  heightPx: number;
}

/** The drawn box of a segment: a 2px inset at the top and a 32px minimum card height. */
export function segmentBox(segment: CalendarSegment): SegmentBox {
  return {
    topPx: segment.startHour * HOUR_HEIGHT + 2,
    heightPx: Math.max(32, (segment.endHour - segment.startHour) * HOUR_HEIGHT - 4),
  };
}

export interface SegmentLayoutItem {
  id: string;
  segment: CalendarSegment;
}

export interface SegmentLayout {
  id: string;
  column: number;
  columns: number;
}

// Sub-pixel tolerance so boxes that touch exactly (within float noise) do not overlap.
const EPS_PX = 0.001;

/**
 * Columns for one day column, assigned per connected group of drawn boxes: items whose
 * boxes strictly overlap form a group, each item takes the first column free at its top
 * (touching boxes reuse a column), and every item in a group is narrowed to the group's
 * column count. Unrelated groups keep their own count.
 */
export function layoutSegments(items: readonly SegmentLayoutItem[]): SegmentLayout[] {
  const boxes = items.map((item, index) => {
    const box = segmentBox(item.segment);
    return { id: item.id, index, top: box.topPx, bottom: box.topPx + box.heightPx };
  });
  const sorted = [...boxes].sort((a, b) => a.top - b.top || a.bottom - b.bottom || a.index - b.index);
  const laid = new Map<string, SegmentLayout>();

  let group: typeof sorted = [];
  let groupBottom = -Infinity;
  const flush = () => {
    if (group.length === 0) return;
    const columnEnds: number[] = [];
    const assigned: { id: string; column: number }[] = [];
    for (const box of group) {
      let column = columnEnds.findIndex((end) => end <= box.top + EPS_PX);
      if (column === -1) {
        column = columnEnds.length;
        columnEnds.push(box.bottom);
      } else {
        columnEnds[column] = box.bottom;
      }
      assigned.push({ id: box.id, column });
    }
    const columns = Math.max(1, columnEnds.length);
    for (const entry of assigned) laid.set(entry.id, { id: entry.id, column: entry.column, columns });
    group = [];
    groupBottom = -Infinity;
  };

  for (const box of sorted) {
    if (group.length > 0 && box.top >= groupBottom - EPS_PX) flush();
    group.push(box);
    groupBottom = Math.max(groupBottom, box.bottom);
  }
  flush();

  return items.map((item) => laid.get(item.id) ?? { id: item.id, column: 0, columns: 1 });
}

export interface StackItem {
  id: string;
  startHour: number;
  endHour: number;
}

export interface StackLayout {
  id: string;
  row: number;
  rows: number;
}

/** Rows for one room row: overlapping drawn ranges stack, touching ranges reuse a row. */
export function stackSegments(items: readonly StackItem[]): StackLayout[] {
  const order = items
    .map((item, index) => ({ ...item, index }))
    .sort((a, b) => a.startHour - b.startHour || a.endHour - b.endHour || a.index - b.index);
  const rowEnds: number[] = [];
  const assigned = new Map<string, number>();
  for (const item of order) {
    let row = rowEnds.findIndex((end) => end <= item.startHour + 1e-6);
    if (row === -1) {
      row = rowEnds.length;
      rowEnds.push(item.endHour);
    } else {
      rowEnds[row] = Math.max(rowEnds[row], item.endHour);
    }
    assigned.set(item.id, row);
  }
  const rows = Math.max(1, rowEnds.length);
  return items.map((item) => ({ id: item.id, row: assigned.get(item.id) ?? 0, rows }));
}

/** The popover key of one segment: the first segment keeps the event's key, a continuation adds its date. */
export function segmentPopoverKey(baseKey: string, segment: CalendarSegment, dateIso: string): string {
  return segment.continuesBefore ? `${baseKey}-${dateIso}` : baseKey;
}

/** The accessible label of a continuation segment, which starts earlier than this day. */
export function segmentAriaLabel(
  label: string,
  segment: CalendarSegment,
  startAt: string,
  timeZone: string
): string | undefined {
  if (!segment.continuesBefore) return undefined;
  const startDate = instantToWallClock(startAt, timeZone).slice(0, 10);
  return `${label}, started earlier on ${formatShortDate(startDate)}`;
}

/** The real wall-clock range of an instant range, spaced as the day cards show it. */
export function spacedInstantRange(startAt: string, endAt: string, timeZone: string): string {
  return formatInstantRange(startAt, endAt, timeZone).replace('–', ' – ');
}
