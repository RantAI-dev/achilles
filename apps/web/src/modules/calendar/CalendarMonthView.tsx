import React from 'react';
import { Plus } from 'lucide-react';
import { occurrenceKey } from './calendarOccurrence';
import type { RoomResponse } from '../../api/clients/calendar';
import { formatShortDate, type MonthGridCell } from '../../lib/schedule';
import type { CreateEventPrefill } from '../../store/calendarUiStore';
import type { CompanyHoliday } from '../../types/achilles';
import { TODAY_BADGE } from '../../lib/calendarTone';
import { eventOccursOnDate, type CalendarViewEvent } from './calendarMappers';
import { MonthEventItem, sortDayEvents } from './MonthEventItem';
import { MonthDayMore } from './MonthDayMore';

/** Lines a cell shows before "+N more": the holiday, all-day bars and timed rows share them. */
const CELL_LINES = 4;

const WEEKDAYS_MON_FIRST = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const WEEKDAYS_SUN_FIRST = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;


interface CalendarMonthViewProps {
  selectedDate: string;
  todayIso: string;
  weekStartsOn: 0 | 1;
  workingDays: readonly number[];
  monthGridCells: readonly MonthGridCell[];
  holidayByDate: ReadonlyMap<string, CompanyHoliday>;
  events: readonly CalendarViewEvent[];
  roomById: ReadonlyMap<string, RoomResponse>;
  selectedEventKey: string | null;
  onSelectEventKey: (key: string | null) => void;
  onSelectDay: (iso: string) => void;
  onOpenCreateModal: (prefill?: CreateEventPrefill) => void;
  onEditEvent: (ev: CalendarViewEvent) => void;
}

export const CalendarMonthView: React.FC<CalendarMonthViewProps> = ({
  todayIso,
  weekStartsOn,
  workingDays,
  monthGridCells,
  holidayByDate,
  events,
  roomById,
  selectedEventKey,
  onSelectEventKey,
  onSelectDay,
  onOpenCreateModal,
  onEditEvent,
}) => {
  const monthWeekdayLabels = weekStartsOn === 1 ? WEEKDAYS_MON_FIRST : WEEKDAYS_SUN_FIRST;

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-auto bg-background">
      <div className="grid grid-cols-7 border-b border-border bg-background sticky top-0 z-10 shrink-0">
        {monthWeekdayLabels.map((label, idx) => {
          const jsWeekday = weekStartsOn === 1 ? (idx + 1) % 7 : idx;
          const isWorking = workingDays.includes(jsWeekday);
          return (
            <div
              key={label}
              className={`px-2.5 py-1.5 text-xs ${isWorking ? 'text-muted-foreground' : 'text-muted-foreground/60'}`}
            >
              {label}
            </div>
          );
        })}
      </div>

      <div
        className="grid grid-cols-7 flex-1 min-h-0"
        style={{
          gridTemplateRows: `repeat(${monthGridCells.length / 7}, minmax(120px, 1fr))`,
        }}
      >
        {monthGridCells.map((cell, index) => {
          const isToday = cell.iso === todayIso;
          const isWorkingDay = workingDays.includes(cell.weekday);
          const holiday = holidayByDate.get(cell.iso);

          const dayEvents = sortDayEvents(events.filter((ev) => eventOccursOnDate(ev, cell.iso)));

          const lines = CELL_LINES - (holiday ? 1 : 0);
          // The "+N more" row takes the last line, so a full cell shows one event less.
          const shownEvents = dayEvents.length > lines ? dayEvents.slice(0, lines - 1) : dayEvents;
          const overflowCount = dayEvents.length - shownEvents.length;

          return (
            <div
              key={cell.iso}
              onClick={() => onOpenCreateModal({ date: cell.iso })}
              className={`group relative border-r border-b border-border [&:nth-child(7n)]:border-r-0 p-1.5 flex flex-col gap-px transition-colors duration-150 cursor-pointer ${
                !cell.inCurrentMonth
                  ? 'bg-muted/25'
                  : !isWorkingDay
                    ? 'bg-muted/35'
                    : 'bg-background hover:bg-muted/20'
              }`}
            >
              <div className="mb-0.5 flex items-center justify-between gap-1">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectDay(cell.iso);
                  }}
                  className={`h-6 min-w-6 px-1.5 rounded-[6px] text-xs font-semibold tabular-nums inline-flex items-center justify-center transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] cursor-pointer ${
                    isToday
                      ? TODAY_BADGE
                      : cell.inCurrentMonth
                          ? 'text-foreground hover:bg-accent'
                          : 'text-muted-foreground/55 hover:bg-accent'
                  }`}
                >
                  {cell.dayNumber}
                </button>

                <button
                  type="button"
                  aria-label={`New event on ${formatShortDate(cell.iso)}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenCreateModal({ date: cell.iso });
                  }}
                  className="h-5 w-5 rounded flex items-center justify-center text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-accent hover:text-foreground transition-[opacity,transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>

              <div className="space-y-px min-w-0">
                {shownEvents.filter((ev) => ev.isAllDay).map((ev) => (
                  <MonthEventItem
                    key={occurrenceKey(ev)}
                    event={ev}
                    triggerKey={`month-${cell.iso}-${occurrenceKey(ev)}`}
                    selectedEventKey={selectedEventKey}
                    onSelectEventKey={onSelectEventKey}
                    roomById={roomById}
                    onEditEvent={onEditEvent}
                    join={ev.isAllDay ? {
                      left: index % 7 !== 0 && eventOccursOnDate(ev, monthGridCells[index - 1].iso),
                      right: index % 7 !== 6 && index + 1 < monthGridCells.length && eventOccursOnDate(ev, monthGridCells[index + 1].iso),
                    } : undefined}
                  />
                ))}
                {/* After the all-day bars, so a bar spanning into a holiday stays on the same line. */}
                {holiday && (
                  <div
                    title={`${holiday.kind === 'public' ? 'Public Holiday' : 'Company Off'}: ${holiday.name}`}
                    className={`@container h-5 flex items-center rounded-[5px] border text-xs font-medium ${
                      holiday.kind === 'public'
                        ? 'cal-tone-red border-transparent bg-[var(--ce-bg)] text-[var(--ce-text)]'
                        : 'cal-tone-yellow border-transparent bg-[var(--ce-bg)] text-[var(--ce-text)]'
                    }`}
                  >
                    <span className="block w-full truncate px-1.5 @max-[6rem]:px-0.5 @max-[6rem]:[text-overflow:clip]">
                      {holiday.name}
                    </span>
                  </div>
                )}
                {shownEvents.filter((ev) => !ev.isAllDay).map((ev) => (
                  <MonthEventItem
                    key={occurrenceKey(ev)}
                    event={ev}
                    triggerKey={`month-${cell.iso}-${occurrenceKey(ev)}`}
                    selectedEventKey={selectedEventKey}
                    onSelectEventKey={onSelectEventKey}
                    roomById={roomById}
                    onEditEvent={onEditEvent}
                    join={ev.isAllDay ? {
                      left: index % 7 !== 0 && eventOccursOnDate(ev, monthGridCells[index - 1].iso),
                      right: index % 7 !== 6 && index + 1 < monthGridCells.length && eventOccursOnDate(ev, monthGridCells[index + 1].iso),
                    } : undefined}
                  />
                ))}

                {overflowCount > 0 && (
                  <MonthDayMore
                    iso={cell.iso}
                    hiddenCount={overflowCount}
                    events={dayEvents}
                    roomById={roomById}
                    selectedEventKey={selectedEventKey}
                    onSelectEventKey={onSelectEventKey}
                    onEditEvent={onEditEvent}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
