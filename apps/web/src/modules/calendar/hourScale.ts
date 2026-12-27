import { HOUR_HEIGHT, type CalendarSegment } from './calendarSegments';

/** Height of a folded run of hours outside working hours. */
export const FOLD_HEIGHT = 32;

/** The least height of a card: one line of text. */
export const MIN_CARD_PX = 20;
/** A card moves down at most this far; past it the card would sit at the wrong time. */
const MAX_SHIFT_PX = 24;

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
  /** The hour at a pixel offset, held inside the open (unfolded) hours. */
  hourAt: (px: number) => number;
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

  const openFrom = early ? foldTo : 0;
  const openTo = late ? foldFrom : 24;
  const hourAt = (px: number) => Math.min(openTo, Math.max(openFrom, (px - offset) / hourPx));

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
    hourAt,
    isFolded,
  };
}

/** A box for a segment on the scale; a part inside a fold is clipped to the fold's edge. */
export function scaledBox(segment: CalendarSegment, scale: HourScale): { topPx: number; heightPx: number } {
  const from = scale.early ? Math.max(segment.startHour, scale.early.to) : segment.startHour;
  const to = scale.late ? Math.min(segment.endHour, scale.late.from) : segment.endHour;
  const top = scale.y(from);
  return { topPx: top + 2, heightPx: Math.max(MIN_CARD_PX, scale.y(Math.max(from, to)) - top - 4) };
}

/**
 * The drawn boxes of one day's segments. A card grown to MIN_CARD_PX can reach into the next event,
 * which starts after it ended: that one moves down to sit under it as its own line, instead of both
 * splitting the day into narrow columns. Segments that really overlap in time keep their place
 * and share the day in columns. A chain of moved cards that would move one too far, or run past
 * the end of the open hours (a fold or midnight), stays where its events are and shares columns.
 */
export function stackedBoxes(
  segments: readonly CalendarSegment[],
  scale: HourScale
): { topPx: number; heightPx: number }[] {
  const boxes = segments.map((segment) => scaledBox(segment, scale));
  const drawn = [...boxes];
  const order = segments.map((_, i) => i).sort((a, b) => segments[a].startHour - segments[b].startHour || a - b);
  // Each moved card joins the chain of the card it sits under.
  const chain = segments.map((_, i) => i);
  const root = (i: number): number => (chain[i] === i ? i : (chain[i] = root(chain[i])));
  order.forEach((i, at) => {
    let top = boxes[i].topPx;
    let under = -1;
    for (const j of order.slice(0, at)) {
      const below = drawn[j].topPx + drawn[j].heightPx + 1;
      if (segments[j].endHour <= segments[i].startHour && below > top) [top, under] = [below, j];
    }
    if (under < 0) return;
    // The card still ends where its event does, unless that leaves less than one line.
    drawn[i] = { topPx: top, heightPx: Math.max(MIN_CARD_PX, boxes[i].topPx + boxes[i].heightPx - top) };
    chain[root(i)] = root(under);
  });
  const end = scale.late ? scale.y(scale.late.from) : scale.totalPx;
  const broken = new Set(
    order
      .filter((i) => drawn[i].topPx - boxes[i].topPx > MAX_SHIFT_PX || drawn[i].topPx + drawn[i].heightPx > end)
      .map(root)
  );
  return drawn.map((box, i) => (broken.has(root(i)) ? boxes[i] : box));
}

/** The current hour where the grid draws it, or null inside a folded run, which has no line for it. */
export function openNowHour(scale: HourScale, nowHour: number | null): number | null {
  if (nowHour === null || (scale.early && nowHour < scale.early.to) || (scale.late && nowHour >= scale.late.from)) return null;
  return nowHour;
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
