import React, { useEffect, useMemo } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Clock, Plus } from 'lucide-react';
import { occurrenceKey } from './calendarOccurrence';
import { SeriesMark } from './SeriesMark';
import type { RoomResponse } from '../../api/clients/calendar';
import {
  formatDayHeader,
  formatHour,
  formatShortDate,
  getTimezoneShortLabel,
  getWeekday,
  type SecondaryTimezoneId,
  type TimezoneId,
} from '../../lib/schedule';
import { GRID_HOURS, HOUR_HEIGHT } from './calendarSegments';
import { scrollPopoverTriggerIntoView, useGridScroll } from './useGridScroll';
import { useSlotKeys } from './useSlotKeys';
import type { CreateEventPrefill } from '../../store/calendarUiStore';
import type { CompanyHoliday } from '../../types/achilles';
import { TimezoneHeaderCell } from './CalendarHeader';
import {
  COLOR_STYLES,
  CalendarTimelineItems,
  OutsideHoursBands,
  WorkingHoursTint,
} from './CalendarTimelineItems';
import {
  eventOccursOnDate,
  type CalendarBusyBlock,
  type CalendarViewEvent,
} from './calendarMappers';
import { EventPopoverBody } from './EventPopoverContent';
import { CancelledEventBadge } from './CancelledEventBadge';
import { CANCELLED_CHIP_CLASS, isCancelledEvent } from './cancelledEvent';
import { TODAY_BADGE } from '../../lib/calendarTone';

interface CalendarDayViewProps {
  selectedDate: string;
  todayIso: string;
  timeZone: string;
  workStartHour: number;
  workEndHour: number;
  workingDays: readonly number[];
  holidayByDate: ReadonlyMap<string, CompanyHoliday>;
  events: readonly CalendarViewEvent[];
  busyBlocks: readonly CalendarBusyBlock[];
  roomById: ReadonlyMap<string, RoomResponse>;
  primaryTimezone: TimezoneId;
  secondaryTimezone: SecondaryTimezoneId;
  timeColWidth: string;
  hasSecondaryTz: boolean;
  formatSecondaryHour: (h: number) => string;
  nowIndicatorTopPx: number | null;
  selectedEventKey: string | null;
  onSelectEventKey: (key: string | null) => void;
  onPrimaryTimezoneChange: (tz: TimezoneId) => void;
  onSecondaryTimezoneChange: (tz: SecondaryTimezoneId) => void;
  onOpenCreateModal: (prefill?: CreateEventPrefill) => void;
  onEditEvent: (ev: CalendarViewEvent) => void;
}

export const CalendarDayView: React.FC<CalendarDayViewProps> = ({
  selectedDate,
  todayIso,
  timeZone,
  workStartHour,
  workEndHour,
  workingDays,
  holidayByDate,
  events,
  busyBlocks,
  roomById,
  primaryTimezone,
  secondaryTimezone,
  timeColWidth,
  hasSecondaryTz,
  formatSecondaryHour,
  nowIndicatorTopPx,
  selectedEventKey,
  onSelectEventKey,
  onPrimaryTimezoneChange,
  onSecondaryTimezoneChange,
  onOpenCreateModal,
  onEditEvent,
}) => {
  const gridScroll = useGridScroll({ workStartHour });
  const slotInfos = useMemo(
    () => GRID_HOURS.map((h) => ({ key: `${selectedDate}T${h}`, dateIso: selectedDate, hour: h })),
    [selectedDate]
  );
  const initialSlotHour = Math.min(23, Math.max(0, Math.ceil(workStartHour)));
  const slotKeys = useSlotKeys({ slots: slotInfos, initialKey: `${selectedDate}T${initialSlotHour}`, mode: 'day' });
  useEffect(() => {
    if (selectedEventKey) scrollPopoverTriggerIntoView(gridScroll.scrollerRef.current, selectedEventKey);
  }, [selectedEventKey, gridScroll.scrollerRef]);
  const dayHoliday = holidayByDate.get(selectedDate);
  const dayIsWorking = workingDays.includes(getWeekday(selectedDate));
  const isToday = selectedDate === todayIso;
  const { weekdayShort, dayNumber, monthShort } = formatDayHeader(selectedDate);
  const primaryTzShort = getTimezoneShortLabel(primaryTimezone);
  const allDayEvents = events.filter((ev) => ev.isAllDay && eventOccursOnDate(ev, selectedDate));

  return (
    <div
      ref={gridScroll.scrollRef}
      onScroll={gridScroll.onScroll}
      data-calendar-scroll="day"
      className="flex-1 overflow-auto relative bg-background pb-24"
    >
      <div data-sticky-header className="sticky top-0 z-30 border-b border-border bg-card/95 backdrop-blur-xs">
        <div
          className="grid"
          style={{ gridTemplateColumns: `${timeColWidth} 1fr` }}
        >
          <TimezoneHeaderCell
            primaryTimezone={primaryTimezone}
            secondaryTimezone={secondaryTimezone}
            onPrimaryTimezoneChange={onPrimaryTimezoneChange}
            onSecondaryTimezoneChange={onSecondaryTimezoneChange}
          />

          <div className="px-4 py-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span
                className={`text-[11px] font-medium uppercase tracking-wider ${
                  isToday ? 'text-foreground' : 'text-muted-foreground'
                }`}
              >
                {weekdayShort}
              </span>
              {isToday ? (
                <span className="inline-flex items-center gap-1.5">
                  <span className="text-sm font-medium text-foreground">{monthShort}</span>
                  <span className={`inline-flex h-6 min-w-6 items-center justify-center px-1 text-sm font-semibold tabular-nums ${TODAY_BADGE}`}>
                    {dayNumber}
                  </span>
                </span>
              ) : (
                <span className="text-base font-medium text-foreground tabular-nums tracking-[-0.01em]">
                  {monthShort} {dayNumber}
                </span>
              )}
              {hasSecondaryTz && secondaryTimezone !== 'none' && (
                <span className="hidden sm:inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums ml-1">
                  <Clock className="h-3.5 w-3.5 text-primary" />
                  {primaryTzShort} + {secondaryTimezone}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {dayHoliday && (
                <span
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium ${
                    dayHoliday.kind === 'public'
                      ? 'cal-tone-red border-transparent bg-[var(--ce-bg)] text-[var(--ce-text)]'
                      : 'cal-tone-yellow border-transparent bg-[var(--ce-bg)] text-[var(--ce-text)]'
                  }`}
                >
                  {dayHoliday.kind === 'public' ? 'Public Holiday' : 'Company Off'}:{' '}
                  {dayHoliday.name}
                </span>
              )}
              {!dayHoliday && !dayIsWorking && (
                <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-muted-foreground">
                  Non-working day
                </span>
              )}
            </div>
          </div>
        </div>

        {allDayEvents.length > 0 && (
          <div
            data-allday-row
            className="grid border-t border-border/70 bg-card/60 max-h-32 overflow-y-auto"
            style={{ gridTemplateColumns: `${timeColWidth} minmax(0,1fr)` }}
          >
            <div className="px-2 py-1.5 border-r border-border text-[10px] font-medium text-muted-foreground text-right">
              All day
            </div>
            <div className="px-3 py-1.5 flex flex-wrap gap-1.5 min-w-0">
              {allDayEvents.map((ev) => {
                const cancelled = isCancelledEvent(ev);
                const triggerKey = `day-allday-${occurrenceKey(ev)}`;
                return (
                  <Popover.Root
                    key={occurrenceKey(ev)}
                    open={selectedEventKey === triggerKey}
                    onOpenChange={(open) => onSelectEventKey(open ? triggerKey : null)}
                  >
                    <Popover.Trigger
                      className={`inline-flex max-w-full min-w-0 items-center gap-1 rounded-[5px] border px-2 py-0.5 text-xs font-medium cursor-pointer transition-colors duration-150 ${cancelled ? CANCELLED_CHIP_CLASS : COLOR_STYLES[ev.color]}`}
                    >
                      <SeriesMark row={ev} className="h-2.5 w-2.5 shrink-0" />
                      <span className={`min-w-0 truncate ${cancelled ? 'line-through decoration-muted-foreground' : ''}`}>
                        {ev.title}
                      </span>
                      {cancelled && <CancelledEventBadge wordAlways />}
                    </Popover.Trigger>
                    <Popover.Portal>
                      <Popover.Positioner side="bottom" sideOffset={6} align="start" className="z-40">
                        <Popover.Popup className="w-80 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-4 outline-none">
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
            </div>
          </div>
        )}
      </div>

      <div className="grid relative" style={{ gridTemplateColumns: `${timeColWidth} 1fr` }}>
        <div className="border-r border-border bg-background">
          {GRID_HOURS.map((h) => (
            <div
              key={h}
              style={{ height: `${HOUR_HEIGHT}px` }}
              className={`px-2 pt-1.5 flex items-start text-[11px] font-medium text-muted-foreground tabular-nums select-none ${
                hasSecondaryTz ? 'justify-between gap-1' : 'justify-end'
              }`}
            >
              {hasSecondaryTz && <span className="opacity-65">{formatSecondaryHour(h)}</span>}
              <span>{formatHour(h)}</span>
            </div>
          ))}
        </div>

        <div
          onKeyDown={slotKeys.onGridKeyDown}
          className={`relative isolate ${isToday ? 'bg-primary/[0.015]' : ''}`}
        >
          <OutsideHoursBands workStartHour={workStartHour} workEndHour={workEndHour} />
          {!isToday && !dayIsWorking && (
            <WorkingHoursTint workStartHour={workStartHour} workEndHour={workEndHour} className="bg-muted/25" />
          )}
          {GRID_HOURS.map((h) => {
            const slotKey = `${selectedDate}T${h}`;
            return (
              <button
                key={h}
                type="button"
                tabIndex={slotKeys.tabIndexFor(slotKey)}
                data-slot-key={slotKey}
                onFocus={() => slotKeys.onSlotFocus(slotKey)}
                style={{ height: `${HOUR_HEIGHT}px`, scrollMarginTop: 'var(--cal-sticky-header-height, 64px)' }}
                aria-label={`Schedule on ${formatShortDate(selectedDate)} at ${formatHour(h)}`}
                onClick={() => onOpenCreateModal({ date: selectedDate, startHour: h })}
                className="group w-full border-b border-border/70 flex items-center justify-end px-4 hover:bg-primary/[0.04] transition-colors duration-150 cursor-pointer focus-visible:relative focus-visible:z-20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="opacity-0 group-hover:opacity-100 inline-flex items-center gap-1 rounded-md border border-border bg-background/95 px-2 py-1 text-xs font-medium text-muted-foreground shadow-2xs transition-opacity duration-150 tabular-nums">
                  <Plus className="h-3.5 w-3.5 text-primary" />
                  Schedule at {formatHour(h)}
                </span>
              </button>
            );
          })}

          {isToday && nowIndicatorTopPx !== null && (
            <div
              style={{ top: `${nowIndicatorTopPx}px` }}
              className="pointer-events-none absolute left-0 right-0 z-20 flex items-center"
            >
              <span className="-ml-1 h-2 w-2 rounded-full bg-primary shrink-0" />
              <div className="h-0.5 flex-1 bg-primary" />
            </div>
          )}

          <CalendarTimelineItems
            dateIso={selectedDate}
            isDayView={true}
            events={events}
            busyBlocks={busyBlocks}
            timeZone={timeZone}
            roomById={roomById}
            selectedEventKey={selectedEventKey}
            onSelectEventKey={onSelectEventKey}
            onEditEvent={onEditEvent}
          />
        </div>
      </div>
    </div>
  );
};
