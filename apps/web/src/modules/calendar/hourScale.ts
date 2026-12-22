import { HOUR_HEIGHT, type CalendarSegment } from './calendarSegments';

/** Height of a folded run of hours outside working hours. */
export const FOLD_HEIGHT = 32;

export type FoldEdge = 'early' | 'late';

export interface HourFold {
  edge: FoldEdge;
  from: number;
  to: number;
}

export interface HourRow {
  kind: 'hour' | 'fold';
  /** The hour for an hour row, the fold's first hour for a fold row. */
  hour: number;
  heightPx: number;
  fold?: HourFold;
}

export interface HourScale {
  workStartHour: number;
  workEndHour: number;
  early: HourFold | null;
  late: HourFold | null;
  hourPx: number;
  rows: HourRow[];
  /** Hours drawn as their own row (not folded). */
  visibleHours: number[];
  totalPx: number;
  /** Pixel offset of an hour (0–24, fractions allowed) from the top of the grid. */
  y: (hour: number) => number;
  /** True when the segment lies wholly inside a folded run, so it is counted instead of drawn. */
  isFolded: (segment: CalendarSegment) => FoldEdge | null;
}

/**
 * The vertical scale of a day grid. Hours before work start and after work end can each fold into
 * one FOLD_HEIGHT row; every other hour is `hourPx` tall (HOUR_HEIGHT, or more to fill the panel). Nothing folds when work hours are empty.
 */
export function buildHourScale(
  workStartHour: number,
  workEndHour: number,
  folded: { early: boolean; late: boolean },
  hourPx: number = HOUR_HEIGHT
): HourScale {
  const start = Math.min(24, Math.max(0, workStartHour));
  const end = Math.max(start, Math.min(24, Math.max(0, workEndHour)));
  const hasWork = end > start;
  // Folds stop at whole hours, so a 08:30 start keeps the 08:00 row and its shaded half.
  const foldTo = Math.floor(start);
  const foldFrom = Math.ceil(end);
  const early: HourFold | null = hasWork && folded.early && foldTo > 0 ? { edge: 'early', from: 0, to: foldTo } : null;
  const late: HourFold | null = hasWork && folded.late && foldFrom < 24 ? { edge: 'late', from: foldFrom, to: 24 } : null;

  const offset = early ? FOLD_HEIGHT - foldTo * hourPx : 0;
  const lateTop = foldFrom * hourPx + offset;
  const y = (hour: number) => {
    const h = Math.min(24, Math.max(0, hour));
    if (early && h <= foldTo) return (h / foldTo) * FOLD_HEIGHT;
    if (late && h >= foldFrom) return lateTop + ((h - foldFrom) / (24 - foldFrom)) * FOLD_HEIGHT;
    return h * hourPx + offset;
  };

  const rows: HourRow[] = [];
  if (early) rows.push({ kind: 'fold', hour: 0, heightPx: FOLD_HEIGHT, fold: early });
  for (let h = early ? foldTo : 0; h < (late ? foldFrom : 24); h++) {
    rows.push({ kind: 'hour', hour: h, heightPx: hourPx });
  }
  if (late) rows.push({ kind: 'fold', hour: foldFrom, heightPx: FOLD_HEIGHT, fold: late });

  const isFolded = (segment: CalendarSegment): FoldEdge | null => {
    if (early && segment.endHour <= foldTo) return 'early';
    if (late && segment.startHour >= foldFrom) return 'late';
    return null;
  };

  return {
    workStartHour: start,
    workEndHour: end,
    early,
    late,
    hourPx,
    rows,
    visibleHours: rows.filter((row) => row.kind === 'hour').map((row) => row.hour),
    totalPx: rows.reduce((sum, row) => sum + row.heightPx, 0),
    y,
    isFolded,
  };
}

/** A box for a segment on the scale; a part inside a fold is clipped to the fold's edge. */
export function scaledBox(segment: CalendarSegment, scale: HourScale): { topPx: number; heightPx: number } {
  const from = scale.early ? Math.max(segment.startHour, scale.early.to) : segment.startHour;
  const to = scale.late ? Math.min(segment.endHour, scale.late.from) : segment.endHour;
  const top = scale.y(from);
  return { topPx: top + 2, heightPx: Math.max(32, scale.y(Math.max(from, to)) - top - 4) };
}

/** "2 events", "1 busy", "1 event · 2 busy": what a folded run holds. */
export function foldCountText(events: number, busy: number): string {
  const counts = [events > 0 && `${events} ${events === 1 ? 'event' : 'events'}`, busy > 0 && `${busy} busy`];
  return counts.filter(Boolean).join(' · ');
}

/** "00:00–09:00" for a fold. */
export function foldLabel(fold: HourFold): string {
  const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;
  return `${hh(fold.from)}–${hh(fold.to)}`;
}
