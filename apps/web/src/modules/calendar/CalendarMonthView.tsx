import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { Building2, Plus } from 'lucide-react';
import { occurrenceKey } from './calendarOccurrence';
import { SeriesMark } from './SeriesMark';
import type { RoomResponse } from '../../api/clients/calendar';
import { formatHour, formatShortDate, type MonthGridCell } from '../../lib/schedule';
import type { CreateEventPrefill } from '../../store/calendarUiStore';
import type { CompanyHoliday } from '../../types/achilles';
import { COLOR_BAR, COLOR_STYLES } from './CalendarTimelineItems';
import { TODAY_BADGE } from '../../lib/calendarTone';
import {
  eventOccursOnDate,
  type CalendarViewEvent,
} from './calendarMappers';
import { EventPopoverBody } from './EventPopoverContent';
import { CancelledEventBadge } from './CancelledEventBadge';
import { CANCELLED_CHIP_CLASS, isCancelledEvent } from './cancelledEvent';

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
  onOpenCreateModal,
  onEditEvent,
}) => {
  const monthWeekdayLabels = weekStartsOn === 1 ? WEEKDAYS_MON_FIRST : WEEKDAYS_SUN_FIRST;

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-auto bg-background pb-24">
      <div className="grid grid-cols-7 border-b border-border bg-card/85 sticky top-0 z-10 shrink-0">
        {monthWeekdayLabels.map((label, idx) => {
          const jsWeekday = weekStartsOn === 1 ? (idx + 1) % 7 : idx;
          const isWorking = workingDays.includes(jsWeekday);
          return (
            <div
              key={label}
              className={`px-3 py-2 border-r border-border last:border-r-0 text-xs font-medium uppercase tracking-wider ${
                isWorking ? 'text-muted-foreground' : 'text-muted-foreground/60 bg-muted/25'
              }`}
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
        {monthGridCells.map((cell) => {
          const isToday = cell.iso === todayIso;
          const isSelected = cell.iso === selectedDate;
          const isWorkingDay = workingDays.includes(cell.weekday);
          const holiday = holidayByDate.get(cell.iso);

          const dayEvents = events
            .filter((ev) => eventOccursOnDate(ev, cell.iso))
            .sort((a, b) => {
              if (a.isAllDay !== b.isAllDay) return a.isAllDay ? -1 : 1;
              return a.startHour - b.startHour;
            });

          const maxPills = holiday ? 2 : 3;
          const shownEvents = dayEvents.slice(0, maxPills);
          const overflowCount = dayEvents.length - shownEvents.length;

          return (
            <div
              key={cell.iso}
              onClick={() => onOpenCreateModal({ date: cell.iso })}
              className={`group relative border-r border-b border-border [&:nth-child(7n)]:border-r-0 p-1.5 flex flex-col gap-1 transition-colors duration-150 cursor-pointer ${
                !cell.inCurrentMonth
                  ? 'bg-muted/25'
                  : !isWorkingDay
                    ? 'bg-muted/35'
                    : isSelected
                      ? 'bg-primary/[0.025]'
                      : 'bg-background hover:bg-muted/20'
              }`}
            >
              <div className="flex items-center justify-between gap-1">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectDay(cell.iso);
                  }}
                  className={`h-6 min-w-6 px-1.5 rounded-[6px] text-xs font-semibold tabular-nums inline-flex items-center justify-center transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] cursor-pointer ${
                    isToday
                      ? TODAY_BADGE
                      : isSelected
                        ? 'bg-accent text-foreground'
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

              {holiday && (
                <div
                  title={`${holiday.kind === 'public' ? 'Public Holiday' : 'Company Off'}: ${holiday.name}`}
                  className={`@container rounded border text-[11px] font-medium ${
                    holiday.kind === 'public'
                      ? 'cal-tone-red border-transparent bg-[var(--ce-bg)] text-[var(--ce-text)]'
                      : 'cal-tone-yellow border-transparent bg-[var(--ce-bg)] text-[var(--ce-text)]'
                  }`}
                >
                  <span className="block truncate px-1.5 py-0.5 @max-[6rem]:px-0.5 @max-[6rem]:[text-overflow:clip]">
                    {holiday.name}
                  </span>
                </div>
              )}

              <div className="space-y-1 min-w-0">
                {shownEvents.map((ev) => {
                  const cancelled = isCancelledEvent(ev);
                  const room = ev.roomId ? roomById.get(ev.roomId) : undefined;
                  const triggerKey = `month-${cell.iso}-${occurrenceKey(ev)}`;
                  const isOpen = selectedEventKey === triggerKey;

                  // Below 6rem (a phone) the chip shows only its title, clipped without an ellipsis,
                  // because the time and icons would leave room for one letter. The time and the
                  // repeat mark stay in the accessible name. An ordinary chip's padding sits on an
                  // inner row: a container query cannot style the container itself.
                  const chipBody = (
                    <>
                      {!cancelled && (
                        <span
                          className={`h-1.5 w-1.5 rounded-full shrink-0 @max-[6rem]:hidden ${COLOR_BAR[ev.color]}`}
                        />
                      )}
                      <span
                        className="text-[10px] opacity-75 tabular-nums shrink-0 @max-[6rem]:sr-only"
                      >
                        {ev.isAllDay ? 'All day' : formatHour(ev.startHour)}
                      </span>
                      <span
                        className={`truncate font-medium flex-1 min-w-0 @max-[6rem]:[text-overflow:clip] ${cancelled ? 'line-through decoration-muted-foreground' : ''}`}
                      >
                        <span className="@max-[6rem]:sr-only">
                          <SeriesMark row={ev} />
                        </span>
                        {ev.title}
                      </span>
                      {cancelled && <CancelledEventBadge />}
                      {room && (
                        <Building2 className="h-2.5 w-2.5 shrink-0 opacity-75 @max-[6rem]:hidden" />
                      )}
                    </>
                  );
                  return (
                    <Popover.Root
                      key={occurrenceKey(ev)}
                      open={isOpen}
                      onOpenChange={(open) => onSelectEventKey(open ? triggerKey : null)}
                    >
                      <Popover.Trigger
                        onClick={(e) => e.stopPropagation()}
                        className={
                          cancelled
                            ? `@container w-full rounded-[5px] border px-0.5 py-0.5 text-left text-[11px] font-medium flex items-center gap-0.5 min-w-0 transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${CANCELLED_CHIP_CLASS}`
                            : `@container w-full rounded-[5px] border text-left text-[11px] font-medium transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${COLOR_STYLES[ev.color]}`
                        }
                      >
                        {cancelled ? chipBody : (
                          <span className="flex items-center gap-1 px-1.5 py-0.5 min-w-0 w-full @max-[6rem]:px-0.5 @max-[6rem]:gap-0.5">
                            {chipBody}
                          </span>
                        )}
                      </Popover.Trigger>

                      <Popover.Portal>
                        <Popover.Positioner
                          side="right"
                          sideOffset={8}
                          align="start"
                          className="z-40"
                        >
                          <Popover.Popup
                            onClick={(e) => e.stopPropagation()}
                            className="w-80 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-4 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                            <EventPopoverBody
                              event={ev}
                              roomById={roomById}
                              onClose={() => onSelectEventKey(null)}
                              onEdit={onEditEvent}
                            />
                          </Popover.Popup>
                        </Popover.Positioner>
                      </Popover.Portal>
                    </Popover.Root>
                  );
                })}

                {overflowCount > 0 && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectDay(cell.iso);
                    }}
                    className="w-full rounded px-1.5 py-0.5 text-left text-[11px] font-medium text-primary hover:bg-primary/10 transition-colors duration-150 cursor-pointer tabular-nums"
                  >
                    +{overflowCount} more
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
