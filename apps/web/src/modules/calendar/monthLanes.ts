import { eventOccursOnDate, type CalendarViewEvent } from './calendarMappers';
import { sortDayEvents } from './MonthEventItem';

/** Lines a cell shows before "+N more". */
const CELL_LINES = 4;

/** One line of a month cell: an all-day bar, the gap of a lane another day's bar uses, the holiday or a timed row. */
export type MonthLine =
  | { kind: 'bar'; event: CalendarViewEvent; joinLeft: boolean; joinRight: boolean }
  | { kind: 'gap'; lane: number }
  | { kind: 'holiday' }
  | { kind: 'row'; event: CalendarViewEvent };

/** `dayEvents` is the whole day for "+N more"; `hidden` counts the events not on a line. */
export interface MonthCellLayout { dayEvents: CalendarViewEvent[]; lines: MonthLine[]; hidden: number }

/** Lays out the month grid, a week row at a time. */
export function layoutMonth(isos: readonly string[], events: readonly CalendarViewEvent[], isHoliday: (iso: string) => boolean) {
  const cells: MonthCellLayout[] = [];
  for (let i = 0; i < isos.length; i += 7) cells.push(...layoutWeek(isos.slice(i, i + 7), events, isHoliday));
  return cells;
}

/**
 * An all-day event keeps one lane for the whole week, so its bars stay on the same line, and a lane a
 * cell does not use stays as a gap. A cell shows at most four lines, the last becoming "+N more" when
 * the day does not fit; a holiday always takes one, after the bars so a bar spanning into it stays on
 * its line. A bar joins the cell beside it only when that cell shows it, so a piece after a hidden day
 * starts with its title.
 */
function layoutWeek(isos: readonly string[], events: readonly CalendarViewEvent[], isHoliday: (iso: string) => boolean): MonthCellLayout[] {
  const days = isos.map((iso) => sortDayEvents(events.filter((ev) => eventOccursOnDate(ev, iso))));

  // Day by day, each in month order, so a bar that starts earlier (or runs longer) takes the upper lane.
  const lane = new Map<CalendarViewEvent, number>();
  const taken = isos.map(() => new Set<number>());
  for (const day of days) {
    for (const ev of day) {
      if (!ev.isAllDay || lane.has(ev)) continue;
      const on = days.flatMap((d, i) => (d.includes(ev) ? [i] : []));
      let l = 0;
      while (on.some((i) => taken[i].has(l))) l++;
      lane.set(ev, l);
      for (const i of on) taken[i].add(l);
    }
  }

  const shown = days.map((day, i) => {
    const bars = day.filter((ev) => ev.isAllDay);
    const laneCount = bars.reduce((n, ev) => Math.max(n, (lane.get(ev) ?? 0) + 1), 0);
    const items: (CalendarViewEvent | number)[] = [];
    for (let l = 0; l < laneCount; l++) items.push(bars.find((ev) => lane.get(ev) === l) ?? l);
    items.push(...day.filter((ev) => !ev.isAllDay));
    const limit = CELL_LINES - (isHoliday(isos[i]) ? 1 : 0);
    // The "+N more" row takes the last line, so a full cell shows one line less.
    const visible = items.length > limit ? items.slice(0, limit - 1) : items;
    while (typeof visible[visible.length - 1] === 'number') visible.pop();
    return visible;
  });

  const shows = (i: number, ev: CalendarViewEvent) => i >= 0 && i < isos.length && shown[i].includes(ev);
  return days.map((day, i) => {
    const lines = shown[i].map((item): MonthLine => {
      if (typeof item === 'number') return { kind: 'gap', lane: item };
      if (!item.isAllDay) return { kind: 'row', event: item };
      return { kind: 'bar', event: item, joinLeft: shows(i - 1, item), joinRight: shows(i + 1, item) };
    });
    const onLines = lines.length - lines.filter((l) => l.kind === 'gap').length;
    if (isHoliday(isos[i])) lines.splice(lines.filter((l) => l.kind !== 'row').length, 0, { kind: 'holiday' });
    return { dayEvents: day, lines, hidden: day.length - onLines };
  });
}
