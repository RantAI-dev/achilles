import React, { useMemo } from 'react';
import { Popover } from '@base-ui/react/popover';
import { occurrenceKey } from './calendarOccurrence';
import { SeriesMark } from './SeriesMark';
import type { RoomResponse } from '../../api/clients/calendar';
import {
  getWeekday,
  type SecondaryTimezoneId,
  type TimezoneId,
} from '../../lib/schedule';
import type { FocusRequest } from './useGridScroll';
import { useSlotKeys } from './useSlotKeys';
import { HourLabels, HourSlots } from './CalendarHourGrid';
import { openNowHour, type FoldEdge } from './hourScale';
import { useRangeDrag } from './useRangeDrag';
import { QuickCreateDraft, startQuickDraft, useDropQuickDraftOnLeave, type QuickCreateContext } from './QuickCreateDraft';
import { useHourGrid } from './useHourGrid';
import type { CreateEventPrefill } from '../../store/calendarUiStore';
import type { CompanyHoliday } from '../../types/achilles';
import { TimezoneHeaderCell } from './CalendarHeader';
import {
  COLOR_STYLES,
  CalendarTimelineItems,
  OutsideHoursBands,
  WorkingHoursTint,
} from './CalendarTimelineItems';
import { DayHead, HolidayChip, NowLine } from './CalendarDayHead';
import {
  eventOccursOnDate,
  type CalendarBusyBlock,
  type CalendarViewEvent,
} from './calendarMappers';
import { EventPopoverBody } from './EventPopoverContent';
import { CancelledEventBadge } from './CancelledEventBadge';
import { CANCELLED_CHIP_CLASS, isCancelledEvent } from './cancelledEvent';
import { EVENT_POPOVER_SURFACE } from './eventPopoverSurface';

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
  /** The zone's current hour (fractional), or null when the grid shows no now line. */
  nowHour: number | null;
  foldedOffHours: Record<FoldEdge, boolean>;
  onToggleFold: (edge: FoldEdge) => void;
  selectedEventKey: string | null;
  onSelectEventKey: (key: string | null) => void;
  focusRequest: FocusRequest | null;
  onPrimaryTimezoneChange: (tz: TimezoneId) => void;
  onSecondaryTimezoneChange: (tz: SecondaryTimezoneId) => void;
  onSelectDay: (iso: string) => void;
  onOpenCreateModal: (prefill?: CreateEventPrefill) => void;
  /** Set where a slot click drafts an event in place instead of opening the full form. */
  quickCreate?: QuickCreateContext;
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
  nowHour,
  foldedOffHours,
  onToggleFold,
  selectedEventKey,
  onSelectEventKey,
  focusRequest,
  onPrimaryTimezoneChange,
  onSecondaryTimezoneChange,
  onSelectDay,
  onOpenCreateModal,
  quickCreate,
  onEditEvent,
}) => {
  useDropQuickDraftOnLeave();
  const { gridScroll, scale, toggleFold } = useHourGrid({
    workStartHour,
    workEndHour,
    foldedOffHours,
    focusRequest,
    onToggleFold,
  });
  const rangeDrag = useRangeDrag(scale);
  const slotInfos = useMemo(
    () => visibleWeekDates.flatMap((iso) => scale.visibleHours.map((h) => ({ key: `${iso}T${h}`, dateIso: iso, hour: h }))),
    [visibleWeekDates, scale.visibleHours]
  );
  const initialSlotHour = Math.min(23, Math.max(0, Math.ceil(workStartHour)));
  const initialDate = visibleWeekDates.includes(selectedDate) ? selectedDate : (visibleWeekDates[0] ?? selectedDate);
  const slotKeys = useSlotKeys({
    slots: slotInfos,
    initialKey: `${initialDate}T${initialSlotHour}`,
    mode: 'week',
  });
  const hasAnyAllDay = visibleWeekDates.some((iso) =>
    holidayByDate.has(iso) || events.some((ev) => ev.isAllDay && eventOccursOnDate(ev, iso))
  );
  const shownNow = visibleWeekDates.includes(todayIso) ? openNowHour(scale, nowHour) : null;

  return (
    <div
      ref={gridScroll.scrollRef}
      onScroll={gridScroll.onScroll}
      data-calendar-scroll="week"
      className="flex-1 overflow-auto relative bg-background [overflow-anchor:none]"
    >
      {/* The week always fits the panel. Only a phone scrolls sideways, and there the hours stay put. */}
      <div className="max-md:min-w-[780px]">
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

            {visibleWeekDates.map((iso) => (
              <div
                key={iso}
                onClick={() => onSelectDay(iso)}
                className={`@container h-11 min-w-0 overflow-hidden flex items-center border-r border-border last:border-r-0 cursor-pointer transition-colors duration-150 hover:bg-hover ${
                  showNonWorkingDays && !workingDays.includes(getWeekday(iso)) ? 'bg-muted/40' : ''
                }`}
              >
                <div className="w-full px-1 @min-[68px]:px-2.5">
                  <DayHead iso={iso} isToday={iso === todayIso} isPast={iso < todayIso} />
                </div>
              </div>
            ))}
          </div>

          {hasAnyAllDay && (
            <div className="flex border-b border-border">
              {/* Outside the row's own scroller, so it stays in view when a phone scrolls sideways. */}
              <div
                style={{ width: timeColWidth }}
                className="sticky left-0 z-10 shrink-0 bg-card px-2 pt-1.5 border-r border-border text-[11px] leading-4 text-muted-foreground text-right"
              >
                all-day
              </div>
              <div
                data-allday-row
                className="grid min-w-0 flex-1 max-h-40 overflow-y-auto"
                style={{ gridTemplateColumns: `repeat(${visibleWeekDates.length}, minmax(0, 1fr))` }}
              >
              {visibleWeekDates.map((iso) => {
                const dayAllDay = events.filter((ev) => ev.isAllDay && eventOccursOnDate(ev, iso));
                const holiday = holidayByDate.get(iso);
                return (
                  <div
                    key={iso}
                    className="px-1 py-[3px] border-r border-border last:border-r-0 flex flex-col gap-[3px] min-w-0"
                  >
                    {holiday && <HolidayChip holiday={holiday} />}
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
                            data-popover-key={triggerKey}
                            className={`@container flex w-full min-w-0 items-center h-[22px] shrink-0 gap-1 rounded-[5px] transition-colors duration-150 px-2 text-left text-xs font-medium cursor-pointer ${cancelled ? CANCELLED_CHIP_CLASS : COLOR_STYLES[ev.color]}`}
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
                              <Popover.Popup className={EVENT_POPOVER_SURFACE}>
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
          <HourLabels
            scale={scale}
            hasSecondaryTz={hasSecondaryTz}
            formatSecondaryHour={formatSecondaryHour}
            onToggleFold={toggleFold}
            nowHour={shownNow}
          />

          {visibleWeekDates.map((iso) => {
            const isToday = iso === todayIso;
            const isWorking = workingDays.includes(getWeekday(iso));

            return (
              <div
                key={iso}
                className={`relative isolate border-r border-border last:border-r-0 ${isToday ? 'bg-primary/[0.012]' : ''}`}
              >
                <OutsideHoursBands scale={scale} />
                {!isToday && !isWorking && showNonWorkingDays && (
                  <WorkingHoursTint scale={scale} />
                )}
                <HourSlots
                  scale={scale}
                  dateIso={iso}
                  variant="week"
                  slotKeys={slotKeys}
                  onCreate={(date, hour) => (quickCreate ? startQuickDraft(date, hour) : onOpenCreateModal({ date, startHour: hour }))}
                  onSlotPointerDown={quickCreate ? rangeDrag.onPointerDown : undefined}
                  isDragClick={rangeDrag.takeDragClick}
                  onToggleFold={toggleFold}
                />

                {shownNow !== null && <NowLine topPx={scale.y(shownNow)} isToday={isToday} />}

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
                  scale={scale}
                  onToggleFold={toggleFold}
                  nowHour={isToday ? nowHour : null}
                />
                {quickCreate && <QuickCreateDraft dateIso={iso} scale={scale} {...quickCreate} />}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
