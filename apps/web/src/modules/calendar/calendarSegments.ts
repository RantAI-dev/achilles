import { addDays, formatHour, formatShortDate } from '../../lib/schedule';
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
  // The day's own end instant is hour 24 whatever its wall clock reads (DST days are 23 or 25 hours).
  let endHour = endMs >= dayEndMs ? 24 : hourFloatOfWallClock(instantToWallClock(endMs, timeZone));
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
export function layoutSegments(
  items: readonly SegmentLayoutItem[],
  boxOf: (segment: CalendarSegment) => { topPx: number; heightPx: number } = segmentBox
): SegmentLayout[] {
  const boxes = items.map((item, index) => {
    const box = boxOf(item.segment);
    return { id: item.id, index, top: box.topPx, bottom: box.topPx + box.heightPx };
  });
  const sorted = [...boxes].sort((a, b) => a.top - b.top || a.bottom - b.bottom || a.index - b.index);
  // Stored by position: two items may share an id (two busy blocks of one person at one time).
  const laid: SegmentLayout[] = items.map((item) => ({ id: item.id, column: 0, columns: 1 }));

  let group: typeof sorted = [];
  let groupBottom = -Infinity;
  const flush = () => {
    if (group.length === 0) return;
    const columnEnds: number[] = [];
    const assigned: { index: number; column: number }[] = [];
    for (const box of group) {
      let column = columnEnds.findIndex((end) => end <= box.top + EPS_PX);
      if (column === -1) {
        column = columnEnds.length;
        columnEnds.push(box.bottom);
      } else {
        columnEnds[column] = box.bottom;
      }
      assigned.push({ index: box.index, column });
    }
    const columns = Math.max(1, columnEnds.length);
    for (const entry of assigned) laid[entry.index] = { id: items[entry.index].id, column: entry.column, columns };
    group = [];
    groupBottom = -Infinity;
  };

  for (const box of sorted) {
    if (group.length > 0 && box.top >= groupBottom - EPS_PX) flush();
    group.push(box);
    groupBottom = Math.max(groupBottom, box.bottom);
  }
  flush();

  return laid;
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
  // Stored by position: two bookings may share an id.
  const assigned: number[] = items.map(() => 0);
  for (const item of order) {
    let row = rowEnds.findIndex((end) => end <= item.startHour + 1e-6);
    if (row === -1) {
      row = rowEnds.length;
      rowEnds.push(item.endHour);
    } else {
      rowEnds[row] = Math.max(rowEnds[row], item.endHour);
    }
    assigned[item.index] = row;
  }
  const rows = Math.max(1, rowEnds.length);
  return items.map((item, index) => ({ id: item.id, row: assigned[index], rows }));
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

/**
 * The start label of a segment on its day. A card that starts on this day shows its start;
 * a card that began earlier shows "all day" when it fills the day, else the time it ends.
 */
export function segmentStartLabel(segment: CalendarSegment, range: SegmentRange, timeZone: string): string {
  if (!segment.continuesBefore) return formatHour(segment.startHour);
  if (segment.endHour >= 24) return 'all day';
  return `until ${formatHour(hourFloatOfWallClock(instantToWallClock(range.endAt, timeZone)))}`;
}

/**
 * Keys made unique in list order: the first use keeps its key, and each repeat gets the
 * lowest "~n" suffix that no key in the list uses.
 */
export function uniqueKeys(keys: readonly string[]): string[] {
  const taken = new Set(keys);
  const uses = new Map<string, number>();
  return keys.map((key) => {
    const count = (uses.get(key) ?? 0) + 1;
    uses.set(key, count);
    if (count === 1) return key;
    let n = count;
    while (taken.has(`${key}~${n}`)) n += 1;
    const unique = `${key}~${n}`;
    taken.add(unique);
    return unique;
  });
}

/** The real wall-clock range of an instant range, spaced as the day cards show it. */
export function spacedInstantRange(startAt: string, endAt: string, timeZone: string): string {
  return formatInstantRange(startAt, endAt, timeZone).replace('–', ' – ');
}
