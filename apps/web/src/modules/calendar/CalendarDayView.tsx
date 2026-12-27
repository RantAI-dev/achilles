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
import {
  eventOccursOnDate,
  type CalendarBusyBlock,
  type CalendarViewEvent,
} from './calendarMappers';
import { EventPopoverBody } from './EventPopoverContent';
import { CancelledEventBadge } from './CancelledEventBadge';
import { CANCELLED_CHIP_CLASS, isCancelledEvent } from './cancelledEvent';
import { DayHead, HolidayChip, NowLine } from './CalendarDayHead';
import { EVENT_POPOVER_SURFACE } from './eventPopoverSurface';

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
  /** The zone's current hour (fractional), or null when the grid shows no now line. */
  nowHour: number | null;
  foldedOffHours: Record<FoldEdge, boolean>;
  onToggleFold: (edge: FoldEdge) => void;
  selectedEventKey: string | null;
  onSelectEventKey: (key: string | null) => void;
  focusRequest: FocusRequest | null;
  onPrimaryTimezoneChange: (tz: TimezoneId) => void;
  onSecondaryTimezoneChange: (tz: SecondaryTimezoneId) => void;
  onOpenCreateModal: (prefill?: CreateEventPrefill) => void;
  /** Set where a slot click drafts an event in place instead of opening the full form. */
  quickCreate?: QuickCreateContext;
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
  nowHour,
  foldedOffHours,
  onToggleFold,
  selectedEventKey,
  onSelectEventKey,
  focusRequest,
  onPrimaryTimezoneChange,
  onSecondaryTimezoneChange,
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
    () => scale.visibleHours.map((h) => ({ key: `${selectedDate}T${h}`, dateIso: selectedDate, hour: h })),
    [selectedDate, scale.visibleHours]
  );
  const initialSlotHour = Math.min(23, Math.max(0, Math.ceil(workStartHour)));
  const slotKeys = useSlotKeys({ slots: slotInfos, initialKey: `${selectedDate}T${initialSlotHour}`, mode: 'day' });
  const dayHoliday = holidayByDate.get(selectedDate);
  const dayIsWorking = workingDays.includes(getWeekday(selectedDate));
  const isToday = selectedDate === todayIso;
  const shownNow = isToday ? openNowHour(scale, nowHour) : null;
  const allDayEvents = events.filter((ev) => ev.isAllDay && eventOccursOnDate(ev, selectedDate));

  return (
    <div
      ref={gridScroll.scrollRef}
      onScroll={gridScroll.onScroll}
      data-calendar-scroll="day"
      className="flex-1 overflow-auto relative bg-background [overflow-anchor:none]"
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

          <div className="@container h-11 px-2.5 flex items-center justify-between gap-2">
            <DayHead iso={selectedDate} isToday={isToday} isPast={selectedDate < todayIso} />
            {!dayHoliday && !dayIsWorking && <span className="text-xs text-muted-foreground">Non-working day</span>}
          </div>
        </div>

        {(dayHoliday || allDayEvents.length > 0) && (
          <div
            data-allday-row
            className="grid border-t border-border max-h-32 overflow-y-auto"
            style={{ gridTemplateColumns: `${timeColWidth} minmax(0,1fr)` }}
          >
            <div className="px-2 pt-1.5 border-r border-border text-[11px] leading-4 text-muted-foreground text-right">
              all-day
            </div>
            <div className="px-1 py-[3px] flex flex-wrap gap-[3px] min-w-0">
              {dayHoliday && <HolidayChip holiday={dayHoliday} />}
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
                      data-popover-key={triggerKey}
                      className={`inline-flex max-w-full min-w-0 h-[22px] items-center gap-1 rounded-[5px] px-2 text-xs font-medium cursor-pointer transition-colors duration-150 ${cancelled ? CANCELLED_CHIP_CLASS : COLOR_STYLES[ev.color]}`}
                    >
                      <SeriesMark row={ev} className="h-2.5 w-2.5 shrink-0" />
                      <span className={`min-w-0 truncate ${cancelled ? 'line-through decoration-muted-foreground' : ''}`}>
                        {ev.title}
                      </span>
                      {cancelled && <CancelledEventBadge wordAlways />}
                    </Popover.Trigger>
                    <Popover.Portal>
                      <Popover.Positioner side="bottom" sideOffset={6} align="start" className="z-40">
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
          </div>
        )}
      </div>

      <div className="grid relative" style={{ gridTemplateColumns: `${timeColWidth} 1fr` }}>
        <HourLabels
          scale={scale}
          hasSecondaryTz={hasSecondaryTz}
          formatSecondaryHour={formatSecondaryHour}
          onToggleFold={toggleFold}
          nowHour={shownNow}
        />

        <div
          onKeyDown={slotKeys.onGridKeyDown}
          className={`relative isolate ${isToday ? 'bg-primary/[0.015]' : ''}`}
        >
          <OutsideHoursBands scale={scale} />
          {!isToday && !dayIsWorking && (
            <WorkingHoursTint scale={scale} />
          )}
          <HourSlots
            scale={scale}
            dateIso={selectedDate}
            variant="day"
            slotKeys={slotKeys}
            onCreate={(date, hour) => (quickCreate ? startQuickDraft(date, hour) : onOpenCreateModal({ date, startHour: hour }))}
            onSlotPointerDown={quickCreate ? rangeDrag.onPointerDown : undefined}
            isDragClick={rangeDrag.takeDragClick}
            onToggleFold={toggleFold}
          />

          {shownNow !== null && <NowLine topPx={scale.y(shownNow)} isToday />}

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
            scale={scale}
            onToggleFold={toggleFold}
            nowHour={shownNow}
          />
          {quickCreate && <QuickCreateDraft dateIso={selectedDate} scale={scale} {...quickCreate} />}
        </div>
      </div>
    </div>
  );
};
