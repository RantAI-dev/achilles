import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { Plus } from 'lucide-react';
import type { RoomResponse } from '../../api/clients/calendar';
import { cn } from '../../lib/cn';
import { formatShortDate, getTimezoneIana, type MonthGridCell } from '../../lib/schedule';
import { TODAY_BADGE, toneClass } from '../../lib/calendarTone';
import { useCalendarUiStore, type CreateEventPrefill } from '../../store/calendarUiStore';
import type { CompanyHoliday } from '../../types/achilles';
import { COLOR_BAR, COLOR_STYLES } from './CalendarTimelineItems';
import { eventOccursOnDate, formatInstantRange, type CalendarViewEvent } from './calendarMappers';
import { occurrenceKey } from './calendarOccurrence';
import { CancelledEventBadge } from './CancelledEventBadge';
import { CANCELLED_CHIP_CLASS, isCancelledEvent } from './cancelledEvent';
import { EventPopoverBody } from './EventPopoverContent';
import { EVENT_POPOVER_SURFACE } from './eventPopoverSurface';
import { sortDayEvents } from './monthLanes';
import { SeriesMark } from './SeriesMark';

interface CalendarMonthPhoneProps {
  selectedDate: string;
  todayIso: string;
  weekdayLabels: readonly string[];
  workingDays: readonly number[];
  monthGridCells: readonly MonthGridCell[];
  holidayByDate: ReadonlyMap<string, CompanyHoliday>;
  events: readonly CalendarViewEvent[];
  roomById: ReadonlyMap<string, RoomResponse>;
  selectedEventKey: string | null;
  onSelectEventKey: (key: string | null) => void;
  onPickDay: (iso: string) => void;
  onOpenCreateModal: (prefill?: CreateEventPrefill) => void;
  onEditEvent: (ev: CalendarViewEvent) => void;
}

const holidayTone = (h: CompanyHoliday) => toneClass(h.kind === 'public' ? 'red' : 'yellow');

/**
 * Month on a phone, like iOS Calendar: a compact grid with up to three marks per day (a dash for
 * an all-day event or holiday, a dot for a timed one), and the picked day's events listed below.
 */
export const CalendarMonthPhone: React.FC<CalendarMonthPhoneProps> = ({
  selectedDate,
  todayIso,
  weekdayLabels,
  workingDays,
  monthGridCells,
  holidayByDate,
  events,
  roomById,
  selectedEventKey,
  onSelectEventKey,
  onPickDay,
  onOpenCreateModal,
  onEditEvent,
}) => {
  const dayEvents = (iso: string) => sortDayEvents(events.filter((ev) => eventOccursOnDate(ev, iso)));
  const picked = dayEvents(selectedDate);
  const pickedHoliday = holidayByDate.get(selectedDate);
  const count = picked.length + (pickedHoliday ? 1 : 0);

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-y-auto bg-background">
      <div className="grid grid-cols-7 px-2 pt-1 pb-0.5 text-center text-[11px] text-muted-foreground">
        {weekdayLabels.map((label) => (
          <span key={label} aria-hidden="true">{label.slice(0, 1)}</span>
        ))}
      </div>
      <div className="grid grid-cols-7 px-2" role="group" aria-label="Month">
        {monthGridCells.map((cell) => {
          const isToday = cell.iso === todayIso;
          const isPicked = cell.iso === selectedDate;
          const holiday = holidayByDate.get(cell.iso);
          const evs = dayEvents(cell.iso);
          const marks = [
            ...(holiday ? [{ key: 'holiday', bar: true, cls: `${holidayTone(holiday)} bg-[var(--ce-bar)]` }] : []),
            ...evs.map((ev) => ({ key: occurrenceKey(ev), bar: ev.isAllDay, cls: isCancelledEvent(ev) ? 'bg-muted-foreground/40' : COLOR_BAR[ev.color] })),
          ].slice(0, 3);
          const total = evs.length + (holiday ? 1 : 0);
          return (
            <button
              key={cell.iso}
              type="button"
              aria-pressed={isPicked}
              aria-label={`${formatShortDate(cell.iso)}${total ? `, ${total} event${total > 1 ? 's' : ''}` : ''}`}
              onClick={() => onPickDay(cell.iso)}
              className="h-[52px] flex flex-col items-center gap-1 pt-1 rounded-xl transition-colors duration-150 active:bg-muted cursor-pointer"
            >
              <span
                className={cn(
                  'h-8 w-8 grid place-items-center text-[15px] tabular-nums transition-[background-color,color] duration-150',
                  isToday
                    ? `${TODAY_BADGE} rounded-[9px] font-semibold`
                    : isPicked
                      ? 'rounded-[9px] bg-foreground text-background font-semibold'
                      : !cell.inCurrentMonth
                        ? 'text-muted-foreground/55'
                        : !workingDays.includes(cell.weekday)
                          ? 'text-muted-foreground'
                          : 'text-foreground'
                )}
              >
                {cell.dayNumber}
              </span>
              <span className="flex h-[5px] items-center gap-[3px]" aria-hidden="true">
                {marks.map((m) => (
                  <i key={m.key} className={cn('h-[5px] rounded-full', m.bar ? 'w-3' : 'w-[5px]', m.cls)} />
                ))}
              </span>
            </button>
          );
        })}
      </div>

      <section aria-label={`Events on ${formatShortDate(selectedDate)}`} className="mt-1.5 border-t border-border px-4 pt-3 pb-28">
        <h3 className="mb-2.5 flex items-baseline gap-2 text-[13px] font-semibold">
          {formatShortDate(selectedDate)}
          <span className="text-xs font-normal text-muted-foreground tabular-nums">
            {count ? `${count} event${count > 1 ? 's' : ''}` : 'No events'}
          </span>
        </h3>
        {pickedHoliday && (
          <div className={`${holidayTone(pickedHoliday)} mb-2 rounded-lg bg-[var(--ce-bg)] px-3 py-2 text-[13px] font-medium text-[var(--ce-text)]`}>
            {pickedHoliday.name}
          </div>
        )}
        <div className="space-y-2">
          {picked.map((ev) => (
            <PhoneAgendaItem
              key={occurrenceKey(ev)}
              event={ev}
              triggerKey={`month-${selectedDate}-${occurrenceKey(ev)}`}
              roomById={roomById}
              selectedEventKey={selectedEventKey}
              onSelectEventKey={onSelectEventKey}
              onEditEvent={onEditEvent}
            />
          ))}
        </div>
        {count === 0 && (
          <button
            type="button"
            onClick={() => onOpenCreateModal({ date: selectedDate })}
            className="-ml-2 inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-[13px] text-muted-foreground active:bg-muted cursor-pointer"
          >
            <Plus className="h-4 w-4" />
            New event
          </button>
        )}
      </section>
    </div>
  );
};

const PhoneAgendaItem: React.FC<{
  event: CalendarViewEvent;
  triggerKey: string;
  roomById: ReadonlyMap<string, RoomResponse>;
  selectedEventKey: string | null;
  onSelectEventKey: (key: string | null) => void;
  onEditEvent: (ev: CalendarViewEvent) => void;
}> = ({ event: ev, triggerKey, roomById, selectedEventKey, onSelectEventKey, onEditEvent }) => {
  const viewerZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const cancelled = isCancelledEvent(ev);
  const room = ev.roomId ? roomById.get(ev.roomId) : undefined;
  // The real instants, as the details show them: an hour count runs past midnight and across a clock change.
  const range = formatInstantRange(ev.startAt, ev.endAt, viewerZone);
  const [start, end] = range.split('–');
  return (
    <div className="grid grid-cols-[46px_1fr] gap-2.5">
      <span aria-hidden="true" className="pt-1.5 text-xs leading-tight text-muted-foreground tabular-nums">
        {ev.isAllDay ? 'All day' : <>{start}<br /><span className="text-muted-foreground/70">{end}</span></>}
      </span>
      <Popover.Root open={selectedEventKey === triggerKey} onOpenChange={(open) => onSelectEventKey(open ? triggerKey : null)}>
        <Popover.Trigger
          className={cn(
            'relative min-w-0 rounded-lg border py-1.5 pr-2.5 pl-3 text-left transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer',
            cancelled ? CANCELLED_CHIP_CLASS : `${COLOR_STYLES[ev.color]} before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:rounded-l-lg before:bg-[var(--ce-bar)]`
          )}
        >
          <span className="sr-only">{ev.isAllDay ? 'All day' : range} </span>
          <span className={cn('flex items-center gap-1.5 text-[13px] font-semibold', cancelled && 'line-through decoration-muted-foreground')}>
            <span className="truncate min-w-0"><SeriesMark row={ev} />{ev.title}</span>
            {cancelled && <CancelledEventBadge wordAlways />}
          </span>
          {room ? (
            <span className="block truncate text-xs opacity-80">{room.name}</span>
          ) : (
            !ev.isAllDay && <span aria-hidden="true" className="block truncate text-xs opacity-80 tabular-nums">{range}</span>
          )}
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner side="bottom" sideOffset={6} align="start" className="z-40">
            <Popover.Popup className={EVENT_POPOVER_SURFACE}>
              <EventPopoverBody event={ev} roomById={roomById} onClose={() => onSelectEventKey(null)} onEdit={onEditEvent} />
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
};
