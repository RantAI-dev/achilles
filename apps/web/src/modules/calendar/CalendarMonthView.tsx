import React, { useMemo } from 'react';
import { Plus } from 'lucide-react';
import { occurrenceKey } from './calendarOccurrence';
import type { RoomResponse } from '../../api/clients/calendar';
import { formatShortDate, type MonthGridCell } from '../../lib/schedule';
import type { CreateEventPrefill } from '../../store/calendarUiStore';
import type { CompanyHoliday } from '../../types/achilles';
import { TODAY_BADGE } from '../../lib/calendarTone';
import { useIsPhone } from '../../lib/phone';
import type { CalendarViewEvent } from './calendarMappers';
import { MonthEventItem } from './MonthEventItem';
import { layoutMonth } from './monthLanes';
import { MonthDayMore } from './MonthDayMore';
import { CalendarMonthPhone } from './CalendarMonthPhone';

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
  /** Phone: tapping a day picks it for the list under the grid instead of opening Day. */
  onPickDay: (iso: string) => void;
  onOpenCreateModal: (prefill?: CreateEventPrefill) => void;
  onEditEvent: (ev: CalendarViewEvent) => void;
}

export const CalendarMonthView: React.FC<CalendarMonthViewProps> = ({
  selectedDate,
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
  onPickDay,
  onOpenCreateModal,
  onEditEvent,
}) => {
  const isPhone = useIsPhone();
  const monthWeekdayLabels = weekStartsOn === 1 ? WEEKDAYS_MON_FIRST : WEEKDAYS_SUN_FIRST;
  const layouts = useMemo(
    () => layoutMonth(monthGridCells.map((c) => c.iso), events, (iso) => holidayByDate.has(iso)),
    [monthGridCells, events, holidayByDate]
  );

  if (isPhone) {
    return (
      <CalendarMonthPhone
        selectedDate={selectedDate}
        todayIso={todayIso}
        weekdayLabels={monthWeekdayLabels}
        workingDays={workingDays}
        monthGridCells={monthGridCells}
        holidayByDate={holidayByDate}
        events={events}
        roomById={roomById}
        selectedEventKey={selectedEventKey}
        onSelectEventKey={onSelectEventKey}
        onPickDay={onPickDay}
        onOpenCreateModal={onOpenCreateModal}
        onEditEvent={onEditEvent}
      />
    );
  }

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

          const { dayEvents, lines, hidden } = layouts[index];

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
                {lines.map((line) =>
                  line.kind === 'gap' ? (
                    <div key={`gap-${line.lane}`} aria-hidden className="h-5" />
                  ) : line.kind === 'holiday' ? (
                    holiday && (
                      <div
                        key="holiday"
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
                    )
                  ) : (
                    <MonthEventItem
                      key={occurrenceKey(line.event)}
                      event={line.event}
                      triggerKey={`month-${cell.iso}-${occurrenceKey(line.event)}`}
                      selectedEventKey={selectedEventKey}
                      onSelectEventKey={onSelectEventKey}
                      roomById={roomById}
                      onEditEvent={onEditEvent}
                      join={line.kind === 'bar' ? { left: line.joinLeft, right: line.joinRight } : undefined}
                    />
                  )
                )}

                {hidden > 0 && (
                  <MonthDayMore
                    iso={cell.iso}
                    hiddenCount={hidden}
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
