import React, { useEffect, useMemo } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Plus } from 'lucide-react';
import { occurrenceKey } from './calendarOccurrence';
import { SeriesMark } from './SeriesMark';
import type { RoomResponse } from '../../api/clients/calendar';
import {
  formatDayHeader,
  formatHour,
  formatShortDate,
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
import { TODAY_BADGE } from '../../lib/calendarTone';
import {
  eventOccursOnDate,
  type CalendarBusyBlock,
  type CalendarViewEvent,
} from './calendarMappers';
import { EventPopoverBody } from './EventPopoverContent';
import { CancelledEventBadge } from './CancelledEventBadge';
import { CANCELLED_CHIP_CLASS, isCancelledEvent } from './cancelledEvent';

interface CalendarWeekViewProps {
  visibleWeekDates: readonly string[];
  selectedDate: string;
  todayIso: string;
  timeZone: string;
  workStartHour: number;
  workEndHour: number;
  workingDays: readonly number[];
  showNonWorkingDays: boolean;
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
  onSelectDay: (iso: string) => void;
  onOpenCreateModal: (prefill?: CreateEventPrefill) => void;
  onEditEvent: (ev: CalendarViewEvent) => void;
}

export const CalendarWeekView: React.FC<CalendarWeekViewProps> = ({
  visibleWeekDates,
  selectedDate,
  todayIso,
  timeZone,
  workStartHour,
  workEndHour,
  workingDays,
  showNonWorkingDays,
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
  onSelectDay,
  onOpenCreateModal,
  onEditEvent,
}) => {
  const gridScroll = useGridScroll({ workStartHour });
  const slotInfos = useMemo(
    () => visibleWeekDates.flatMap((iso) => GRID_HOURS.map((h) => ({ key: `${iso}T${h}`, dateIso: iso, hour: h }))),
    [visibleWeekDates]
  );
  const initialSlotHour = Math.min(23, Math.max(0, Math.ceil(workStartHour)));
  const initialDate = visibleWeekDates.includes(selectedDate) ? selectedDate : (visibleWeekDates[0] ?? selectedDate);
  const slotKeys = useSlotKeys({
    slots: slotInfos,
    initialKey: `${initialDate}T${initialSlotHour}`,
    mode: 'week',
  });
  useEffect(() => {
    if (selectedEventKey) scrollPopoverTriggerIntoView(gridScroll.scrollerRef.current, selectedEventKey);
  }, [selectedEventKey, gridScroll.scrollerRef]);
  const hasAnyAllDay = visibleWeekDates.some((iso) =>
    events.some((ev) => ev.isAllDay && eventOccursOnDate(ev, iso))
  );

  return (
    <div
      ref={gridScroll.scrollRef}
      onScroll={gridScroll.onScroll}
      data-calendar-scroll="week"
      className="flex-1 overflow-auto relative bg-background pb-24"
    >
      <div className="min-w-[780px]">
        <div data-sticky-header className="sticky top-0 z-30 bg-card/95 backdrop-blur-xs">
          <div
            className="grid border-b border-border"
            style={{
              gridTemplateColumns: `${timeColWidth} repeat(${visibleWeekDates.length}, minmax(0, 1fr))`,
            }}
          >
            <TimezoneHeaderCell
              primaryTimezone={primaryTimezone}
              secondaryTimezone={secondaryTimezone}
              onPrimaryTimezoneChange={onPrimaryTimezoneChange}
              onSecondaryTimezoneChange={onSecondaryTimezoneChange}
            />

            {visibleWeekDates.map((iso, idx) => {
              const { weekdayShort, dayNumber, monthShort } = formatDayHeader(iso);
              const isToday = iso === todayIso;
              const isWorking = workingDays.includes(getWeekday(iso));
              const holiday = holidayByDate.get(iso);
              const showMonthPrefix = idx === 0 || dayNumber === 1;

              return (
                <div
                  key={iso}
                  onClick={() => onSelectDay(iso)}
                  className={`px-3 py-2 border-r border-border last:border-r-0 cursor-pointer transition-colors duration-150 ${
                    isToday
                      ? 'bg-primary/[0.03]'
                      : !isWorking && showNonWorkingDays
                        ? 'bg-muted/30'
                        : 'hover:bg-muted/25'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span
                      className={`text-[11px] font-medium ${
                        isToday ? 'text-foreground' : 'text-muted-foreground'
                      }`}
                    >
                      {weekdayShort}
                    </span>
                    {!isWorking && (
                      <span className="text-[10px] font-medium text-muted-foreground/75">Off</span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 mt-1">
                    {isToday ? (
                      <>
                        {showMonthPrefix && (
                          <span className="text-sm font-medium text-foreground tabular-nums">
                            {monthShort}
                          </span>
                        )}
                        <span className={`inline-flex h-6 min-w-6 items-center justify-center px-1 text-sm font-semibold tabular-nums ${TODAY_BADGE}`}>
                          {dayNumber}
                        </span>
                      </>
                    ) : (
                      <span className="inline-flex h-7 items-center text-base font-medium text-foreground tabular-nums tracking-[-0.01em]">
                        {showMonthPrefix ? `${monthShort} ${dayNumber}` : dayNumber}
                      </span>
                    )}
                  </div>
                  {holiday && (
                    <div
                      title={holiday.name}
                      className={`mt-1 truncate rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                        holiday.kind === 'public'
                          ? 'cal-tone-red border-transparent bg-[var(--ce-bg)] text-[var(--ce-text)]'
                          : 'cal-tone-yellow border-transparent bg-[var(--ce-bg)] text-[var(--ce-text)]'
                      }`}
                    >
                      {holiday.name}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {hasAnyAllDay && (
            <div
              data-allday-row
              className="grid border-t border-border/70 bg-card/60 max-h-40 overflow-y-auto"
              style={{
                gridTemplateColumns: `${timeColWidth} repeat(${visibleWeekDates.length}, minmax(0, 1fr))`,
              }}
            >
              <div className="px-2 py-1.5 border-r border-border text-[10px] font-medium text-muted-foreground text-right">
                All day
              </div>
              {visibleWeekDates.map((iso) => {
                const dayAllDay = events.filter((ev) => ev.isAllDay && eventOccursOnDate(ev, iso));
                return (
                  <div
                    key={iso}
                    className="px-1.5 py-1 border-r border-border last:border-r-0 flex flex-col gap-1 min-w-0"
                  >
                    {dayAllDay.map((ev) => {
                      const cancelled = isCancelledEvent(ev);
                      const triggerKey = `week-allday-${iso}-${occurrenceKey(ev)}`;
                      return (
                        <Popover.Root
                          key={occurrenceKey(ev)}
                          open={selectedEventKey === triggerKey}
                          onOpenChange={(open) => onSelectEventKey(open ? triggerKey : null)}
                        >
                          <Popover.Trigger
                            className={`@container flex w-full min-w-0 items-center gap-1 rounded-[5px] border transition-colors duration-150 px-1.5 py-0.5 text-left text-[11px] font-medium cursor-pointer ${cancelled ? CANCELLED_CHIP_CLASS : COLOR_STYLES[ev.color]}`}
                          >
                            <SeriesMark row={ev} className="h-2.5 w-2.5 shrink-0" />
                            <span className={`min-w-0 flex-1 truncate ${cancelled ? 'line-through decoration-muted-foreground' : ''}`}>
                              {ev.title}
                            </span>
                            {cancelled && <CancelledEventBadge />}
                          </Popover.Trigger>
                          <Popover.Portal>
                            <Popover.Positioner
                              side="bottom"
                              sideOffset={6}
                              align="start"
                              className="z-40"
                            >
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
                );
              })}
            </div>
          )}
        </div>

        <div
          onKeyDown={slotKeys.onGridKeyDown}
          className="grid relative"
          style={{
            gridTemplateColumns: `${timeColWidth} repeat(${visibleWeekDates.length}, minmax(0, 1fr))`,
          }}
        >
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

          {visibleWeekDates.map((iso) => {
            const isToday = iso === todayIso;
            const isWorking = workingDays.includes(getWeekday(iso));

            return (
              <div
                key={iso}
                className={`relative isolate border-r border-border last:border-r-0 ${isToday ? 'bg-primary/[0.012]' : ''}`}
              >
                <OutsideHoursBands workStartHour={workStartHour} workEndHour={workEndHour} />
                {!isToday && !isWorking && showNonWorkingDays && (
                  <WorkingHoursTint workStartHour={workStartHour} workEndHour={workEndHour} />
                )}
                {GRID_HOURS.map((h) => {
                  const slotKey = `${iso}T${h}`;
                  return (
                    <button
                      key={h}
                      type="button"
                      tabIndex={slotKeys.tabIndexFor(slotKey)}
                      data-slot-key={slotKey}
                      onFocus={() => slotKeys.onSlotFocus(slotKey)}
                      style={{ height: `${HOUR_HEIGHT}px`, scrollMarginTop: 'var(--cal-sticky-header-height, 64px)' }}
                      aria-label={`Schedule on ${formatShortDate(iso)} at ${formatHour(h)}`}
                      onClick={() => onOpenCreateModal({ date: iso, startHour: h })}
                      className="group w-full border-b border-border/70 flex items-start justify-end p-1.5 text-left hover:bg-primary/[0.04] transition-colors duration-150 cursor-pointer focus-visible:relative focus-visible:z-20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="opacity-0 group-hover:opacity-100 inline-flex items-center gap-0.5 rounded bg-background/90 border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shadow-2xs transition-opacity duration-150 tabular-nums">
                        <Plus className="h-2.5 w-2.5" />
                        {formatHour(h)}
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
                  dateIso={iso}
                  isDayView={false}
                  events={events}
                  busyBlocks={busyBlocks}
                  timeZone={timeZone}
                  roomById={roomById}
                  selectedEventKey={selectedEventKey}
                  onSelectEventKey={onSelectEventKey}
                  onEditEvent={onEditEvent}
                />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
