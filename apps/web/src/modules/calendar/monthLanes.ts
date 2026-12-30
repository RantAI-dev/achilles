import { eventOccursOnDate, type CalendarViewEvent } from './calendarMappers';

/** Lines a cell shows before "+N more". */
const CELL_LINES = 4;

/** One line of a month cell: an all-day bar, the empty line of a lane another day's bar uses, the holiday or a timed row. */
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
 * An all-day event keeps one lane for the whole week, so its bars stay on the same line. A cell shows at
 * most four lines, the last becoming "+N more" when the day does not fit, and a holiday takes one, after
 * the last bar. Timed rows fill the lines other days' bars leave empty, and a bar whose lane is past the
 * last line moves up to a free one. A bar joins the cell beside it only on the same line, so a piece
 * that moved, or follows a hidden day, starts with its title.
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

  const placed = days.map((day, i) => {
    const bars = day.filter((ev) => ev.isAllDay);
    const limit = CELL_LINES - (isHoliday(isos[i]) ? 1 : 0);
    // The "+N more" row takes the last line, so a full cell shows one line less.
    const room = day.length > limit ? limit - 1 : limit;
    const slots: (CalendarViewEvent | undefined)[] = Array.from({ length: room });
    for (const ev of bars) if ((lane.get(ev) ?? 0) < room) slots[lane.get(ev) ?? 0] = ev;
    const waiting = [...bars.filter((ev) => (lane.get(ev) ?? 0) >= room), ...day.filter((ev) => !ev.isAllDay)];
    for (let l = 0; l < room && waiting.length > 0; l++) if (!slots[l]) slots[l] = waiting.shift();
    while (slots.length > 0 && !slots[slots.length - 1]) slots.pop();
    return slots;
  });

  const at = (i: number, l: number) => (i >= 0 && i < isos.length ? placed[i][l] : undefined);
  return days.map((day, i) => {
    const lines = placed[i].map((ev, l): MonthLine => {
      if (!ev) return { kind: 'gap', lane: l };
      if (!ev.isAllDay) return { kind: 'row', event: ev };
      return { kind: 'bar', event: ev, joinLeft: at(i - 1, l) === ev, joinRight: at(i + 1, l) === ev };
    });
    const onLines = lines.filter((l) => l.kind !== 'gap').length;
    if (isHoliday(isos[i])) lines.splice(lines.reduce((after, l, n) => (l.kind === 'bar' ? n + 1 : after), 0), 0, { kind: 'holiday' });
    return { dayEvents: day, lines, hidden: day.length - onLines };
  });
}

/** Events of one day in month order: all-day first (earliest start, then longest span), then timed by start. */
export function sortDayEvents(events: readonly CalendarViewEvent[]): CalendarViewEvent[] {
  const spanStart = (e: CalendarViewEvent) => e.startOn ?? e.date;
  const spanEnd = (e: CalendarViewEvent) => e.endOn ?? spanStart(e);
  return [...events].sort((a, b) => {
    if (a.isAllDay !== b.isAllDay) return a.isAllDay ? -1 : 1;
    if (a.isAllDay) {
      return spanStart(a).localeCompare(spanStart(b)) || spanEnd(b).localeCompare(spanEnd(a)) || a.id.localeCompare(b.id);
    }
    return a.startHour - b.startHour;
  });
}
